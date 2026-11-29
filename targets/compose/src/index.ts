//! Renders a single-writer Docker Compose document for a validated deployment configuration.
//! Output is JSON, which is valid YAML. Operator strings are escaped against Compose
//! interpolation and never reach a shell command. No secret value is read or rendered:
//! only the secrets directory is mounted, read-only, and only file names are passed.

import {posix} from 'node:path';
import {configurationFingerprint, parseConfig, PublicError, type DeploymentConfig} from '../../../packages/config/src/index.js';

export const COMPOSE_IMAGE = 'pairlobby-relay:0.1.0';
export const CONTAINER_PORT = 8080;
export const CONTAINER_DATA = '/data';
export const CONTAINER_BACKUPS = '/backups';
export const CONTAINER_SECRETS = '/run/pairlobby-secrets';
/**
 * Non-secret variables naming the UID/GID that owns the installation's protected files.
 * `init` writes them to the installation's `.env`, which Compose reads from the project directory.
 */
export const UID_VARIABLE = 'RELAY_UID';
export const GID_VARIABLE = 'RELAY_GID';

type BindMount = {
    type: 'bind';
    source: string;
    target: string;
    read_only: boolean;
    bind: {create_host_path: false};
};

type VolumeMount = {
    type: 'volume';
    source: string;
    target: string;
    read_only: boolean;
    /** Never seed the volume from the image's /data; storage-init prepares an empty volume. */
    volume: {nocopy: true};
};

type TmpfsMount = {
    type: 'tmpfs';
    target: string;
    tmpfs: {size: number; mode: number};
};

type PortMapping = {
    target: number;
    published: string;
    host_ip: string;
    protocol: 'tcp';
};

type Healthcheck = {
    test: string[];
    interval: string;
    timeout: string;
    retries: number;
    start_period: string;
};

type DependsOn = {'storage-init': {condition: 'service_completed_successfully'}};

type RelayService = {
    image: string;
    pull_policy: 'never';
    init: true;
    restart: 'unless-stopped';
    read_only: true;
    user: string;
    cap_drop: string[];
    security_opt: string[];
    stop_signal: 'SIGTERM';
    stop_grace_period: string;
    deploy: {replicas: 1};
    depends_on?: DependsOn;
    ports: PortMapping[];
    volumes: Array<BindMount | VolumeMount | TmpfsMount>;
    environment: Record<string, string>;
    healthcheck: Healthcheck;
    labels: Record<string, string>;
};

/** One-shot root container that prepares an EMPTY named volume for the non-root relay. */
type StorageInitService = {
    image: string;
    pull_policy: 'never';
    restart: 'no';
    read_only: true;
    user: '0:0';
    network_mode: 'none';
    cap_drop: string[];
    cap_add: string[];
    security_opt: string[];
    entrypoint: string[];
    volumes: VolumeMount[];
    environment: Record<string, string>;
    labels: Record<string, string>;
};

type NamedVolume = {driver: 'local'; name: string};

type ComposeServices = {relay: RelayService; 'storage-init'?: StorageInitService};

type ComposeDocument = {
    name: string;
    services: ComposeServices;
    volumes?: {state: NamedVolume};
};

export const STATE_VOLUME_KEY = 'state';
export const STORAGE_INIT_SCRIPT = '/app/dist/packaging/container/src/storage-init.js';
const DOCKER_VOLUME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

/** Compose interpolates `$` in every string value; a doubled `$$` is a literal dollar sign. */
function literal(value: string): string {
    return value.replaceAll('$', '$$');
}

/** An installation-relative directory as a `./` path, so Compose resolves it beside the rendered file. */
function relativeSource(path: string): string {
    const normalized = posix.normalize(path);
    if (posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../') || normalized.includes('\0')) {
        throw new PublicError('compose_path_invalid', 'storage paths must stay inside the installation directory');
    }
    return normalized === '.' ? '.' : `./${normalized}`;
}

function projectName(name: string): string {
    const project = name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '');
    if (!project) {
        throw new PublicError('compose_name_invalid', 'the deployment name cannot be used as a Compose project name');
    }
    return project.slice(0, 63);
}

/** The single directory holding both secret files; the whole directory is mounted so atomic replacement is visible. */
type SecretsLayout = {directory: string; createToken: string; members: string};

function secretsLayout(config: DeploymentConfig): SecretsLayout {
    const createToken = posix.normalize(config.authentication.createTokenFile);
    const members = posix.normalize(config.authentication.membersFile);
    const directory = posix.dirname(members);
    if (posix.dirname(createToken) !== directory || directory === '.') {
        throw new PublicError('compose_secrets_layout', 'the create token and members file must be in the same secrets subdirectory');
    }
    const backups = posix.normalize(config.backup.directory);
    const others = config.storage.kind === 'local-block' ? [posix.normalize(config.storage.directory), backups] : [backups];
    for (const other of others) {
        if (other === directory || other.startsWith(`${directory}/`) || directory.startsWith(`${other}/`)) {
            throw new PublicError('compose_secrets_layout', 'the secrets directory must not overlap the data or backup directory');
        }
    }
    return {directory, createToken: posix.basename(createToken), members: posix.basename(members)};
}

