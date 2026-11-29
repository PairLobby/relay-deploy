//! Kubernetes secret materializer. A projected Secret volume is root-owned, symlinked and,
//! with fsGroup, group-readable, so it cannot satisfy the runtime's owner-only (0600) rule.
//! This copies the two keys into an in-memory volume as regular 0600 files owned by the relay
//! UID, validating them first. Writes are atomic (same-directory temp file, fsync, rename), so
//! the relay's members watcher sees either the old or the new complete file. Diagnostics are
//! fixed codes; secret content and parser messages are never logged.

import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, open, readFile, realpath, rename, rm} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {parseMembers} from '@pairlobby/local-server';

export type MaterializeKeys = {
    /** Key (file name) of the create token inside the projected Secret volume. */
    createToken: string;
    /** Key (file name) of the members JSONL inside the projected Secret volume. */
    members: string;
};

export type MaterializeOptions = {
    sourceDirectory: string;
    targetDirectory: string;
    keys: MaterializeKeys;
    /** File names written in the target directory; the container's env names these. */
    targetNames: MaterializeKeys;
    /**
     * Startup (true, the default) refuses a valid but empty member list, so a pod never starts
     * with nobody able to log in. Refresh (false) materializes it: a valid empty list revokes
     * every member. Missing or malformed input is invalid in both modes.
     */
    requireMembers?: boolean;
};

export type MaterializeOutcome = {
    createToken: 'written' | 'unchanged';
    members: 'written' | 'unchanged';
    memberCount: number;
};

/** A materialization failure; `code` and `message` are fixed text, safe to log. */
export class MaterializeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = 'MaterializeError';
        this.code = code;
    }
}

const MAX_SECRET_BYTES = 1024 * 1024;
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,253}$/;

function checkName(name: string): void {
    if (!KEY_PATTERN.test(name) || name === '.' || name === '..' || name.startsWith('..') || basename(name) !== name) {
        throw new MaterializeError('key_invalid', 'a secret key or target name is not a plain file name');
    }
}

