// EIP-7702 delegates whose accounts may send USDC by permit (relay/README.md, "EIP-7702 delegates"). USDC checks the
// permit of an account with code through that account's ERC-1271 isValidSignature, so for an EIP-7702 account the
// answer comes from its delegate's code. A delegate is listed only after review: for a plain 65-byte ECDSA signature
// its answer depends on the hash, the signature and the account's address alone (it accepts the account's own key and
// reads no storage, block, time, gas, caller or other contract), and its code cannot change (no proxy). Any other
// delegate could make a permit that the relay simulated fail at inclusion and burn the relay's gas for free.
import { getAddress, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { ConfigError, formatIssues, readJsonFile } from './config.js';
import { BYTES32_RE, isChecksummedAddress } from './util/validation.js';

export interface Eip7702Delegate {
    /** For logs and startup errors only. */
    readonly name: string;
    /** EIP-55 checksummed. */
    readonly address: Address;
    /** keccak256 of the reviewed runtime code, lowercase; startup compares it with the chain (startup.ts). */
    readonly codeHash: Hex;
}

const fileSchema = z.strictObject({
    chainId: z.number().int().positive(),
    delegates: z
        .array(
            z.strictObject({
                name: z.string().min(1).max(100),
                address: z.string(),
                codeHash: z.string().regex(BYTES32_RE),
            }),
        )
        .max(64),
});

/** The delegates of a reviewed file for `chainId`; another chain, an unchecksummed address or a duplicate is an error. */
export function parseEip7702Delegates(input: unknown, chainId: number): readonly Eip7702Delegate[] {
    const parsed = fileSchema.safeParse(input);
    if (!parsed.success) throw new ConfigError(`invalid EIP-7702 delegates file: ${formatIssues(parsed.error)}`);
    if (parsed.data.chainId !== chainId) {
        throw new ConfigError(`EIP-7702 delegates: the file is for chain ${parsed.data.chainId}, the deployment for ${chainId}`);
    }
    const seen = new Set<string>();
    return parsed.data.delegates.map(({ name, address, codeHash }) => {
        if (!isChecksummedAddress(address)) throw new ConfigError(`EIP-7702 delegates: ${address} is not an EIP-55 checksummed address`);
        if (seen.has(address)) throw new ConfigError(`EIP-7702 delegates: ${address} is listed twice`);
        seen.add(address);
        return { name, address: getAddress(address), codeHash: codeHash.toLowerCase() as Hex };
    });
}

export function loadEip7702Delegates(path: string, chainId: number): readonly Eip7702Delegate[] {
    return parseEip7702Delegates(readJsonFile(path, 'EIP-7702 delegates file'), chainId);
}

/** EIP-7702 delegation designator: code = 0xef0100 ‖ delegate address (23 bytes). */
const DELEGATION_RE = /^0xef0100([0-9a-fA-F]{40})$/;

/**
 * Why a USDC permit from an account with `code` is not relayed, or undefined when it is: the account has no code, or
 * it is delegated to one of `permitDelegates` (lowercase addresses). Wallets show the text to the sender as is, and the
 * SDK cuts a relay message at 300 characters, also when the transaction manager puts a clause before it.
 */
export function usdcPermitRefusal(code: Hex | undefined, permitDelegates: ReadonlySet<string>): string | undefined {
    if (code === undefined || code === '0x') return undefined;
    const delegation = DELEGATION_RE.exec(code);
    if (!delegation) return 'This address is a contract: USDC is only relayed by permit for accounts that sign with their own key.';
    const delegate = getAddress(`0x${delegation[1]}`);
    if (permitDelegates.has(delegate.toLowerCase())) return undefined;
    return (
        `This address is a smart account (EIP-7702 delegation to ${delegate}) of a type this relay does not support ` +
        'for USDC. Remove the delegation in the wallet where you set it up, then try again.'
    );
}
