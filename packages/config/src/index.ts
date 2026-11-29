import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';

export const RUNTIME_VERSION = '0.37.0';

export class PublicError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'PublicError';
        this.code = code;
    }
}

export type BindStorageConfig = {kind: 'local-block'; persistent: true; directory: string};
export type VolumeStorageConfig = {kind: 'docker-volume'; persistent: true; volume: string};
export type StorageConfig = BindStorageConfig | VolumeStorageConfig;
export type AuthenticationConfig = {mode: 'personal-tokens'; createTokenFile: string; membersFile: string};
export type BackupConfig = {directory: string; intervalSeconds: number; keep: number};
export type DeploymentConfig = {
    schemaVersion: 1;
    name: string;
    target: 'compose';
    runtimeVersion: typeof RUNTIME_VERSION;
    endpoint: string;
    port: number;
    bindAddress: '127.0.0.1' | '0.0.0.0';
    storage: StorageConfig;
    authentication: AuthenticationConfig;
    backup: BackupConfig;
    shutdownGraceSeconds: number;
};
export type DeploymentPlan = {
    schemaVersion: 1;
    name: string;
    target: 'compose';
    runtimeVersion: string;
    endpoint: string;
    replicas: 1;
    stateOwnership: 'single-instance';
    config: DeploymentConfig;
    notices: string[];
};

function invalid(): never {
    throw new PublicError('invalid_config', 'Configuration does not match the supported deployment schema. Check docs/CONFIGURATION.md.');
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return invalid();
    }
    const fields = value as Record<string, unknown>;
    if (Object.keys(fields).length !== keys.length || keys.some((key) => !Object.hasOwn(fields, key)) || Object.keys(fields).some((key) => !keys.includes(key))) {
        return invalid();
    }
    return fields;
}

function integer(value: unknown, minimum: number, maximum: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        return invalid();
    }
    return value;
}

function relativePath(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 1024 || value.trim() !== value || isAbsolute(value) || /[\x00-\x1f\x7f\\$:{}]/u.test(value)) {
        return invalid();
    }
    const parts = value.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) {
        return invalid();
    }
    return value;
}

function overlap(left: string, right: string): boolean {
    return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export function parseConfig(input: unknown): DeploymentConfig {
    const value = object(input, ['schemaVersion', 'name', 'target', 'runtimeVersion', 'endpoint', 'port', 'bindAddress', 'storage', 'authentication', 'backup', 'shutdownGraceSeconds']);
    if (value.schemaVersion !== 1 || value.target !== 'compose' || value.runtimeVersion !== RUNTIME_VERSION || typeof value.name !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/u.test(value.name)) {
        return invalid();
    }
    if (value.bindAddress !== '127.0.0.1' && value.bindAddress !== '0.0.0.0') {
        return invalid();
    }
    if (typeof value.endpoint !== 'string' || value.endpoint.length > 2048 || /[\x00-\x20\x7f$]/u.test(value.endpoint)) {
        return invalid();
    }
    let endpoint: URL;
    try {
        endpoint = new URL(value.endpoint);
    } catch {
        return invalid();
    }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !endpoint.hostname) {
        return invalid();
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol === 'http:' && (!loopback || value.bindAddress !== '127.0.0.1')) {
        return invalid();
    }
    const volumeMode = value.storage !== null && typeof value.storage === 'object' && !Array.isArray(value.storage) && (value.storage as Record<string, unknown>).kind === 'docker-volume';
    const storage = object(value.storage, volumeMode ? ['kind', 'persistent', 'volume'] : ['kind', 'persistent', 'directory']);
    const auth = object(value.authentication, ['mode', 'createTokenFile', 'membersFile']);
    const backup = object(value.backup, ['directory', 'intervalSeconds', 'keep']);
    if (!['local-block', 'docker-volume'].includes(String(storage.kind)) || storage.persistent !== true || auth.mode !== 'personal-tokens') {
        return invalid();
    }
    const dataPath = volumeMode ? null : relativePath(storage.directory);
    const volume = storage.volume;
    if (volumeMode && (typeof volume !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/u.test(volume))) {
        return invalid();
    }
    const backupPath = relativePath(backup.directory);
    const tokenPath = relativePath(auth.createTokenFile);
    const membersPath = relativePath(auth.membersFile);
    const parent = (path: string) => path.slice(0, path.lastIndexOf('/'));
    if (!tokenPath.includes('/') || !membersPath.includes('/') || parent(tokenPath) !== parent(membersPath) || tokenPath === membersPath) {
        return invalid();
    }
    const secretPath = parent(tokenPath);
    if ((dataPath !== null && (overlap(dataPath, backupPath) || overlap(secretPath, dataPath))) || overlap(secretPath, backupPath)) {
        return invalid();
    }
    const port = integer(value.port, 1, 65535);
    if (endpoint.protocol === 'http:' && Number(endpoint.port || 80) !== port) {
        return invalid();
    }
    return {
        schemaVersion: 1,
        name: value.name,
        target: 'compose',
        runtimeVersion: RUNTIME_VERSION,
        endpoint: endpoint.origin,
        port,
        bindAddress: value.bindAddress,
        storage: volumeMode ? {kind: 'docker-volume', persistent: true, volume: volume as string} : {kind: 'local-block', persistent: true, directory: dataPath!},
        authentication: {mode: 'personal-tokens', createTokenFile: tokenPath, membersFile: membersPath},
        backup: {directory: backupPath, intervalSeconds: integer(backup.intervalSeconds, 10, 86400), keep: integer(backup.keep, 1, 1000)},
        shutdownGraceSeconds: integer(value.shutdownGraceSeconds, 10, 300)
    };
}

