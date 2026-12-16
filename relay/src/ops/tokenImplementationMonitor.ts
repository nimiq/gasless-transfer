import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAddress, keccak256, type Address, type Hex } from 'viem';
import { z } from 'zod';
import type { ChainClient } from '../chain/types.js';
import { classifyRpcFailure, type RpcFailureReason } from '../chain/viemChainClient.js';
import { monotonicMs, type Clock } from '../clock.js';
import type { Deployment } from '../config.js';
import type { Logger } from '../logger.js';
import type { RelayMetrics } from '../metrics.js';
import { askRpcs, rpcClientsOf, rpcMajority } from '../tx/quorum.js';

const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().refine((value) => isAddress(value) && !/^0x0{40}$/i.test(value));
const pinSchema = z.object({
    address,
    proxyCodeHash: bytes32,
    implementationSlot: bytes32,
    implementationAddress: address,
    implementationCodeHash: bytes32,
}).strict();
const fileSchema = z.object({
    chainId: z.number().int().positive(),
    reviewedBlock: z.string().regex(/^[1-9][0-9]*$/),
    tokens: z.array(pinSchema).min(1).max(16),
}).strict();

export interface TokenImplementationPin {
    readonly address: Address;
    readonly proxyCodeHash: Hex;
    readonly implementationSlot: Hex;
    readonly implementationAddress: Address;
    readonly implementationCodeHash: Hex;
}
export interface TokenImplementationPins {
    readonly chainId: number;
    readonly reviewedBlock: bigint;
    readonly tokens: readonly TokenImplementationPin[];
}

/** Pins are operator-reviewed configuration; observed RPC values never rewrite them, including on restart. */
export function parseTokenImplementationPins(input: unknown, deployment: Deployment): TokenImplementationPins {
    const parsed = fileSchema.safeParse(input);
    if (!parsed.success) throw new Error('token implementation pins: invalid file schema');
    const file = parsed.data;
    const configured = new Set(deployment.tokens.map((token) => token.address.toLowerCase()));
    const pinned = new Set(file.tokens.map((token) => token.address.toLowerCase()));
    if (file.chainId !== deployment.chainId || pinned.size !== file.tokens.length || pinned.size !== configured.size || [...configured].some((key) => !pinned.has(key))) {
        throw new Error('token implementation pins: chain or token set differs from deployment');
    }
    return { chainId: file.chainId, reviewedBlock: BigInt(file.reviewedBlock), tokens: file.tokens as TokenImplementationPin[] };
}

export function loadTokenImplementationPins(path: string, deployment: Deployment): TokenImplementationPins {
    return parseTokenImplementationPins(JSON.parse(readFileSync(path, 'utf8')) as unknown, deployment);
}

export interface TokenImplementationReport {
    readonly ok: boolean;
    readonly unavailable: readonly Address[];
    readonly lastCheckAtMs: number | null;
}

/** The read or comparison of one RPC's verification pass that did not confirm the pins. */
export type ImplementationCheckStage = 'client' | 'chain_id' | 'head' | 'proxy_code' | 'implementation_slot' | 'implementation_code' | 'block_hash';

/**
 * Why one RPC did not confirm the pins, from a closed set (safe for logs and metric labels; the RPC's own text and
 * its URL are never reported):
 * - `transport`: the read failed (RpcFailureReason), or the client cannot make it (`unsupported`);
 * - `chain`: another chain (`chain_mismatch`), or a head below the freshness floor (`head_behind`);
 * - `pins`: the code or implementation slot differs from the reviewed pin (`mismatch`), or there is no code (`empty`);
 * - `block`: the verified block is no longer canonical (`block_changed`) or the RPC no longer has it (`block_missing`).
 */
export type ImplementationCheckFailure =
    | { readonly category: 'transport'; readonly reason: RpcFailureReason | 'unsupported'; readonly httpStatus?: number; readonly rpcCode?: number }
    | { readonly category: 'chain'; readonly reason: 'chain_mismatch' | 'head_behind' }
    | { readonly category: 'pins'; readonly reason: 'mismatch' | 'empty' }
    | { readonly category: 'block'; readonly reason: 'block_changed' | 'block_missing' };

/** What one RPC answered in the last attempt of a check that failed (`rpc`: its 1-based position in RELAY_RPC_URLS). */
export type ImplementationCheckDiagnostic = ImplementationCheckFailure & {
    readonly rpc: number;
    readonly stage: ImplementationCheckStage;
    /** Attempts made on this RPC in the check. */
    readonly attempts: number;
};

