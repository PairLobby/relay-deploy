//! Runs the pinned relay in-process for a single-writer container: validates the mounted
//! secrets and writable storage, serves a readiness endpoint that reflects startup and
//! draining, takes manifest backups through the admin backup implementation, and shuts
//! down within a configured grace period. It never logs secret values or raw error text.
//!
//! The container entry point opens its own descriptor and acquires flock(1) through a
//! duplicated child descriptor. The kernel releases the lock when the Node owner exits.

import {constants, watch, type FSWatcher} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {access, lstat, mkdir, open, readFile, readdir, rm, stat} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import {basename, dirname, join} from 'node:path';
import {parseMembers, relaySettings, startServer, type RunningServer} from '@pairlobby/local-server';
import {createBackup} from '../../../packages/admin/src/backup.js';

export type SupervisorPaths = {
    dataDirectory: string;
    backupDirectory: string;
    createTokenFile: string;
    membersFile: string;
};

export type SupervisorNetwork = {
    host: string;
    port: number;
    publicUrl: string;
    readinessHost: string;
    readinessPort: number;
};

export type SupervisorSchedule = {
    backupIntervalSeconds: number;
    backupKeep: number;
    shutdownGraceSeconds: number;
};

export type SupervisorOptions = {
    paths: SupervisorPaths;
    network: SupervisorNetwork;
    schedule: SupervisorSchedule;
    runtimeVersion: string;
    log?: (line: SupervisorLogLine) => void;
};

export type SupervisorLogLine = {
    level: 'info' | 'warn' | 'error';
    event: string;
    code?: string;
    message?: string;
    [key: string]: string | number | boolean | null | undefined;
};

export type SupervisorState = 'starting' | 'ready' | 'draining' | 'stopped';
export type BackupHealth = {lastSuccessfulBackupAt: string | null; lastFailureAt: string | null; lastFailureCode: string | null; running: boolean};

export type RunningSupervisor = {
    relayUrl: string;
    relayPort: number;
    readinessPort: number;
    state(): SupervisorState;
    reloadMembers(): void;
    backupNow(): Promise<boolean>;
    backupHealth(): BackupHealth;
    /** Marks unready, stops the relay, takes a final backup; resolves with the exit code. */
    stop(signal?: string): Promise<number>;
};

/** A startup failure whose code and message are fixed text, safe to log. */
export class SupervisorError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = 'SupervisorError';
        this.code = code;
    }
}

const TOKEN_FILE_MODE_MASK = 0o077;

function defaultLog(line: SupervisorLogLine): void {
    process.stdout.write(`${JSON.stringify({ts: new Date().toISOString(), ...line})}\n`);
}

async function requireOwnerOnlyFile(path: string, code: string): Promise<void> {
    let mode: number;
    try {
        const info = await stat(path);
        if (!info.isFile()) {
            throw new SupervisorError(code, 'a mounted secret is not a regular file');
        }
        mode = info.mode;
    } catch (error) {
        if (error instanceof SupervisorError) {
            throw error;
        }
        throw new SupervisorError(code, 'a mounted secret file cannot be read');
    }
    if ((mode & TOKEN_FILE_MODE_MASK) !== 0) {
        throw new SupervisorError(code, 'a mounted secret file must be readable only by its owner (mode 600)');
    }
}

