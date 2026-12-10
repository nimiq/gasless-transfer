// The reviewed EIP-7702 delegates whose accounts may send USDC by permit: the file, the refusal text, and the way from
// RELAY_EIP7702_DELEGATES_FILE to the running relay (startServer, the viem client, the fake chain over JSON-RPC).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { getAddress, keccak256, toHex, type Hex } from 'viem';
import { CHAINLINK_POL_USD_POLYGON } from '@nimiq/gasless-sdk/core';
import { ConfigError, loadConfig } from '../../src/config.js';
import { loadEip7702Delegates, parseEip7702Delegates, usdcPermitRefusal } from '../../src/eip7702Delegates.js';
import { startServer, type RelayServer } from '../../src/server.js';
import { StartupError } from '../../src/startup.js';
import { FakeChain } from '../helpers/fakeChain.js';
import { captureLogger, deploymentJson, testDeployment } from '../helpers/harness.js';
import { RELAY_ADDRESS, RELAY_KEY } from '../helpers/keys.js';
import { addressInUse, freePort } from '../helpers/ports.js';
import { serveFakeChain, type RpcAdapter } from '../helpers/rpcAdapter.js';
import { installTokenPins, testTokenPinsJson } from '../helpers/tokenPins.js';

const DELEGATE = getAddress(`0x${'ab'.repeat(20)}`);
const CODE_HASH = `0x${'cd'.repeat(32)}`;
const ENTRY = { name: 'A', address: DELEGATE, codeHash: CODE_HASH };
const file = (delegates: unknown[], chainId = 137) => ({ chainId, delegates });

describe('EIP-7702 delegates file', () => {
    it('parses reviewed delegates with checksummed addresses and lowercase code hashes', () => {
        expect(parseEip7702Delegates(file([{ ...ENTRY, codeHash: `0x${'CD'.repeat(32)}` }]), 137)).toEqual([ENTRY]);
        expect(parseEip7702Delegates(file([]), 137)).toEqual([]);
    });

    it('refuses another chain, unchecksummed addresses and duplicates', () => {
        expect(() => parseEip7702Delegates(file([ENTRY], 80002), 137)).toThrow(/for chain 80002/);
        expect(() => parseEip7702Delegates(file([{ ...ENTRY, address: DELEGATE.toLowerCase() }]), 137)).toThrow(/checksummed/);
        expect(() => parseEip7702Delegates(file([ENTRY, { ...ENTRY, name: 'B' }]), 137)).toThrow(/listed twice/);
    });

    it.each([
        ['an unknown key in the file', { ...file([ENTRY]), extra: 1 }, /invalid EIP-7702 delegates file/],
        ['an unknown key in an entry', file([{ ...ENTRY, note: 'x' }]), /delegates\.0/],
        ['a missing code hash', file([{ name: 'A', address: DELEGATE }]), /delegates\.0\.codeHash/],
        ['a code hash that is no 32-byte hex value', file([{ ...ENTRY, codeHash: '0x1234' }]), /delegates\.0\.codeHash/],
        ['an empty name', file([{ ...ENTRY, name: '' }]), /delegates\.0\.name/],
        ['more than 64 delegates', file(Array.from({ length: 65 }, () => ENTRY)), /delegates/],
        ['no delegates array', { chainId: 137 }, /delegates/],
    ])('refuses %s, naming the field', (_what, input, message) => {
        expect(() => parseEip7702Delegates(input, 137)).toThrow(ConfigError);
        expect(() => parseEip7702Delegates(input, 137)).toThrow(message);
    });

    it('the committed Polygon file parses and lists delegates', () => {
        const path = fileURLToPath(new URL('../../config/eip7702-delegates.polygon-137.json', import.meta.url));
        expect(loadEip7702Delegates(path, 137).length).toBeGreaterThan(0);
    });
});

describe('usdcPermitRefusal', () => {
    const listed = new Set([DELEGATE.toLowerCase()]);
    const other = getAddress(`0x${'12'.repeat(20)}`);

    it('relays accounts without code and EIP-7702 accounts of a listed delegate', () => {
        expect(usdcPermitRefusal(undefined, listed)).toBeUndefined();
        expect(usdcPermitRefusal('0x', listed)).toBeUndefined();
        expect(usdcPermitRefusal(`0xef0100${DELEGATE.slice(2).toLowerCase()}`, listed)).toBeUndefined();
        expect(usdcPermitRefusal(`0xef0100${DELEGATE.slice(2)}`, listed)).toBeUndefined();
    });

    it('refuses other delegates: the text names the delegate and says what the sender can do', () => {
        const message = usdcPermitRefusal(`0xef0100${other.slice(2)}`, listed);
        expect(message).toContain(`smart account (EIP-7702 delegation to ${other})`);
        expect(message).toContain('Remove the delegation');
        expect(usdcPermitRefusal(`0xef0100${other.slice(2)}`, new Set())).toBe(message);
    });

    it('refuses contracts, including code that only starts like a delegation', () => {
        expect(usdcPermitRefusal('0x6080604052', listed)).toMatch(/contract/);
        expect(usdcPermitRefusal(`0xef0100${DELEGATE.slice(2)}00`, listed)).toMatch(/contract/);
    });
});