class CheckFailed extends Error {
    constructor(readonly stage: ImplementationCheckStage, readonly failure: ImplementationCheckFailure) {
        super(`${stage}: ${failure.reason}`);
    }
}

/** A read of `stage` whose failure is classified instead of carried on (the error text can hold credential-bearing URLs). */
async function readAt<T>(stage: ImplementationCheckStage, value: Promise<T>): Promise<T> {
    try {
        return await value;
    } catch (err) {
        const { reason, httpStatus, rpcCode } = classifyRpcFailure(err);
        throw new CheckFailed(stage, {
            category: 'transport',
            reason,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(rpcCode !== undefined ? { rpcCode } : {}),
        });
    }
}

/** The answer of a settled read; throws its failure. */
function answerOf<T>(read: PromiseSettledResult<T>): T {
    if (read.status === 'rejected') throw read.reason;
    return read.value;
}

function codeMatches(stage: ImplementationCheckStage, code: Hex | undefined, hash: Hex): void {
    if (!code || code === '0x') throw new CheckFailed(stage, { category: 'pins', reason: 'empty' });
    if (keccak256(code).toLowerCase() !== hash.toLowerCase()) throw new CheckFailed(stage, { category: 'pins', reason: 'mismatch' });
}

/**
 * Only failures that can pass by themselves are retried within a check: a failed read, a head that has not reached
 * the freshness floor yet, and a block that changed during the pass. Another chain or a difference from the pins holds
 * the token at once.
 */
function retryable(failure: ImplementationCheckFailure): boolean {
    return (failure.category === 'transport' && failure.reason !== 'unsupported')
        || failure.category === 'block'
        || (failure.category === 'chain' && failure.reason === 'head_behind');
}

/**
 * An answer against the pins: another chain, or code or a slot that differs from them. It holds the token whatever the
 * other RPCs confirm. Every other failure says nothing about the pins: that RPC only does not confirm them.
 */
function contradictsPins(failure: ImplementationCheckFailure): boolean {
    return failure.category === 'pins' || failure.reason === 'chain_mismatch';
}

/** Waits between the attempts of one RPC within a check (default); the attempts are one more than the waits. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
/**
 * No further attempt starts later than this after the check began (a timed-out read is not retried), and none
 * starts once the other RPCs decided the check.
 */
const RETRY_WINDOW_MS = 8_000;
/** Delay of the first recheck of a held token; it doubles with each further one, up to MAX_RECHECK_MS. */
const HELD_RECHECK_MS = 5_000;
const MAX_RECHECK_MS = 30_000;
/**
 * All tokens are checked again this often, also while one is held: between broadcasts nothing else notices that a
 * verified token changed or that too few RPCs answer to confirm the pins, and a transfer accepted then could not be sent.
 */
export const VERIFIED_RECHECK_MS = 300_000;
/**
 * While a token stays held, its diagnostics are logged again when they change, and at least this often. Those of checks
 * that passed without every RPC are logged at most this often.
 */
const HELD_LOG_REPEAT_MS = 300_000;

/** The delay before the next recheck after `failedRechecks` consecutive ones that left a token held. */
export function recheckDelayMs(failedRechecks: number): number {
    return Math.min(MAX_RECHECK_MS, HELD_RECHECK_MS * 2 ** Math.min(failedRechecks, 16));
}

/** One check of one token over every RPC. */
interface CheckRun {
    readonly startedMonoMs: number;
    /** The freshness floor (State.lastHead) when the check began: one that rises meanwhile must not hide a late answer. */
    readonly floor: bigint;
    /** RPCs that must confirm the pins (rpcMajority), and how many may end without confirming them. */
    readonly needed: number;
    readonly spare: number;
    /** The heads at which RPCs confirmed the pins. */
    readonly heads: bigint[];
    /** The final answers that did not confirm them. */
    readonly diagnostics: ImplementationCheckDiagnostic[];
    /** An RPC contradicts the pins, or too many RPCs do not confirm them. */
    failed: boolean;
    /** The check has its result; an RPC that answers later can still hold the token (State.contradicting). */
    ended: boolean;
    /** Aborted once the check failed or enough RPCs confirmed the pins: the other RPCs stop retrying. */
    readonly decided: AbortController;
}

