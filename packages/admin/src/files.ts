import {constants} from 'node:fs';
import {lstat, mkdir, open, realpath, rename, unlink} from 'node:fs/promises';
import type {Stats} from 'node:fs';
import {dirname, basename, join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {PublicError} from '../../config/src/index.js';

type ErrorCode = {code?: string};

export function hasCode(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && (error as ErrorCode).code === code;
}

export function requirePrivateFileSupport(): void {
    if (process.platform === 'win32') {
        throw new PublicError('permissions_unsupported', 'Secret-file administration requires POSIX permissions. Use WSL or a Linux administration container.');
    }
}

export async function readPrivateText(path: string, maximumBytes = 1024 * 1024): Promise<string> {
    requirePrivateFileSupport();
    try {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > maximumBytes || (process.getuid && stat.uid !== process.getuid())) {
                throw new PublicError('unsafe_secret_file', 'Use an owner-only regular file with one link and a supported size.');
            }
            return await file.readFile('utf8');
        } finally {
            await file.close();
        }
    } catch (error) {
        if (error instanceof PublicError) {
            throw error;
        }
        throw new PublicError('secret_file_unreadable', 'The protected file could not be read. Check its existence, ownership and permissions.');
    }
}

/** Bounded non-secret metadata read; downloaded manifests need not share the creator's UID. */
export async function readRegularText(path: string, maximumBytes: number): Promise<string> {
    try {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximumBytes) {
                throw new Error('Unsupported metadata file');
            }
            const buffer = Buffer.alloc(maximumBytes + 1);
            let length = 0;
            while (length <= maximumBytes) {
                const {bytesRead} = await file.read(buffer, length, buffer.length - length, length);
                length += bytesRead;
                if (length > maximumBytes) {
                    throw new Error('Metadata size limit');
                }
                if (bytesRead === 0) {
                    break;
                }
            }
            return buffer.subarray(0, length).toString('utf8');
        } finally {
            await file.close();
        }
    } catch {
        throw new PublicError('metadata_unreadable', 'The metadata file could not be read as a bounded regular file.');
    }
}

export async function syncDirectory(path: string): Promise<void> {
    const directory = await open(path, constants.O_RDONLY);
    try {
        await directory.sync();
    } catch (error) {
        if (!hasCode(error, 'EINVAL') && !hasCode(error, 'ENOTSUP')) {
            throw error;
        }
    } finally {
        await directory.close();
    }
}

export async function writeNewPrivate(path: string, data: string | Uint8Array): Promise<void> {
    requirePrivateFileSupport();
    try {
        await mkdir(dirname(path), {recursive: true, mode: 0o700});
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
            await file.writeFile(data);
            await file.sync();
        } finally {
            await file.close();
        }
        await syncDirectory(dirname(path));
    } catch (error) {
        throw new PublicError(hasCode(error, 'EEXIST') ? 'file_exists' : 'file_write_failed', 'The new protected file could not be created; existing files are never overwritten.');
    }
}

/** Resolve existing parent symlinks even when the final directory does not exist yet. */
export async function canonicalDestination(path: string): Promise<string> {
    let cursor = resolve(path);
    const tail: string[] = [];
    while (true) {
        try {
            return join(await realpath(cursor), ...tail);
        } catch (error) {
            if (!hasCode(error, 'ENOENT')) {
                throw new PublicError('invalid_path', 'The destination path cannot be resolved safely.');
            }
            const parent = dirname(cursor);
            if (parent === cursor) {
                throw new PublicError('invalid_path', 'The destination path cannot be resolved safely.');
            }
            tail.unshift(basename(cursor));
            cursor = parent;
        }
    }
}

export async function atomicReplacePrivate(path: string, text: string): Promise<void> {
    const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.pending`);
    try {
        await writeNewPrivate(temporary, text);
        await rename(temporary, path);
        await syncDirectory(dirname(path));
    } finally {
        await unlink(temporary).catch((error: unknown) => {
            if (!hasCode(error, 'ENOENT')) {
                throw new PublicError('file_cleanup_failed', 'A temporary operation file could not be removed.');
            }
        });
    }
}

export async function withExclusiveLock<T>(path: string, action: () => Promise<T>): Promise<T> {
    requirePrivateFileSupport();
    const lockPath = `${path}.lock`;
    const deadline = Date.now() + 1000;
    let file;
    while (!file) {
        try {
            file = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        } catch (error) {
            if (!hasCode(error, 'EEXIST')) {
                throw new PublicError('lock_failed', 'The administration lock could not be created.');
            }
            if (Date.now() >= deadline) {
                throw new PublicError('store_busy', 'The store is locked. Inspect the sibling .lock file; remove it only after confirming no administration process still owns it.');
            }
            await delay(25);
        }
    }
    let held: Stats | undefined;
    try {
        held = await file.stat();
        await file.writeFile(JSON.stringify({pid: process.pid, startedAt: new Date().toISOString()}) + '\n');
        await file.sync();
        return await action();
    } catch (error) {
        if (error instanceof PublicError) {
            throw error;
        }
        throw new PublicError('store_operation_failed', 'The store operation could not be confirmed. Inspect its current revision before retrying.');
    } finally {
        try {
            await file.close();
            const current = await lstat(lockPath).catch(() => null);
            if (held && current?.dev === held.dev && current.ino === held.ino) {
                await unlink(lockPath);
            }
        } catch {
            throw new PublicError('lock_cleanup_failed', 'The operation may have completed but its lock cleanup failed. Inspect the current revision before retrying.');
        }
    }
}