function bind(source: string, target: string, readOnly: boolean): BindMount {
    return {type: 'bind', source: literal(relativeSource(source)), target, read_only: readOnly, bind: {create_host_path: false}};
}

export function renderCompose(config: DeploymentConfig): string {
    config = parseConfig(config);
    if (config.target !== 'compose') {
        throw new PublicError('compose_target', 'this configuration is not for the compose target');
    }
    const backups = posix.normalize(config.backup.directory);
    const secrets = secretsLayout(config);
    const endpoint = new URL(config.endpoint).origin;
    const grace = config.shutdownGraceSeconds;
    const uid = `\${${UID_VARIABLE}:?set ${UID_VARIABLE} to the owner of the installation files}`;
    const gid = `\${${GID_VARIABLE}:?set ${GID_VARIABLE} to the group of the installation files}`;

    let dataMount: BindMount | VolumeMount;
    let volumes: ComposeDocument['volumes'];
    let storageInit: StorageInitService | undefined;
    if (config.storage.kind === 'docker-volume') {
        const volumeName = `${config.name}-${config.storage.volume}`;
        if (!DOCKER_VOLUME_PATTERN.test(volumeName)) {
            throw new PublicError('compose_volume_invalid', 'the data volume name is not a valid Docker volume name');
        }
        const stateMount: VolumeMount = {type: 'volume', source: STATE_VOLUME_KEY, target: CONTAINER_DATA, read_only: false, volume: {nocopy: true}};
        dataMount = stateMount;
        // A Docker local volume on the engine's own storage, with no driver options, so that
        // flock and SQLite locking follow native container-storage semantics.
        volumes = {state: {driver: 'local', name: literal(volumeName)}};
        storageInit = {
            image: COMPOSE_IMAGE,
            pull_policy: 'never',
            restart: 'no',
            read_only: true,
            user: '0:0',
            network_mode: 'none',
            cap_drop: ['ALL'],
            cap_add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
            security_opt: ['no-new-privileges:true'],
            // Replaces the relay entrypoint; the script prepares only an empty volume.
            entrypoint: ['node', STORAGE_INIT_SCRIPT],
            volumes: [stateMount],
            environment: {RELAY_UID: uid, RELAY_GID: gid},
            labels: {'com.pairlobby.role': 'storage-init'},
        };
    } else {
        const storage = posix.normalize(config.storage.directory);
        if (storage === backups || storage.startsWith(`${backups}/`) || backups.startsWith(`${storage}/`)) {
            throw new PublicError('compose_storage_layout', 'the data and backup directories must be separate');
        }
        dataMount = bind(storage, CONTAINER_DATA, false);
    }

    const relay: RelayService = {
        image: COMPOSE_IMAGE,
        pull_policy: 'never',
        init: true,
        restart: 'unless-stopped',
        read_only: true,
        user: `${uid}:${gid}`,
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        stop_signal: 'SIGTERM',
        stop_grace_period: `${grace}s`,
        deploy: {replicas: 1},
        ...(storageInit ? {depends_on: {'storage-init': {condition: 'service_completed_successfully' as const}}} : {}),
        ports: [{target: CONTAINER_PORT, published: String(config.port), host_ip: config.bindAddress, protocol: 'tcp'}],
        volumes: [
            dataMount,
            bind(backups, CONTAINER_BACKUPS, false),
            bind(secrets.directory, CONTAINER_SECRETS, true),
            {type: 'tmpfs', target: '/tmp', tmpfs: {size: 16 * 1024 * 1024, mode: 0o1777}},
        ],
        environment: {
            PAIRLOBBY_PUBLIC_URL: literal(endpoint),
            PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME: literal(secrets.createToken),
            PAIRLOBBY_DEPLOY_MEMBERS_NAME: literal(secrets.members),
            PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS: String(config.backup.intervalSeconds),
            PAIRLOBBY_DEPLOY_BACKUP_KEEP: String(config.backup.keep),
            PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS: String(grace),
        },
        healthcheck: {
            test: ['CMD', 'node', '/app/dist/packaging/container/src/healthcheck.js'],
            interval: '10s',
            timeout: '3s',
            retries: 3,
            start_period: '30s',
        },
        labels: {
            'com.pairlobby.state-ownership': 'single-instance',
            'com.pairlobby.storage': config.storage.kind,
            // Admin backup/restore compares this with the configuration, so a stale rendered
            // document or container fails instead of selecting the wrong data.
            'com.pairlobby.config-sha256': configurationFingerprint(config),
            'com.pairlobby.runtime-version': literal(config.runtimeVersion),
        },
    };
    const document: ComposeDocument = {
        name: projectName(config.name),
        services: storageInit ? {'storage-init': storageInit, relay} : {relay},
        ...(volumes ? {volumes} : {}),
    };
    return `${JSON.stringify(document, null, 2)}\n`;
}
