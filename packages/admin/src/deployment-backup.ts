import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {basename, dirname, join, resolve} from 'node:path';
import {realpath} from 'node:fs/promises';
import {configurationFingerprint, PublicError} from '../../config/src/index.js';
import type {DeploymentConfig} from '../../config/src/index.js';
import type {BackupResult} from './backup.js';

export type DeploymentBackupOptions = {config: DeploymentConfig; directory: string; composeFile?: string; offline?: boolean};
export type DeploymentRestoreOptions = DeploymentBackupOptions & {manifestPath: string};
export type DeploymentRestoreResult = {runtimeVersion: string; database: string; storage: 'docker-volume' | 'local-block'};
type DeploymentContext = {directory: string; common: string[]};
const execute = promisify(execFile);

async function docker(args: string[], timeout = 30_000): Promise<string> {
    try {
        const result = await execute('docker', args, {encoding: 'utf8', timeout, maxBuffer: 256 * 1024});
        return result.stdout;
    } catch {
        throw new PublicError('deployment_unavailable', 'The container operation failed. Check Docker and the rendered Compose deployment. Offline backup is a separate explicit mode for a stopped relay.');
    }
}

function record(text: string): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value as Record<string, unknown>;
        }
    } catch {
        // Docker and container output are never echoed on parse failures.
    }
    throw new PublicError('deployment_response_invalid', 'The deployment did not return the expected operation metadata.');
}

async function context(options: DeploymentBackupOptions): Promise<DeploymentContext> {
    const directory = await realpath(options.directory);
    const composeFile = resolve(options.composeFile ?? join(directory, 'compose.yaml'));
    if (await realpath(dirname(composeFile)).catch(() => '') !== directory) {
        throw new PublicError('invalid_compose_location', 'Use a Compose file inside the installation directory.');
    }
    const common = ['compose', '--project-directory', directory, '-f', composeFile, '-p', options.config.name];
    const document = record(await docker([...common, 'config', '--format', 'json']));
    const services = document.services as Record<string, unknown> | undefined;
    const relay = services?.relay as Record<string, unknown> | undefined;
    const labels = relay?.labels as Record<string, unknown> | undefined;
    if (labels?.['com.pairlobby.config-sha256'] !== configurationFingerprint(options.config)) {
        throw new PublicError('stale_deployment_plan', 'Render the current configuration into a new Compose file before using this operation.');
    }
    return {directory, common};
}

async function requireStopped(common: string[]): Promise<void> {
    if ((await docker([...common, 'ps', '-q', 'relay'])).trim()) {
        throw new PublicError('deployment_running', 'Stop the relay before an offline backup or restore.');
    }
}

export async function backupDeployment(options: DeploymentBackupOptions): Promise<BackupResult> {
    const {directory, common} = await context(options);
    let command: string[];
    if (options.offline) {
        await requireStopped(common);
        if (options.config.storage.kind === 'docker-volume') {
            await docker(['volume', 'inspect', `${options.config.name}-${options.config.storage.volume}`]);
        }
        command = [...common, 'run', '--rm', '-T', '--no-deps', '--entrypoint', 'node', 'relay'];
    } else {
        const id = (await docker([...common, 'ps', '-q', 'relay'])).trim();
        if (!/^[a-f0-9]{12,64}$/u.test(id)) {
            throw new PublicError('deployment_not_running', 'Exactly one matching relay container must be running for an online backup.');
        }
        const labels = record(await docker(['inspect', '--format', '{{json .Config.Labels}}', id]));
        const workingDirectory = typeof labels['com.docker.compose.project.working_dir'] === 'string' ? await realpath(labels['com.docker.compose.project.working_dir']).catch(() => '') : '';
        if (workingDirectory !== directory || labels['com.pairlobby.runtime-version'] !== options.config.runtimeVersion || labels['com.pairlobby.config-sha256'] !== configurationFingerprint(options.config)) {
            throw new PublicError('deployment_mismatch', 'The running container does not match this installation and configuration.');
        }
        command = [...common, 'exec', '-T', 'relay', 'node'];
    }
    const result = record(await docker([...command, '/app/dist/packages/admin/src/backup-worker.js', '--keep', String(options.config.backup.keep)], 120_000));
    if (result.runtimeVersion !== options.config.runtimeVersion || typeof result.manifest !== 'string' || typeof result.database !== 'string' || !/^\/backups\/backup-[0-9]+-[a-f0-9-]{36}\.manifest\.json$/u.test(result.manifest) || !/^\/backups\/backup-[0-9]+-[a-f0-9-]{36}\.sqlite$/u.test(result.database)) {
        throw new PublicError('deployment_response_invalid', 'The container did not return valid backup metadata.');
    }
    return {manifest: join(directory, options.config.backup.directory, basename(result.manifest)), database: join(directory, options.config.backup.directory, basename(result.database))};
}

export async function restoreDeployment(options: DeploymentRestoreOptions): Promise<DeploymentRestoreResult> {
    const {directory, common} = await context(options);
    await requireStopped(common);
    const manifest = await realpath(options.manifestPath);
    if (dirname(manifest) !== await realpath(join(directory, options.config.backup.directory)) || !/^backup-[0-9]+-[a-f0-9-]{36}\.manifest\.json$/u.test(basename(manifest))) {
        throw new PublicError('invalid_backup_manifest', 'Select a completed manifest inside the installation backup directory.');
    }
    if (options.config.storage.kind === 'docker-volume') {
        await docker([...common, 'run', '--rm', '-T', '--no-deps', 'storage-init']);
    }
    const result = record(await docker([...common, 'run', '--rm', '-T', '--no-deps', '--entrypoint', 'node', 'relay', '/app/dist/packages/admin/src/restore-worker.js', '--manifest', `/backups/${basename(manifest)}`], 120_000));
    if (result.runtimeVersion !== options.config.runtimeVersion || result.database !== '/data/rooms.sqlite') {
        throw new PublicError('deployment_response_invalid', 'The container did not return valid restore metadata.');
    }
    return {runtimeVersion: options.config.runtimeVersion, database: options.config.storage.kind === 'docker-volume' ? `${options.config.name}-${options.config.storage.volume}:/rooms.sqlite` : join(directory, options.config.storage.directory, 'rooms.sqlite'), storage: options.config.storage.kind};
}