describe('RELAY_EIP7702_DELEGATES_FILE at startup (startServer)', () => {
    const CODE: Hex = '0x60806040';
    /** startServer attempts, each with a new port from freePort. */
    const PORT_ATTEMPTS = 3;
    let server: RelayServer | undefined;
    let adapter: RpcAdapter | undefined;
    let dir: string | undefined;

    afterEach(async () => {
        await server?.close();
        server = undefined;
        await adapter?.close();
        adapter = undefined;
        if (dir) rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    /** startServer, as main.ts runs it, with a delegates file that lists DELEGATE with the hash of CODE. */
    async function start(delegateCode: Hex | undefined): Promise<{ server: RelayServer; unreadVariables: readonly string[] }> {
        const now = Math.floor(Date.now() / 1000);
        const chain = new FakeChain({ deployment: testDeployment(), timestamp: now, relay: RELAY_ADDRESS });
        chain.head = { ...chain.head, number: 100_000n, hash: toHex(100_000n, { size: 32 }) };
        chain.finalized = 99_936n;
        chain.feed = { address: CHAINLINK_POL_USD_POLYGON, decimals: 8, answer: 20_000_000n, updatedAt: BigInt(now), description: 'POL / USD' };
        installTokenPins(chain);
        if (delegateCode !== undefined) chain.codes.set(DELEGATE.toLowerCase(), delegateCode);
        adapter = await serveFakeChain(chain);
        dir = mkdtempSync(join(tmpdir(), 'relay-eip7702-'));
        writeFileSync(join(dir, 'token-pins.json'), JSON.stringify(testTokenPinsJson()));
        writeFileSync(join(dir, 'deployment.json'), JSON.stringify(deploymentJson()));
        writeFileSync(join(dir, 'delegates.json'), JSON.stringify(file([{ name: 'Test delegate', address: DELEGATE, codeHash: keccak256(CODE) }])));
        writeFileSync(join(dir, 'relay.key'), `${RELAY_KEY}\n`, { mode: 0o600 });
        // A port from freePort can be taken before the relay listens on it (EADDRINUSE): then a new one.
        for (let attempt = 1; ; attempt++) {
            const config = loadConfig({
                RELAY_RPC_URLS: adapter.url,
                RELAY_DEPLOYMENT_FILE: join(dir, 'deployment.json'),
                RELAY_TOKEN_PINS_FILE: join(dir, 'token-pins.json'),
                RELAY_EIP7702_DELEGATES_FILE: join(dir, 'delegates.json'),
                RELAY_PRIVATE_KEY_FILE: join(dir, 'relay.key'),
                RELAY_DB_PATH: join(dir, 'relay.sqlite'),
                RELAY_HOST: '127.0.0.1',
                RELAY_PORT: String(await freePort()),
                RELAY_OPS_PORT: 'off',
            });
            try {
                server = await startServer(config, captureLogger('info').logger);
                return { server, unreadVariables: config.unreadVariables };
            } catch (err) {
                if (!addressInUse(err) || attempt >= PORT_ATTEMPTS) throw err;
            }
        }
    }

    it('a listed delegate with its reviewed code: the relay starts and /v1/info lists it', async () => {
        const started = await start(CODE);
        expect(started.unreadVariables).toEqual([]);
        const info = (await (await fetch(`${started.server.address}/v1/info`)).json()) as { policy: { eip7702PermitDelegates: string[] } };
        expect(info.policy.eip7702PermitDelegates).toEqual([DELEGATE]);
    }, 30_000);

    it.each([
        ['no code', undefined, /Test delegate .*: no code/],
        ['other code', '0x60806041' as Hex, /differs from the reviewed code hash/],
    ])('a listed delegate with %s stops the start', async (_what, code, message) => {
        const error: unknown = await start(code).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(StartupError);
        expect((error as Error).message).toMatch(message);
    }, 30_000);
});