async function readSecret(directory: string, key: string): Promise<string> {
    let text: string;
    try {
        // Projected keys are symlinks into ..data; reading follows them, which is intended here.
        const handle = await open(join(directory, key), constants.O_RDONLY);
        try {
            const info = await handle.stat();
            if (!info.isFile() || info.size > MAX_SECRET_BYTES) {
                throw new MaterializeError('secret_too_large', 'a secret key is larger than allowed or is not a regular file');
            }
            const buffer = Buffer.alloc(MAX_SECRET_BYTES + 1);
            let length = 0;
            while (length <= MAX_SECRET_BYTES) {
                const {bytesRead} = await handle.read(buffer, length, buffer.length - length, length);
                length += bytesRead;
                if (length > MAX_SECRET_BYTES) {
                    throw new MaterializeError('secret_too_large', 'a secret key is larger than allowed');
                }
                if (bytesRead === 0) {
                    break;
                }
            }
            text = buffer.subarray(0, length).toString('utf8');
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (error instanceof MaterializeError) {
            throw error;
        }
        throw new MaterializeError('secret_unreadable', 'a secret key cannot be read from the mounted Secret');
    }
    return text;
}

function validateCreateToken(text: string): string {
    const token = text.trim();
    if (!token || /[\s\x00-\x1f\x7f]/.test(token)) {
        throw new MaterializeError('create_token_invalid', 'the create token must be one non-empty line without spaces');
    }
    return `${token}\n`;
}

function validateMembers(text: string, requireMembers: boolean): number {
    let size: number;
    try {
        size = parseMembers(text).size;
    } catch {
        throw new MaterializeError('members_invalid', 'the members JSONL in the Secret is invalid');
    }
    if (size === 0 && requireMembers) {
        throw new MaterializeError('members_empty', 'the members JSONL in the Secret has no members');
    }
    return size;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

async function currentDigest(path: string): Promise<string | null> {
    try {
        const info = await lstat(path);
        if (!info.isFile()) {
            throw new MaterializeError('target_invalid', 'a target path is not a regular file');
        }
        if ((info.mode & 0o077) !== 0) {
            return null;
        }
        return digest(await readFile(path, 'utf8'));
    } catch (error) {
        if (error instanceof MaterializeError) {
            throw error;
        }
        return null;
    }
}

async function syncDirectory(directory: string): Promise<void> {
    const handle = await open(directory, constants.O_RDONLY);
    try {
        await handle.sync();
    } catch {
        // Some filesystems refuse fsync on a directory; the rename is still atomic.
    } finally {
        await handle.close();
    }
}

/** Atomically replaces `name` in `directory` with `text`, mode 0600; returns whether it changed. */
async function writeAtomic(directory: string, name: string, text: string): Promise<'written' | 'unchanged'> {
    const target = join(directory, name);
    if ((await currentDigest(target)) === digest(text)) {
        return 'unchanged';
    }
    const temporary = join(directory, `.${name}.tmp-${randomUUID()}`);
    let created = false;
    try {
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        created = true;
        try {
            await handle.writeFile(text);
            await handle.chmod(0o600);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temporary, target);
        await syncDirectory(directory);
    } catch (error) {
        if (created) {
            await rm(temporary, {force: true}).catch(() => undefined);
        }
        if (error instanceof MaterializeError) {
            throw error;
        }
        throw new MaterializeError('target_write_failed', 'the in-memory secrets volume could not be written');
    }
    return 'written';
}

/**
 * Validates both keys before writing either, so an invalid Secret never replaces a valid
 * materialized copy. The members file is written last; the relay rereads it on change.
 */
export async function materializeSecrets(options: MaterializeOptions): Promise<MaterializeOutcome> {
    for (const name of [options.keys.createToken, options.keys.members, options.targetNames.createToken, options.targetNames.members]) {
        checkName(name);
    }
    if (options.targetNames.createToken === options.targetNames.members) {
        throw new MaterializeError('key_invalid', 'the two target names must differ');
    }
    // Bind both reads to one projected Secret generation. A concurrent rotation
    // cannot mix a create token from one generation with members from another.
    const generation = await realpath(join(options.sourceDirectory, '..data')).catch(() => options.sourceDirectory);
    const createToken = validateCreateToken(await readSecret(generation, options.keys.createToken));
    const membersText = await readSecret(generation, options.keys.members);
    const memberCount = validateMembers(membersText, options.requireMembers ?? true);
    const createOutcome = await writeAtomic(options.targetDirectory, options.targetNames.createToken, createToken);
    const membersOutcome = await writeAtomic(options.targetDirectory, options.targetNames.members, membersText);
    return {createToken: createOutcome, members: membersOutcome, memberCount};
}

export type MaterializerLogLine = {level: 'info' | 'error'; event: string; code?: string; memberCount?: number};
export type WatchOptions = MaterializeOptions & {
    intervalMs: number;
    log: (line: MaterializerLogLine) => void;
    signal?: AbortSignal;
};

/**
 * Re-materializes on an interval. A missing key or malformed input keeps the last valid files
 * and logs a fixed code. A valid empty member list is written, which revokes everyone: an
 * operator's deliberate revocation must never be held back by last-known-good. A changed
 * create token is materialized but only takes effect after a pod restart, because the relay
 * reads it once at startup; the log says so.
 */
export async function watchSecrets(options: WatchOptions): Promise<void> {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || options.intervalMs > 3600_000) {
        throw new MaterializeError('interval_invalid', 'the refresh interval is invalid');
    }
    let lastError: string | null = null;
    while (!options.signal?.aborted) {
        try {
            const outcome = await materializeSecrets({...options, requireMembers: false});
            lastError = null;
            if (outcome.members === 'written') {
                options.log(outcome.memberCount === 0
                    ? {level: 'info', event: 'members-empty-all-revoked', memberCount: 0}
                    : {level: 'info', event: 'members-materialized', memberCount: outcome.memberCount});
            }
            if (outcome.createToken === 'written') {
                options.log({level: 'info', event: 'create-token-changed-restart-required'});
            }
        } catch (error) {
            const code = error instanceof MaterializeError ? error.code : 'materialize_failed';
            if (code !== lastError) {
                options.log({level: 'error', event: 'materialize-failed-kept-last-valid', code});
            }
            lastError = code;
        }
        await new Promise<void>((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, options.intervalMs);
            options.signal?.addEventListener('abort', finish, {once: true});
            if (options.signal?.aborted) {
                finish();
            }
        });
    }
}
