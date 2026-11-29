#!/usr/bin/env node
import {randomBytes} from 'node:crypto';
import {mkdir, readdir, realpath} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {defaultConfig, planDeployment, PublicError, readConfig} from '../../config/src/index.js';
import type {DeploymentConfig} from '../../config/src/index.js';
import {renderCompose} from '../../../targets/compose/src/index.js';
import {createBackup, restoreBackup} from './backup.js';
import {backupDeployment, restoreDeployment} from './deployment-backup.js';
import {diagnose} from './diagnose.js';
import {initializeMembers, issueMember, listMembers, revokeMember} from './members.js';
import {requirePrivateFileSupport, withExclusiveLock, writeNewPrivate} from './files.js';

type CliInput = {positionals: string[]; values: Record<string, string | boolean | undefined>};
type LoadedConfig = {path: string; directory: string; config: DeploymentConfig};
type InitResult = {directory: string; configFile: string; next: string};

const HELP = `pairlobby-deploy — portable relay administration

init --directory <new-or-empty-directory> [--name <name>]
validate --config <file> [--json]
plan --config <file> [--json]
render --config <file> --out <new-compose-file>
member list --store <members.jsonl> [--json]
member issue <handle> --store <members.jsonl> --token-out <new-file> [--name <name>] [--revision <hash>] [--json]
member revoke <handle> --store <members.jsonl> [--revision <hash>] [--json]
backup --config <file> [--compose-file <file>] [--json]
backup --config <file> --offline [--json]    only after stopping the relay
restore --config <file> --manifest <file> [--compose-file <file>] [--json]
restore --manifest <file> --data-directory <empty-directory> [--json]
diagnose --config <file> [--json]

Plans and diagnosis never deploy or create rooms. Credentials are written only to protected files.
Only the portable Compose profile is implemented in this release.
`;

function argumentsFor(args: string[]): CliInput {
    try {
        return parseArgs({args, allowPositionals: true, strict: true, options: {
            directory: {type: 'string'}, name: {type: 'string'}, config: {type: 'string'}, out: {type: 'string'},
            store: {type: 'string'}, 'token-out': {type: 'string'}, revision: {type: 'string'}, manifest: {type: 'string'},
            'data-directory': {type: 'string'}, 'compose-file': {type: 'string'}, offline: {type: 'boolean'}, json: {type: 'boolean'}, help: {type: 'boolean'}
        }});
    } catch {
        throw new PublicError('invalid_arguments', 'Unsupported or incomplete arguments. Run pairlobby-deploy --help.');
    }
}

function flags(input: CliInput, allowed: string[], positions: number): void {
    if (input.positionals.length !== positions || Object.keys(input.values).some((key) => ![...allowed, 'json', 'help'].includes(key))) {
        throw new PublicError('invalid_arguments', 'Unsupported arguments for this command. Run pairlobby-deploy --help.');
    }
}

function required(input: CliInput, key: string): string {
    const value = input.values[key];
    if (typeof value !== 'string' || !value.trim()) {
        throw new PublicError('invalid_arguments', 'A required option is missing. Run pairlobby-deploy --help.');
    }
    return value;
}

async function configuration(input: CliInput): Promise<LoadedConfig> {
    const path = await realpath(resolve(required(input, 'config'))).catch(() => {
        throw new PublicError('config_unreadable', 'The configuration file could not be located.');
    });
    return {path, directory: dirname(path), config: await readConfig(path)};
}

async function initialize(directory: string, name?: string): Promise<InitResult> {
    requirePrivateFileSupport();
    if (process.getuid?.() === 0) {
        throw new PublicError('root_operator', 'Run init as the non-root account that will own the relay data and credential files.');
    }
    const config = defaultConfig(name);
    const location = resolve(directory);
    await mkdir(location, {recursive: true, mode: 0o700});
    return withExclusiveLock(resolve(location, '.init'), async () => {
        if ((await readdir(location)).some((entry) => entry !== '.init.lock')) {
            throw new PublicError('directory_not_empty', 'Choose a new or empty installation directory. Existing files are never overwritten.');
        }
        for (const part of ['backups', 'secrets', 'credentials']) {
            await mkdir(resolve(location, part), {mode: 0o700});
        }
        await writeNewPrivate(resolve(location, config.authentication.createTokenFile), randomBytes(32).toString('base64url') + '\n');
        await initializeMembers(resolve(location, config.authentication.membersFile));
        const configFile = resolve(location, 'relay-deploy.json');
        await writeNewPrivate(configFile, JSON.stringify(config, null, 4) + '\n');
        await writeNewPrivate(resolve(location, '.env'), `RELAY_UID=${process.getuid!()}\nRELAY_GID=${process.getgid!()}\n`);
        await writeNewPrivate(resolve(location, '.gitignore'), 'data/\nbackups/\nsecrets/\ncredentials/\n.env\n');
        return {directory: location, configFile, next: 'Issue a personal member credential into credentials/, then render the Compose file in this directory. No relay was started.'};
    });
}