interface State {
    readonly pin: TokenImplementationPin;
    ok: boolean;
    /**
     * The freshness floor: every RPC's head must be at least this. The reviewed block at first; after each confirmed
     * check, the lowest head that check confirmed, if that is higher. Never lowered.
     */
    lastHead: bigint;
    checking?: Promise<boolean> | undefined;
    /** Since when the token is held (monotonic), undefined while it is verified. */
    heldSinceMonoMs?: number | undefined;
    /** The RPCs, stages and reasons of the last failed check, and when its diagnostics were last logged. */
    lastFailureKey?: string | undefined;
    lastFailureLogMonoMs?: number | undefined;
    /** When a check that passed without every RPC was last logged. */
    lastPartialLogMonoMs?: number | undefined;
    /**
     * The answers that contradicted the pins since the last check that passed, by RPC (1-based). The next checks wait for
     * every RPC instead of LATE_RPC_GRACE_MS, so a slow RPC that contradicts the pins is not outvoted either.
     */
    readonly contradicting: Map<number, ImplementationCheckDiagnostic>;
}

export interface TokenImplementationMonitorOptions {
    readonly chain: ChainClient;
    readonly pins: TokenImplementationPins;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly metrics?: RelayMetrics | undefined;
    /** Waits between attempts on one RPC within a check (default DEFAULT_RETRY_DELAYS_MS). */
    readonly retryDelaysMs?: readonly number[] | undefined;
}

/**
 * All modes stop when an RPC shows a code/implementation change, or when fewer than rpcMajority of the RPCs confirm the
 * pins. This is a relay policy, not an on-chain pause.
 */
export class TokenImplementationMonitor {
    private readonly states: Map<string, State>;
    private readonly retryDelaysMs: readonly number[];
    /** The next check of all tokens. */
    private timer: NodeJS.Timeout | undefined;
    /** The next recheck of the held tokens. */
    private heldTimer: NodeJS.Timeout | undefined;
    private rechecking = false;
    private running = false;
    private lastCheckAtMs: number | null = null;
    /** Consecutive rechecks that left a token held (see recheckDelayMs). */
    private failedRechecks = 0;

    constructor(private readonly options: TokenImplementationMonitorOptions) {
        this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        this.states = new Map(options.pins.tokens.map((pin) => [pin.address.toLowerCase(), {
            pin, ok: false, lastHead: options.pins.reviewedBlock, contradicting: new Map<number, ImplementationCheckDiagnostic>(),
        }]));
        options.metrics?.watchTokenImplementations(() => [...this.states.values()].map((state) => ({
            token: state.pin.address, unavailable: this.tokenUnavailable(state.pin.address) !== undefined,
        })));
    }

    tokenUnavailable(token: Address): string | undefined {
        const state = this.states.get(token.toLowerCase());
        if (!state?.ok) {
            return 'Token implementation verification is unavailable or differs from the reviewed pins; relaying is held pending verification';
        }
        return undefined;
    }

    status(): TokenImplementationReport {
        const unavailable = [...this.states.values()].filter((state) => this.tokenUnavailable(state.pin.address)).map((state) => state.pin.address);
        return { ok: unavailable.length === 0, unavailable, lastCheckAtMs: this.lastCheckAtMs };
    }

    /** Fresh checks immediately before a call broadcast, also for allowance mode and stored requests after restart. */
    async checkToken(token: Address): Promise<boolean> {
        const state = this.states.get(token.toLowerCase());
        if (!state) return false;
        state.checking ??= this.read(state).finally(() => { state.checking = undefined; });
        return state.checking;
    }

    /**
     * One RPC's verification pass: chain, head, then the proxy code, implementation slot and implementation code at
     * that head, and the head's hash once more. Returns the verified head; throws CheckFailed. An answer against the pins
     * is reported even when another read made with it failed.
     */
    private async verifyOn(rpc: ChainClient, pin: TokenImplementationPin, floor: bigint): Promise<bigint> {
        const { pins } = this.options;
        const getStorageAt = rpc.getStorageAt?.bind(rpc);
        const getBlockByNumber = rpc.getBlockByNumber?.bind(rpc);
        if (!getStorageAt || !getBlockByNumber) throw new CheckFailed('client', { category: 'transport', reason: 'unsupported' });
        const [chainId, latest] = await Promise.allSettled([readAt('chain_id', rpc.getChainId()), readAt('head', rpc.getBlock('latest'))]);
        if (answerOf(chainId) !== pins.chainId) throw new CheckFailed('chain_id', { category: 'chain', reason: 'chain_mismatch' });
        const head = answerOf(latest);
        if (head.number < floor) throw new CheckFailed('head', { category: 'chain', reason: 'head_behind' });
        const [proxyCode, slot, implementationCode] = await Promise.allSettled([
            readAt('proxy_code', rpc.getCode(pin.address, head.number)),
            readAt('implementation_slot', getStorageAt(pin.address, pin.implementationSlot, head.number)),
            readAt('implementation_code', rpc.getCode(pin.implementationAddress, head.number)),
        ]);
        if (proxyCode.status === 'fulfilled') codeMatches('proxy_code', proxyCode.value, pin.proxyCodeHash);
        const expectedSlot = `0x${'0'.repeat(24)}${pin.implementationAddress.slice(2)}`.toLowerCase();
        if (slot.status === 'fulfilled' && slot.value?.toLowerCase() !== expectedSlot) throw new CheckFailed('implementation_slot', { category: 'pins', reason: 'mismatch' });
        if (implementationCode.status === 'fulfilled') codeMatches('implementation_code', implementationCode.value, pin.implementationCodeHash);
        for (const read of [proxyCode, slot, implementationCode]) answerOf(read);
        const block = await readAt('block_hash', getBlockByNumber(head.number));
        if (!block) throw new CheckFailed('block_hash', { category: 'block', reason: 'block_missing' });
        if (block.hash !== head.hash) throw new CheckFailed('block_hash', { category: 'block', reason: 'block_changed' });
        return head.number;
    }

