import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {spawn} from 'node:child_process';

export type DataLock = {release: () => Promise<void>};

export class DataLockError extends Error {
    readonly code: string;
    readonly exitCode: number;

    constructor(code: string, exitCode: number) {
        super(code === 'data_locked' ? 'Another relay holds this data directory.' : code === 'storage_locking_unsupported' ? 'This filesystem does not enforce the required locks. Use a Docker local volume or validated persistent block storage.' : 'The data-directory lock could not be acquired.');
        this.code = code;
        this.exitCode = exitCode;
    }
}

/** Node owns the descriptor before flock is called, so Node startup cannot close an inherited lock descriptor. */
export async function acquireDataLock(path: string): Promise<DataLock> {
    const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600).catch(() => {
        throw new DataLockError('data_not_writable', 1);
    });
    try {
        if (!(await file.stat()).isFile()) {
            throw new DataLockError('data_lock_invalid', 1);
        }
        await new Promise<void>((resolve, reject) => {
            // Descriptor 3 is a dup of Node's own open-file description. flock exits
            // after acquiring it; the lock remains held by the descriptor kept here.
            const child = spawn('flock', ['--nonblock', '--conflict-exit-code', '75', '3'], {stdio: ['ignore', 'ignore', 'ignore', file.fd]});
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                reject(new DataLockError('data_lock_timeout', 1));
            }, 5000);
            child.once('error', () => {
                clearTimeout(timer);
                reject(new DataLockError('data_lock_unavailable', 1));
            });
            child.once('exit', (code) => {
                clearTimeout(timer);
                if (code === 0) {
                    resolve();
                } else {
                    reject(new DataLockError(code === 75 ? 'data_locked' : 'data_lock_failed', code === 75 ? 75 : 1));
                }
            });
        });
        const effective = await new Promise<boolean>((resolve) => {
            // Some shared host filesystems report successful flock without
            // excluding another opener. Probe the required property before SQL I/O.
            const child = spawn('flock', ['--nonblock', '--conflict-exit-code', '75', path, '/bin/true'], {stdio: 'ignore'});
            const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false); }, 5000);
            child.once('error', () => { clearTimeout(timer); resolve(false); });
            child.once('exit', (code) => { clearTimeout(timer); resolve(code === 75); });
        });
        if (!effective) {
            throw new DataLockError('storage_locking_unsupported', 1);
        }
    } catch (error) {
        await file.close();
        throw error instanceof DataLockError ? error : new DataLockError('data_lock_failed', 1);
    }
    let released = false;
    return {release: async () => {
        if (!released) {
            released = true;
            await file.close();
        }
    }};
}