function output(value: unknown): void {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export async function runCli(args: string[]): Promise<number> {
    try {
        const input = argumentsFor(args);
        if (input.values.help || input.positionals.length === 0) {
            process.stdout.write(HELP);
            return 0;
        }
        const command = input.positionals[0];
        if (command === 'init') {
            flags(input, ['directory', 'name'], 1);
            output(await initialize(required(input, 'directory'), typeof input.values.name === 'string' ? input.values.name : undefined));
            return 0;
        }
        if (command === 'member') {
            const action = input.positionals[1];
            if (action === 'list') {
                flags(input, ['store'], 2);
                output(await listMembers(required(input, 'store')));
                return 0;
            }
            if (action !== 'issue' && action !== 'revoke') {
                throw new PublicError('invalid_arguments', 'Choose member list, issue or revoke.');
            }
            flags(input, action === 'issue' ? ['store', 'token-out', 'name', 'revision'] : ['store', 'revision'], 3);
            const storePath = required(input, 'store');
            const expectedRevision = typeof input.values.revision === 'string' ? input.values.revision : (await listMembers(storePath)).revision;
            const handle = input.positionals[2]!;
            if (action === 'issue') {
                output(await issueMember({storePath, tokenPath: required(input, 'token-out'), handle, ...(typeof input.values.name === 'string' ? {name: input.values.name} : {}), expectedRevision}));
            } else {
                output({...await revokeMember({storePath, handle, expectedRevision}), notice: 'Personal login is revoked. Existing room credentials require separate room-access revocation.'});
            }
            return 0;
        }
        if (command === 'restore') {
            flags(input, ['manifest', 'data-directory', 'config', 'compose-file'], 1);
            if (input.values.config) {
                if (input.values['data-directory']) {
                    throw new PublicError('invalid_arguments', 'Choose a deployment-volume restore or a separate directory restore.');
                }
                const loaded = await configuration(input);
                output(await restoreDeployment({config: loaded.config, directory: loaded.directory, manifestPath: required(input, 'manifest'), ...(typeof input.values['compose-file'] === 'string' ? {composeFile: input.values['compose-file']} : {})}));
            } else {
                if (input.values['compose-file']) {
                    throw new PublicError('invalid_arguments', 'A Compose restore requires its configuration.');
                }
                output(await restoreBackup({manifestPath: required(input, 'manifest'), dataDirectory: required(input, 'data-directory')}));
            }
            return 0;
        }
        if (!['validate', 'plan', 'render', 'backup', 'diagnose'].includes(command!)) {
            throw new PublicError('invalid_arguments', 'Unknown command. Run pairlobby-deploy --help.');
        }
        flags(input, command === 'render' ? ['config', 'out'] : command === 'backup' ? ['config', 'compose-file', 'offline'] : ['config'], 1);
        const loaded = await configuration(input);
        if (command === 'validate') {
            output({valid: true, schemaVersion: 1});
        } else if (command === 'plan') {
            output(planDeployment(loaded.config));
        } else if (command === 'render') {
            const path = resolve(required(input, 'out'));
            if (await realpath(dirname(path)).catch(() => '') !== loaded.directory) {
                throw new PublicError('invalid_render_location', 'Write the Compose document beside its configuration so relative mounts stay in the installation directory.');
            }
            await writeNewPrivate(path, renderCompose(loaded.config));
            output({file: path, started: false});
        } else if (command === 'backup') {
            if (input.values.offline && loaded.config.storage.kind === 'local-block') {
                output(await createBackup({dataDirectory: resolve(loaded.directory, loaded.config.storage.directory), backupDirectory: resolve(loaded.directory, loaded.config.backup.directory), keep: loaded.config.backup.keep}));
            } else {
                output(await backupDeployment({config: loaded.config, directory: loaded.directory, offline: input.values.offline === true, ...(typeof input.values['compose-file'] === 'string' ? {composeFile: input.values['compose-file']} : {})}));
            }
        } else {
            const result = await diagnose(loaded.config);
            output(result);
            return result.ok ? 0 : 1;
        }
        return 0;
    } catch (error) {
        const safe = error instanceof PublicError ? error : new PublicError('operation_failed', 'The operation could not be completed. Check paths, permissions and supported configuration; secret values are not included in diagnostics.');
        process.stderr.write(JSON.stringify({error: {code: safe.code, message: safe.message}}) + '\n');
        return safe.code === 'store_busy' ? 75 : 2;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.exitCode = await runCli(process.argv.slice(2));
}