    /** verifyOn with the retries of a check, recorded in `run`; true if the RPC confirmed the pins. Never rejects. */
    private async verifyWithRetries(rpc: ChainClient, index: number, state: State, run: CheckRun): Promise<boolean> {
        const { clock, logger, metrics } = this.options;
        const { signal } = run.decided;
        for (let attempt = 1; ; attempt++) {
            let failed: CheckFailed;
            try {
                run.heads.push(await this.verifyOn(rpc, state.pin, run.floor));
                if (run.heads.length >= run.needed) run.decided.abort();
                return true;
            } catch (err) {
                failed = err instanceof CheckFailed ? err : new CheckFailed('client', { category: 'transport', reason: 'other' });
            }
            metrics?.tokenImplementationCheckFailures.inc({ rpc: String(index), stage: failed.stage, reason: failed.failure.reason });
            const delay = this.retryDelaysMs[attempt - 1];
            if (!signal.aborted && delay !== undefined && retryable(failed.failure) && monotonicMs(clock) - run.startedMonoMs + delay <= RETRY_WINDOW_MS) {
                // Rejects only when the check is decided meanwhile.
                const waited = await sleep(delay, true, { signal }).catch(() => false);
                if (waited && !signal.aborted) continue;
            }
            const diagnostic: ImplementationCheckDiagnostic = { rpc: index, stage: failed.stage, ...failed.failure, attempts: attempt };
            run.diagnostics.push(diagnostic);
            const contradicts = contradictsPins(failed.failure);
            if (contradicts) state.contradicting.set(index, diagnostic);
            if (contradicts || run.diagnostics.length > run.spare) {
                // The token is held now, not once every RPC has finished, and the other RPCs stop retrying.
                run.failed = true;
                state.ok = false;
                run.decided.abort();
            }
            if (contradicts && run.ended) {
                logger.error({ alert: 'token_implementation_unavailable', token: state.pin.address, failures: [diagnostic] }, 'ALERT: an RPC contradicts the token implementation pins after the check passed without its answer; all authorization modes are held until the next check');
                this.scheduleRecheck();
            }
            return false;
        }
    }

