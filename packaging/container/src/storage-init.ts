// One-shot Docker-volume ownership setup. It sees only /data, never credentials or host directories.
import {chmod, chown, lstat, readdir} from 'node:fs/promises';

function identifier(name: string, minimum: number): number {
    const text = process.env[name] ?? '';
    if (!/^[0-9]{1,10}$/u.test(text)) {
        throw new Error('Invalid owner');
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < minimum || value > 2147483647) {
        throw new Error('Invalid owner');
    }
    return value;
}

try {
    const uid = identifier('RELAY_UID', 1);
    const gid = identifier('RELAY_GID', 0);
    const info = await lstat('/data');
    if (!info.isDirectory()) {
        throw new Error('Invalid volume');
    }
    const files = await readdir('/data');
    if (files.length === 0) {
        // The helper may initialize an empty volume only. It never recursively
        // changes the ownership of an existing deployment's database or files.
        await chown('/data', uid, gid);
        await chmod('/data', 0o700);
    } else if (info.uid !== uid || info.gid !== gid || (info.mode & 0o077) !== 0) {
        throw new Error('Existing ownership mismatch');
    }
    process.stdout.write(JSON.stringify({event: 'storage-initialized', uid, gid}) + '\n');
} catch {
    process.stderr.write(JSON.stringify({error: {code: 'storage_initialization_failed', message: 'The volume is missing or its existing ownership does not match the configured non-root relay owner. Existing files were not changed.'}}) + '\n');
    process.exitCode = 2;
}