async function requireWritableDirectory(directory: string, code: string): Promise<void> {
    const probe = join(directory, `.pairlobby-write-probe-${randomUUID()}`);
    let created = false;
    try {
        await access(directory, constants.W_OK);
        const handle = await open(probe, 'wx', 0o600);
        created = true;
        try {
            await handle.writeFile('probe');
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rm(probe, {force: true});
    } catch {
        if (created) {
            await rm(probe, {force: true}).catch(() => undefined);
        }
        throw new SupervisorError(code, 'a storage directory is missing or not writable');
    }
}

async function validateMembers(path: string): Promise<number> {
    let text: string;
    try {
        text = await readFile(path, 'utf8');
    } catch {
        throw new SupervisorError('members_unreadable', 'the members file cannot be read');
    }
    let size: number;
    try {
        size = parseMembers(text).size;
    } catch {
        throw new SupervisorError('members_invalid', 'the members file is invalid; run pairlobby-deploy member list for details');
    }
    if (size === 0) {
        throw new SupervisorError('members_empty', 'the members file has no members; issue a personal credential before starting the relay');
    }
    return size;
}

function relayEnvironment(options: SupervisorOptions): NodeJS.ProcessEnv {
    // Only file paths and fixed policy reach the runtime's settings parser; never secret values.
    return {
        PAIRLOBBY_CREATE_TOKEN_FILE: options.paths.createTokenFile,
        PAIRLOBBY_MEMBERS_FILE: options.paths.membersFile,
        PAIRLOBBY_LOGIN_MODE: 'token',
        PAIRLOBBY_TEAM_TOKEN_LOGIN: 'off',
    };
}

/** Fixed runtime log events pass through; anything else is reduced to its event name. */
function runtimeLogWriter(log: (line: SupervisorLogLine) => void): (line: string) => void {
    return (line: string) => {
        let event = 'runtime';
        let level: SupervisorLogLine['level'] = 'info';
        try {
            const parsed: unknown = JSON.parse(line);
            if (parsed && typeof parsed === 'object') {
                const record = parsed as Record<string, unknown>;
                if (typeof record['event'] === 'string' && /^[a-z0-9-]{1,40}$/.test(record['event'])) {
                    event = `runtime-${record['event']}`;
                }
                if (record['level'] === 'error' || record['level'] === 'warn') {
                    level = record['level'];
                }
            }
        } catch {
            // Not JSON: report only that something was logged.
        }
        log({level, event});
    };
}

function readinessServer(state: () => SupervisorState, backupHealth: () => BackupHealth): Server {
    return createServer((request, response) => {
        const path = (request.url ?? '').split('?', 1)[0];
        if (request.method !== 'GET') {
            response.writeHead(405).end();
            return;
        }
        if (path === '/livez') {
            response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'});
            response.end(JSON.stringify({live: true}));
            return;
        }
        if (path === '/readyz') {
            const current = state();
            response.writeHead(current === 'ready' ? 200 : 503, {'content-type': 'application/json', 'cache-control': 'no-store'});
            response.end(JSON.stringify({ready: current === 'ready', state: current}));
            return;
        }
        if (path === '/status') {
            const current = state();
            response.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'});
            response.end(JSON.stringify({ready: current === 'ready', state: current, backup: backupHealth()}));
            return;
        }
        response.writeHead(404).end();
    });
}

function listen(server: Server, host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            const address = server.address();
            resolve(typeof address === 'object' && address !== null ? address.port : port);
        });
    });
}

function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}