    private async read(state: State): Promise<boolean> {
        const { chain, clock, logger } = this.options;
        const { pin } = state;
        const rpcs = rpcClientsOf(chain);
        const known = new Map(state.contradicting);
        const needed = rpcMajority(rpcs.length);
        const run: CheckRun = {
            startedMonoMs: monotonicMs(clock),
            floor: state.lastHead,
            needed,
            spare: rpcs.length - needed,
            heads: [],
            diagnostics: [],
            failed: false,
            ended: false,
            decided: new AbortController(),
        };
        // Unless the majority confirms the pins, each RPC is asked until its answer is final, so that the diagnostics name
        // every RPC that did not confirm them. An RPC that contradicted them is always waited for, however slowly it answers.
        const outcomes = await askRpcs(
            rpcs.map((rpc, i) => this.verifyWithRetries(rpc, i + 1, state, run)),
            known.size > 0 ? rpcs.length : needed,
            (confirmed) => confirmed,
        );
        run.ended = true;
        // An RPC can contradict the pins meanwhile with its late answer to an earlier check.
        const late = [...state.contradicting].flatMap(([rpc, diagnostic]) => (known.get(rpc) === diagnostic || run.diagnostics.includes(diagnostic) ? [] : [diagnostic]));
        if (late.length > 0) run.failed = true;
        const diagnostics = [...run.diagnostics, ...late].sort((a, b) => a.rpc - b.rpc);
        const now = monotonicMs(clock);
        if (!run.failed) {
            // The freshness floor rises to the lowest head this check confirmed, never higher: a head only one RPC
            // reports (an inflated one, with consistent code and block hash) would otherwise make every other RPC fail
            // `head_behind` until a restart. With several RPCs at least two confirmed, so one of them alone cannot set it.
            // Never lower the floor: an RPC must not fall back behind a head that the others confirmed.
            const lowest = run.heads.reduce((a, head) => (head < a ? head : a));
            if (lowest > state.lastHead) state.lastHead = lowest;
            if (state.heldSinceMonoMs !== undefined) {
                logger.warn({ token: pin.address, heldMs: Math.round(now - state.heldSinceMonoMs) }, 'token implementation matches the reviewed pins again');
            }
            const unanswered = outcomes.flatMap((outcome, i) => (outcome === undefined ? [i + 1] : []));
            if (run.heads.length < rpcs.length && (state.lastPartialLogMonoMs === undefined || now - state.lastPartialLogMonoMs >= HELD_LOG_REPEAT_MS)) {
                state.lastPartialLogMonoMs = now;
                logger.warn({ token: pin.address, confirmed: run.heads.length, needed, failures: diagnostics, unanswered }, 'token implementation verified without every RPC; one more without an answer can hold all authorization modes');
            }
            state.ok = true;
            state.contradicting.clear();
            state.heldSinceMonoMs = undefined;
            state.lastFailureKey = undefined;
        } else {
            // Diagnostics carry positions, stages and classified reasons only: RPC bodies can contain credential-bearing endpoints.
            const key = diagnostics.map((d) => `${d.rpc}:${d.stage}:${d.reason}`).join(',');
            if (state.heldSinceMonoMs === undefined) {
                state.heldSinceMonoMs = now;
                state.lastFailureLogMonoMs = now;
                logger.error({ alert: 'token_implementation_unavailable', token: pin.address, failures: diagnostics }, 'ALERT: token implementation verification failed; all authorization modes are held');
            } else if (key !== state.lastFailureKey || now - (state.lastFailureLogMonoMs ?? now) >= HELD_LOG_REPEAT_MS) {
                state.lastFailureLogMonoMs = now;
                logger.warn({ token: pin.address, heldMs: Math.round(now - state.heldSinceMonoMs), failures: diagnostics }, 'token implementation verification still fails; all authorization modes remain held');
            }
            state.lastFailureKey = key;
            state.ok = false;
        }
        this.lastCheckAtMs = clock.nowMs();
        this.scheduleRecheck();
        return state.ok;
    }

    /** Checks every token. A token whose check is under way is not checked twice (checkToken). */
    check(): Promise<void> {
        return this.checkAll([...this.states.values()]);
    }

    private async checkAll(states: readonly State[]): Promise<void> {
        await Promise.all(states.map((state) => this.checkToken(state.pin.address)));
    }

    /**
     * From now on checks every token every VERIFIED_RECHECK_MS, and a held one sooner (scheduleRecheck). What keeps a
     * transfer from being sent against changed code is the check before every call broadcast (checkToken), not these.
     */
    start(): void {
        if (this.running) return;
        this.running = true;
        const loop = (): void => {
            if (!this.running) return;
            this.timer = setTimeout(() => { void this.check().finally(loop); }, VERIFIED_RECHECK_MS);
        };
        loop();
        this.scheduleRecheck();
    }

    private held(): State[] {
        return [...this.states.values()].filter((state) => !state.ok);
    }

    /**
     * Rechecks the held tokens until none is: admission refuses the requests whose broadcast would check them. One
     * recheck at a time; its end sets the next timer.
     */
    private scheduleRecheck(): void {
        if (!this.running || this.rechecking || this.heldTimer !== undefined || this.held().length === 0) return;
        this.heldTimer = setTimeout(() => {
            this.heldTimer = undefined;
            this.rechecking = true;
            void this.checkAll(this.held()).finally(() => {
                this.rechecking = false;
                this.failedRechecks = this.held().length > 0 ? this.failedRechecks + 1 : 0;
                this.scheduleRecheck();
            });
        }, recheckDelayMs(this.failedRechecks));
    }

    async stop(): Promise<void> {
        this.running = false;
        if (this.timer) clearTimeout(this.timer);
        if (this.heldTimer) clearTimeout(this.heldTimer);
        await Promise.all([...this.states.values()].map((state) => state.checking));
    }
}