export async function readConfig(path: string): Promise<DeploymentConfig> {
    let parsed: unknown;
    try {
        const text = await readFile(path, 'utf8');
        if (Buffer.byteLength(text) > 64 * 1024) {
            return invalid();
        }
        parsed = JSON.parse(text);
    } catch {
        throw new PublicError('config_unreadable', 'The configuration could not be read as a supported JSON document.');
    }
    return parseConfig(parsed);
}

export function defaultConfig(name = 'pairlobby'): DeploymentConfig {
    return parseConfig({
        schemaVersion: 1,
        name,
        target: 'compose',
        runtimeVersion: RUNTIME_VERSION,
        endpoint: 'http://127.0.0.1:8080',
        port: 8080,
        bindAddress: '127.0.0.1',
        storage: {kind: 'docker-volume', persistent: true, volume: 'data'},
        authentication: {mode: 'personal-tokens', createTokenFile: 'secrets/create-token', membersFile: 'secrets/members.jsonl'},
        backup: {directory: 'backups', intervalSeconds: 60, keep: 10},
        shutdownGraceSeconds: 30
    });
}

export function planDeployment(config: DeploymentConfig): DeploymentPlan {
    const checked = parseConfig(config);
    return {
        schemaVersion: 1,
        name: checked.name,
        target: checked.target,
        runtimeVersion: checked.runtimeVersion,
        endpoint: checked.endpoint,
        replicas: 1,
        stateOwnership: 'single-instance',
        config: checked,
        notices: [
            ...(checked.bindAddress === '0.0.0.0' ? ['The published backend port is plain HTTP on all interfaces. Firewall it so only the configured TLS ingress can reach it.'] : []),
            checked.storage.kind === 'docker-volume' ? 'Live data uses a Docker local volume. It survives container replacement, not destruction of the Docker host or volume.' : 'Persistent local/block storage is an operator declaration; startup refuses filesystems that do not enforce required locks.',
            'The operator must issue a personal credential before startup. Team-token login and anonymous creation are disabled.',
            'HTTPS requires an operator-managed TLS ingress. Forwarded-address headers are not trusted.',
            'Backups cover room data; protect and recover the operator secret files separately.'
        ]
    };
}

/** Non-secret identity for the canonical configuration, used to refuse stale deployment artifacts. */
export function configurationFingerprint(config: DeploymentConfig): string {
    return createHash('sha256').update(JSON.stringify(parseConfig(config))).digest('hex');
}
