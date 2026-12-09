import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./start-platform.mjs', import.meta.url));
const KEY_HEX = '5eed'.repeat(16);
// The adapter refuses any other uid/gid, and the check reads /proc: it runs in the contained test workflow.
const skip = process.platform !== 'linux' || process.getuid?.() !== 1000 || process.getgid?.() !== 1000 || typeof process.execve !== 'function'
    ? 'needs Linux, uid/gid 1000 and process.execve (the contained test run)'
    : false;

/**
 * The adapter next to stand-ins for dist/config.js (which, like the relay's, refuses a zero key) and dist/main.js,
 * a "relay" that reports how it was started, and leaves the key file for the test to inspect. `start` runs the adapter
 * with directories of the test (by default `shm` and `tmp`) in place of /dev/shm and os.tmpdir(); `startAsOnPlatform`
 * runs it as the image's entrypoint does, with `tmp` as os.tmpdir().
 */
function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'start-platform-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ['scripts', 'dist', 'shm', 'tmp']) mkdirSync(join(root, dir), { mode: 0o700 });
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    copyFileSync(SCRIPT, join(root, 'scripts', 'start-platform.mjs'));
    writeFileSync(join(root, 'scripts', 'start-in.mjs'), `import { startRelay } from './start-platform.mjs';
startRelay(process.argv.slice(2));
`);
    writeFileSync(join(root, 'dist', 'config.js'), `import { readFileSync } from 'node:fs';
export function readPrivateKeyFile(path) {
    const key = readFileSync(path, 'utf8').trim();
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key) || /^(0x)?0{64}$/.test(key)) throw new Error('RELAY_PRIVATE_KEY_FILE does not contain a valid secp256k1 key');
}
`);
    writeFileSync(join(root, 'dist', 'main.js'), `import { readFileSync, statSync } from 'node:fs';
const path = process.env.RELAY_PRIVATE_KEY_FILE;
console.log(JSON.stringify({
    pid: process.pid,
    argv: process.argv,
    environ: readFileSync('/proc/self/environ', 'latin1').split('\\0'),
    remove: process.env.RELAY_PRIVATE_KEY_FILE_REMOVE,
    path,
    mode: statSync(path).mode & 0o777,
    content: readFileSync(path, 'utf8'),
}));
`);
    const shm = join(root, 'shm');
    const tmp = join(root, 'tmp');
    const run = (script, directories, key) => spawnSync(process.execPath, [join(root, 'scripts', script), ...directories], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp, RELAY_PRIVATE_KEY: key, RELAY_RPC_URLS: 'http://rpc.invalid' },
        encoding: 'utf8',
    });
    return {
        root,
        shm,
        tmp,
        start: (key, directories = [shm, tmp]) => run('start-in.mjs', directories, key),
        startAsOnPlatform: (key) => run('start-platform.mjs', [], key),
    };
}

test('replaces itself with the relay, whose environment names a 0600 key file in the first directory instead of holding the key', { skip }, (t) => {
    const { root, shm, tmp, start } = fixture(t);
    // Left behind by starts that stopped before the relay removed its file (both layouts, in either directory).
    writeFileSync(join(shm, 'relay-key-stale'), 'stale');
    writeFileSync(join(tmp, 'relay-key-stale'), 'stale');
    mkdirSync(join(tmp, 'relay-key-olddir'));
    writeFileSync(join(tmp, 'relay-key-olddir', 'key'), 'stale');
    writeFileSync(join(tmp, 'unrelated'), 'kept');

    const result = start(`0x${KEY_HEX}`);
    assert.equal(result.status, 0, result.stderr);
    const relay = JSON.parse(result.stdout);
    // execve: the same process, now running the relay entrypoint.
    assert.equal(relay.pid, result.pid);
    assert.deepEqual(relay.argv, [process.execPath, join(root, 'dist', 'main.js')]);
    // The kernel's copy of the environment (/proc/<pid>/environ) no longer holds the key.
    assert.ok(!relay.environ.some((entry) => entry.startsWith('RELAY_PRIVATE_KEY=')));
    assert.ok(!relay.environ.join('\n').toLowerCase().includes(KEY_HEX));
    assert.ok(relay.environ.includes('RELAY_RPC_URLS=http://rpc.invalid'));
    assert.ok(relay.environ.includes(`RELAY_PRIVATE_KEY_FILE=${relay.path}`));
    assert.equal(relay.remove, 'true');
    assert.equal(relay.content, `0x${KEY_HEX}`);
    assert.equal(relay.mode, 0o600);
    assert.equal(dirname(relay.path), shm);
    assert.deepEqual(readdirSync(shm), [basename(relay.path)]);
    assert.deepEqual(readdirSync(tmp), ['unrelated']);
    assert.match(basename(relay.path), /^relay-key-[0-9a-f]{32}$/);
});

test('takes the next directory when it cannot create files in the first: one that is missing, one without write permission', { skip }, (t) => {
    const { root, shm, tmp, start } = fixture(t);
    const missing = start(`0x${KEY_HEX}`, [join(root, 'missing'), tmp]);
    assert.equal(missing.status, 0, missing.stderr);
    const afterMissing = JSON.parse(missing.stdout);
    assert.equal(dirname(afterMissing.path), tmp);
    assert.equal(afterMissing.mode, 0o600);

    chmodSync(shm, 0o500);
    const readOnly = start(`0x${KEY_HEX}`);
    assert.equal(readOnly.status, 0, readOnly.stderr);
    const afterReadOnly = JSON.parse(readOnly.stdout);
    assert.equal(dirname(afterReadOnly.path), tmp);
    assert.equal(afterReadOnly.mode, 0o600);
    assert.deepEqual(readdirSync(shm), []);
    // The file of the start before is gone: the "relay" of this test never removes its own.
    assert.deepEqual(readdirSync(tmp), [basename(afterReadOnly.path)]);
});

test('started as the image does, it puts the key file in /dev/shm when it can create files there, else in os.tmpdir()', { skip }, (t) => {
    const { tmp, startAsOnPlatform } = fixture(t);
    let shmUsable = true;
    try {
        accessSync('/dev/shm', constants.W_OK | constants.X_OK);
    } catch {
        shmUsable = false;
    }
    const result = startAsOnPlatform(`0x${KEY_HEX}`);
    assert.equal(result.status, 0, result.stderr);
    const relay = JSON.parse(result.stdout);
    t.after(() => rmSync(relay.path, { force: true }));
    assert.equal(dirname(relay.path), shmUsable ? '/dev/shm' : tmp);
    assert.equal(relay.mode, 0o600);
    assert.equal(relay.content, `0x${KEY_HEX}`);
});

test('refuses a malformed or invalid key without leaving a file or printing the key', { skip }, (t) => {
    const { shm, tmp, start } = fixture(t);
    const malformed = start('0x1234');
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /Set RELAY_PRIVATE_KEY to the relay key/);
    const zero = start(`0x${'00'.repeat(32)}`);
    assert.notEqual(zero.status, 0);
    assert.match(zero.stderr, /does not contain a valid secp256k1 key/);
    assert.ok(!`${zero.stdout}${zero.stderr}`.includes('00'.repeat(32)));
    assert.deepEqual(readdirSync(shm), []);
    assert.deepEqual(readdirSync(tmp), []);
});