export async function startSupervisor(options: SupervisorOptions): Promise<RunningSupervisor> {
    const log = options.log ?? defaultLog;
    let current: SupervisorState = 'starting';
    let backupRunning: Promise<boolean> | null = null;
    let lastSuccessfulBackupAt: string | null = null;
    let lastFailureAt: string | null = null;
    let lastFailureCode: string | null = null;
    const backupHealth = (): BackupHealth => ({lastSuccessfulBackupAt, lastFailureAt, lastFailureCode, running: backupRunning !== null});
    const readiness = readinessServer(() => current, backupHealth);
    const readinessPort = await listen(readiness, options.network.readinessHost, options.network.readinessPort);

    let started: RunningServer | undefined;
    try {
        await requireWritableDirectory(options.paths.dataDirectory, 'data_not_writable');
        await mkdir(options.paths.backupDirectory, {recursive: false}).catch(() => undefined);
        await requireWritableDirectory(options.paths.backupDirectory, 'backups_not_writable');
        const database = await lstat(join(options.paths.dataDirectory, 'rooms.sqlite')).catch((error: unknown) => {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
                return null;
            }
            throw new SupervisorError('data_not_readable', 'the relay database could not be inspected');
        });
        if (database && !database.isFile()) {
            throw new SupervisorError('data_file_invalid', 'the relay database must be a regular file');
        }
        if (!database) {
            const [dataFiles, backupFiles] = await Promise.all([readdir(options.paths.dataDirectory), readdir(options.paths.backupDirectory)]);
            if (dataFiles.some((name) => name.startsWith('.restore')) || backupFiles.some((name) => /^backup-.*\.(sqlite|manifest\.json)$/u.test(name))) {
                throw new SupervisorError('restore_required', 'history or an interrupted restore exists; restore into an empty data directory before starting');
            }
        }
        await requireOwnerOnlyFile(options.paths.createTokenFile, 'create_token_unusable');
        await requireOwnerOnlyFile(options.paths.membersFile, 'members_unreadable');
        const members = await validateMembers(options.paths.membersFile);

        let settings: ReturnType<typeof relaySettings>;
        try {
            settings = relaySettings({}, relayEnvironment(options));
        } catch {
            throw new SupervisorError('relay_settings_invalid', 'the relay settings are invalid; run pairlobby-deploy validate');
        }
        if (!settings.createToken || !settings.membersFile) {
            throw new SupervisorError('relay_settings_invalid', 'the relay settings are invalid; run pairlobby-deploy validate');
        }
        try {
            started = await startServer({
                version: options.runtimeVersion,
                host: options.network.host,
                port: options.network.port,
                dataFile: join(options.paths.dataDirectory, 'rooms.sqlite'),
                publicUrl: options.network.publicUrl,
                createToken: settings.createToken,
                members: {file: settings.membersFile, log: runtimeLogWriter(log)},
                teamTokenLogin: false,
                allowedHosts: settings.allowedHosts,
                limits: settings.limits,
                roomLimits: settings.roomLimits,
                discovery: settings.discovery,
            });
        } catch {
            throw new SupervisorError('relay_start_failed', 'the relay could not start; check the data directory and port');
        }
        log({level: 'info', event: 'ready', members, runtimeVersion: options.runtimeVersion});
    } catch (error) {
        current = 'stopped';
        await started?.close().catch(() => {});
        await closeServer(readiness);
        throw error instanceof SupervisorError ? error : new SupervisorError('startup_failed', 'the relay could not start');
    }
    if (started === undefined) {
        current = 'stopped';
        await closeServer(readiness);
        throw new SupervisorError('startup_failed', 'the relay could not start');
    }
    const relay: RunningServer = started;
    current = 'ready';

    let memberWatch: FSWatcher | undefined;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    try {
        memberWatch = watch(dirname(options.paths.membersFile), {persistent: false}, (_event, filename) => {
            if (current !== 'ready' || (filename && filename.toString() !== basename(options.paths.membersFile))) {
                return;
            }
            clearTimeout(reloadTimer);
            reloadTimer = setTimeout(() => {
                if (current === 'ready') {
                    relay.reloadMembers();
                }
            }, 50);
            reloadTimer.unref();
        });
        memberWatch.on('error', () => {
            log({level: 'warn', event: 'members-watch-unavailable', message: 'Periodic runtime refresh remains active.'});
            memberWatch?.close();
            memberWatch = undefined;
        });
    } catch {
        log({level: 'warn', event: 'members-watch-unavailable', message: 'Periodic runtime refresh remains active.'});
    }

    const backupNow = (): Promise<boolean> => {
        if (backupRunning) {
            return backupRunning;
        }
        backupRunning = createBackup({
            dataDirectory: options.paths.dataDirectory,
            backupDirectory: options.paths.backupDirectory,
            keep: options.schedule.backupKeep,
        }).then(
            () => {
                lastSuccessfulBackupAt = new Date().toISOString();
                lastFailureCode = null;
                log({level: 'info', event: 'backup'});
                return true;
            },
            (error: unknown) => {
                const code = error && typeof error === 'object' && typeof (error as {code?: unknown}).code === 'string' && /^[a-z0-9_]{1,40}$/.test((error as {code: string}).code) ? (error as {code: string}).code : 'backup_failed';
                lastFailureAt = new Date().toISOString();
                lastFailureCode = code;
                if (code === 'retention_incomplete') {
                    lastSuccessfulBackupAt = lastFailureAt;
                }
                log({level: 'error', event: 'backup-failed', code});
                return code === 'retention_incomplete';
            },
        ).finally(() => {
            backupRunning = null;
        });
        return backupRunning;
    };
    const timer = setInterval(() => void backupNow(), options.schedule.backupIntervalSeconds * 1000);
    timer.unref();

    let stopping: Promise<number> | null = null;
    const stop = (signal = 'stop'): Promise<number> => {
        if (stopping) {
            return stopping;
        }
        current = 'draining';
        clearTimeout(reloadTimer);
        memberWatch?.close();
        log({level: 'info', event: 'draining', signal});
        clearInterval(timer);
        // Leave a margin inside the orchestrator's grace so the final log line is written.
        const budgetMs = Math.max(1000, (options.schedule.shutdownGraceSeconds - 2) * 1000);
        const work = (async () => {
            await relay.close();
            if (backupRunning) {
                await backupRunning;
            }
            const backedUp = await backupNow();
            return backedUp ? 0 : 1;
        })();
        const deadline = new Promise<number>((resolve) => {
            const handle = setTimeout(() => {
                log({level: 'error', event: 'shutdown-timeout'});
                resolve(1);
            }, budgetMs);
            handle.unref();
            void work.then(() => clearTimeout(handle), () => clearTimeout(handle));
        });
        stopping = Promise.race([work.catch(() => 1), deadline]).then(async (code) => {
            current = 'stopped';
            await closeServer(readiness);
            log({level: code === 0 ? 'info' : 'error', event: 'stopped', exitCode: code});
            return code;
        });
        return stopping;
    };

    return {
        relayUrl: `http://127.0.0.1:${relay.port}`,
        relayPort: relay.port,
        readinessPort,
        state: () => current,
        reloadMembers: () => relay.reloadMembers(),
        backupNow,
        backupHealth,
        stop,
    };
}
