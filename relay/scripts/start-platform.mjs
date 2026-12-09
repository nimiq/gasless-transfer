import { randomBytes } from 'node:crypto';
import { accessSync, constants, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPrivateKeyFile } from '../dist/config.js';

// The hosting platform passes the key as the variable RELAY_PRIVATE_KEY, so it is in the environment this process was
// started with (relay/README.md, "Hosting platforms"). The kernel keeps that environment readable in
// /proc/<pid>/environ for the life of the process, whatever is later deleted from process.env. So the key goes to an
// owner-only file, and this process replaces itself (execve: the same pid, a new image and environment) with the
// relay, whose environment names the file instead. The relay deletes the file as soon as it has read the key
// (RELAY_PRIVATE_KEY_FILE_REMOVE); from then on the key exists only in the relay's memory.

const PREFIX = 'relay-key-';

/** Whether this process can create files in `directory`. */
function canCreateFilesIn(directory) {
    try {
        accessSync(directory, constants.W_OK | constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Removes the key files that earlier starts left in `directory`: starts that were stopped (a signal) before the relay
 * had read and deleted its file.
 */
function removeKeyFilesOfEarlierStarts(directory) {
    let names;
    try {
        names = readdirSync(directory);
    } catch {
        // Missing or not listable: no file of an earlier start can be found in it.
        return;
    }
    for (const name of names) {
        if (!name.startsWith(PREFIX)) continue;
        try {
            rmSync(join(directory, name), { recursive: true, force: true });
        } catch {
            // Not this user's: not a file of an earlier start.
        }
    }
}

/**
 * Starts the relay with its key in a file in the first of `directories` that this process can create files in. If it
 * can in none of them, the last one is taken, and writing the file fails with the reason.
 */
export function startRelay(directories) {
    if (process.getuid?.() !== 1000 || process.getgid?.() !== 1000) {
        throw new Error('The relay must run as uid/gid 1000');
    }
    if (typeof process.execve !== 'function') {
        throw new Error('This Node.js runtime has no process.execve; the key would stay in the relay environment');
    }

    const key = process.env.RELAY_PRIVATE_KEY;
    if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
        throw new Error('Set RELAY_PRIVATE_KEY to the relay key, as a secret variable of the platform');
    }

    // In every directory, not only the one of this start: an earlier start can have taken another one.
    for (const directory of directories) removeKeyFilesOfEarlierStarts(directory);

    process.umask(0o077);
    const directory = directories.find(canCreateFilesIn) ?? directories.at(-1);
    const path = join(directory, `${PREFIX}${randomBytes(16).toString('hex')}`);
    const env = { ...process.env, RELAY_PRIVATE_KEY_FILE: path, RELAY_PRIVATE_KEY_FILE_REMOVE: 'true' };
    delete env.RELAY_PRIVATE_KEY;
    try {
        // `wx` (O_CREAT | O_EXCL) never writes through an existing file or symlink.
        writeFileSync(path, key, { mode: 0o600, flag: 'wx' });
        readPrivateKeyFile(path);
        // Returns only on failure.
        process.execve(process.execPath, [process.execPath, fileURLToPath(new URL('../dist/main.js', import.meta.url))], env);
    } catch (err) {
        rmSync(path, { force: true });
        throw err;
    }
}

// Only when run as the program, not when imported (the tests start the relay with directories of their own). /dev/shm
// is a tmpfs on Linux, in a container too: a key file in it is kept in memory, while one in os.tmpdir() is written to
// the container's writable layer, which is on disk.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    startRelay(['/dev/shm', tmpdir()]);
}
