#!/usr/bin/env node
//! Container entry point: obtains a kernel lock on a descriptor opened by this Node process.
//! Paths and the listening address are fixed by the image; the Compose document supplies only
//! non-secret settings: the public endpoint, secret file names inside the mounted secrets
//! directory, the backup schedule and the shutdown grace.

import {stat} from 'node:fs/promises';
import {basename} from 'node:path';
import {RUNTIME_VERSION} from '../../../packages/config/src/index.js';
import {startSupervisor, SupervisorError, type RunningSupervisor, type SupervisorLogLine} from './supervisor.js';
import {acquireDataLock, DataLockError, type DataLock} from './data-lock.js';

export const CONTAINER_DATA_DIRECTORY = '/data';
export const CONTAINER_BACKUP_DIRECTORY = '/backups';
export const CONTAINER_SECRETS_DIRECTORY = '/run/pairlobby-secrets';
export const CONTAINER_PORT = 8080;
export const CONTAINER_READINESS_PORT = 8081;

function log(line: SupervisorLogLine): void {
    process.stdout.write(`${JSON.stringify({ts: new Date().toISOString(), ...line})}\n`);
}

function fail(code: string, message: string): never {
    log({level: 'error', event: 'bad-settings', code, message});
    process.exit(2);
}

function wholeNumber(name: string, minimum: number, maximum: number): number {
    const raw = process.env[name]?.trim() ?? '';
    if (!/^\d{1,6}$/.test(raw)) {
        fail('setting_invalid', `${name} must be a whole number`);
    }
    const value = Number(raw);
    if (value < minimum || value > maximum) {
        fail('setting_invalid', `${name} is out of range`);
    }
    return value;
}

function secretFileName(name: string): string {
    const raw = process.env[name]?.trim() ?? '';
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(raw) || raw === '.' || raw === '..' || basename(raw) !== raw) {
        fail('setting_invalid', `${name} must be a file name inside the secrets directory`);
    }
    return `${CONTAINER_SECRETS_DIRECTORY}/${raw}`;
}

function publicUrl(): string {
    const raw = process.env['PAIRLOBBY_PUBLIC_URL']?.trim() ?? '';
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        fail('setting_invalid', 'PAIRLOBBY_PUBLIC_URL must be an http(s) origin');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
        fail('setting_invalid', 'PAIRLOBBY_PUBLIC_URL must be an http(s) origin');
    }
    return url.origin;
}

/**
 * A directory on the same device as the container's root filesystem is not a mount: the
 * operator's persistent volume is missing and writes would vanish with the container.
 * This detects a missing mount only; it cannot prove the mounted storage is persistent.
 */
async function requireSeparateMount(directory: string): Promise<void> {
    try {
        const [root, target] = await Promise.all([stat('/'), stat(directory)]);
        if (root.dev === target.dev) {
            fail('storage_not_mounted', 'a storage directory is not mounted; refusing to use the container filesystem');
        }
    } catch {
        fail('storage_not_mounted', 'a storage directory is missing');
    }
}

async function main(): Promise<void> {
    if (process.getuid?.() === 0) {
        fail('root_user', 'Run the relay as the non-root owner of its data and secret files.');
    }
    await requireSeparateMount(CONTAINER_DATA_DIRECTORY);
    await requireSeparateMount(CONTAINER_BACKUP_DIRECTORY);
    await requireSeparateMount(CONTAINER_SECRETS_DIRECTORY);
    for (const forbidden of ['PAIRLOBBY_CREATE_TOKEN', 'PAIRLOBBY_TRUSTED_PROXY_HEADER', 'PAIRLOBBY_PROXY_IS_ACCESS_GATE', 'PAIRLOBBY_BACKUP']) {
        if (process.env[forbidden] !== undefined) {
            fail('setting_unsupported', `${forbidden} is not supported by this image`);
        }
    }
    let supervisor: RunningSupervisor;
    let lock: DataLock | undefined;
    try {
        lock = await acquireDataLock(`${CONTAINER_DATA_DIRECTORY}/.pairlobby-relay.lock`);
        supervisor = await startSupervisor({
            paths: {
                dataDirectory: CONTAINER_DATA_DIRECTORY,
                backupDirectory: CONTAINER_BACKUP_DIRECTORY,
                createTokenFile: secretFileName('PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME'),
                membersFile: secretFileName('PAIRLOBBY_DEPLOY_MEMBERS_NAME'),
            },
            network: {
                host: '0.0.0.0',
                port: CONTAINER_PORT,
                publicUrl: publicUrl(),
                readinessHost: '127.0.0.1',
                readinessPort: CONTAINER_READINESS_PORT,
            },
            schedule: {
                backupIntervalSeconds: wholeNumber('PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS', 10, 86_400),
                backupKeep: wholeNumber('PAIRLOBBY_DEPLOY_BACKUP_KEEP', 1, 1000),
                shutdownGraceSeconds: wholeNumber('PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS', 10, 300),
            },
            runtimeVersion: RUNTIME_VERSION,
            log,
        });
    } catch (error) {
        await lock?.release();
        if (error instanceof DataLockError) {
            log({level: 'error', event: 'startup-failed', code: error.code, message: error.message});
            process.exit(error.exitCode);
        }
        if (error instanceof SupervisorError) {
            log({level: 'error', event: 'startup-failed', code: error.code, message: error.message});
        } else {
            log({level: 'error', event: 'startup-failed', code: 'startup_failed'});
        }
        process.exit(1);
    }
    const running = supervisor;
    // Keep the lease strongly referenced for the process lifetime. On a timed-out
    // drain, do not unlock while an old request could still be executing.
    const heldLock = lock;
    process.once('exit', () => { void heldLock?.release().catch(() => {}); });
    const onSignal = (signal: NodeJS.Signals): void => {
        void running.stop(signal).then((code) => process.exit(code), () => process.exit(1));
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    process.on('SIGHUP', () => running.reloadMembers());
}

void main();
