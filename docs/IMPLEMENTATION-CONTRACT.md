# Implementation contract: portable release

This records the implemented portable interfaces. Changes to these shapes require matching CLI, container, target and test updates.

## Source boundaries

Configuration and admin behavior live in `packages/`; container lifecycle and secret projection live in `packaging/container/`; Compose and Helm are separate deployment surfaces. The common behavior and platform-specific lifecycle are tested together.

## Runtime and language

- TypeScript, compiled ESM, Node **24 or later**. Node 24 avoids depending on the availability of SQLite backup APIs in early Node 22 releases.
- Root npm package: `@pairlobby/relay-deploy`, initial version `0.1.0`, private until a release is explicitly approved.
- Runtime dependency: exact `@pairlobby/local-server@0.37.0`. Use its public `parseMembers` and `issueMemberToken` exports; do not duplicate the member parser.
- Candidate future Cloudflare runtime: published `@pairlobby/durable-runtime@0.6.2`. It is not a supported deployment target in the portable release.
- Imports between TypeScript source files use `.js` extensions. `tsconfig.json` builds the repository's TypeScript into the matching paths under `dist/`.
- Tests use `node:test` in `.mjs` files, importing compiled modules from `dist/`.

## Configuration

`packages/config/src/index.ts` exports these names:

```ts
type StorageConfig = {kind: 'docker-volume'; persistent: true; volume: string} | {kind: 'local-block'; persistent: true; directory: string};
type DeploymentConfig = {
    schemaVersion: 1;
    name: string;
    target: 'compose';
    runtimeVersion: '0.37.0';
    endpoint: string;
    port: number;
    bindAddress: '127.0.0.1' | '0.0.0.0';
    storage: StorageConfig;
    authentication: {mode: 'personal-tokens'; createTokenFile: string; membersFile: string};
    backup: {directory: string; intervalSeconds: number; keep: number};
    shutdownGraceSeconds: number;
};
type DeploymentPlan = {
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
```

These are documentation examples; implementation must declare nested object shapes as separate named types, following the user's TypeScript conventions.

Exports:

- `parseConfig(input: unknown): DeploymentConfig`: strict validation, no unknown fields; fixed/redacted errors, no raw JSON/error/value echo.
- `readConfig(path: string): Promise<DeploymentConfig>`: read a JSON config; malformed JSON produces a fixed safe error.
- `defaultConfig(name?: string): DeploymentConfig`: loopback endpoint/binding, port 8080, Docker local data volume `data`, `secrets/create-token`, `secrets/members.jsonl`, `backups`, 60-second backup interval, 10 retained backups, 30-second shutdown grace.
- `planDeployment(config: DeploymentConfig): DeploymentPlan`: pure; no secret reads, process launches or filesystem writes.
- `PublicError`: safe `code` and `message`; only these messages may reach normal CLI output.
- `RUNTIME_VERSION`: `0.37.0`.

Only relative paths inside an installation directory are accepted in config. Reject absolute paths, parent traversal, NUL, interpolation syntax, URL credentials/query/fragment/path, anonymous authentication, network/ephemeral storage, unknown targets/replicas/proxy settings, and non-loopback HTTP endpoints. HTTPS endpoints may refer to an operator-managed TLS ingress; this release does not configure that ingress or trust forwarded-address headers.

The operator explicitly attests that storage is persistent local/block storage. Do not claim a portable filesystem check proves persistence.

## Membership

`packages/admin/src/members.ts` exports:

- `listMembers(path: string): Promise<MemberListing>`.
- `initializeMembers(path: string): Promise<MemberListing>`: create a protected empty JSONL store, refusing overwrite.
- `issueMember(options: IssueMemberOptions): Promise<IssueMemberResult>`.
- `revokeMember(options: RevokeMemberOptions): Promise<MemberListing>`.

Shapes:

```ts
type MemberSummary = {handle: string; name?: string};
type MemberListing = {revision: string; members: MemberSummary[]};
type IssueMemberOptions = {storePath: string; tokenPath: string; handle: string; name?: string; expectedRevision: string};
type IssueMemberResult = {revision: string; member: MemberSummary; tokenFile: string};
type RevokeMemberOptions = {storePath: string; handle: string; expectedRevision: string};
```

The revision is SHA-256 of the complete current JSONL file. A cooperating writer obtains an exclusive sibling lock, reads and validates the current file, compares its hash with `expectedRevision`, and atomically replaces the file. Conflicts fail with `revision_conflict`; lock contention is bounded and fails with `store_busy`. No automatic stale-lock stealing.

The file contains only runtime JSONL entries. No wrapper/version header may be inserted into the runtime input. Listings return handles/names and a revision, never tokens or token hashes. New credentials are written once to a new owner-only `tokenPath`; existing token files are not overwritten. Personal-token output must be outside the mounted secrets directory; `init` provides a separate protected `credentials/` directory for handoff files. Invalid input, including JSON parse errors, is redacted. A single valid JSONL entry with or without a final newline is valid. No implicit permission broadening or fallback to team-token login.

Mount the containing secrets directory read-only, rather than an individual members file, so atomic replacement is visible to the running container. Compose must run with a UID/GID that can read the operator's protected files and write the data/backup directories.

## Backup and restore

`packages/admin/src/backup.ts` exports:

- `createBackup(options: BackupOptions): Promise<BackupResult>`.
- `restoreBackup(options: RestoreOptions): Promise<RestoreResult>`.

```ts
type BackupOptions = {dataDirectory: string; backupDirectory: string; keep?: number};
type BackupResult = {manifest: string; database: string};
type RestoreOptions = {manifestPath: string; dataDirectory: string};
type RestoreResult = {database: string; runtimeVersion: string};
```

Use `node:sqlite` online backup from a read-only connection to `dataDirectory/rooms.sqlite`. Write a checksum/runtime/schema manifest only after a complete snapshot passes `PRAGMA integrity_check`. Publish backup files atomically. A manifest names only a sibling database file, never an arbitrary path. Restore verifies checksum, integrity, expected tables/schema fingerprint and exact supported runtime version before making the new database visible. The destination must be absent or empty; this initial API deliberately has no destructive force/overwrite mode. Backups cover room data, not the operator's secret files.

Retention removes only valid completed backups owned by this tool and only after the new backup is durable. Preserve unrelated files and failed/incomplete artifacts for diagnosis. Snapshot failures never replace a previous successful backup.

## CLI

Entry point: `dist/packages/admin/src/cli.js`; bin name `pairlobby-deploy`.

```text
pairlobby-deploy init --directory <installation> [--name <name>]
pairlobby-deploy validate --config <file> [--json]
pairlobby-deploy plan --config <file> [--json]
pairlobby-deploy render --config <file> --out <new-file>
pairlobby-deploy member list --store <members.jsonl> [--json]
pairlobby-deploy member issue <handle> --store <members.jsonl> --token-out <new-file> [--name <name>] [--revision <hash>] [--json]
pairlobby-deploy member revoke <handle> --store <members.jsonl> [--revision <hash>] [--json]
pairlobby-deploy backup --config <file> [--compose-file <file>] [--offline] [--json]
pairlobby-deploy restore --config <file> --manifest <file> [--compose-file <file>] [--json]
pairlobby-deploy restore --manifest <file> --data-directory <empty-directory> [--json]
pairlobby-deploy diagnose --config <file> [--json]
```

`init` requires a non-root POSIX owner and creates protected installation directories, a new bootstrap create token and an empty members file. It writes no raw credential to stdout. No installation files may overwrite existing files. The operator issues a personal credential before starting the relay. Without `--revision`, a membership command reads a revision and uses CAS; it still fails if another writer changes it before the update.

`render` calls the Compose module and writes a new Compose document. `diagnose` performs bounded GET-only checks against the configured endpoint; it does not create rooms, send credentials or follow redirects to another origin. It reports safe structured results, not arbitrary response bodies.

## Compose and container contract

`targets/compose/src/index.ts` exports `renderCompose(config: DeploymentConfig): string`. Return JSON (valid YAML) or safely serialized YAML. Never interpolate unescaped operator values into shell commands. Image name for local builds: `pairlobby-relay:0.1.0`; exact base image and runtime lock are recorded in the repository. The operator builds the image from this source tree before using the rendered document.

The service publishes `bindAddress:port` to container port 8080. Default live data is a Docker local named volume with no driver options, mounted at `/data`. A short-lived root `storage-init` service sees only that volume and may set ownership only when it is empty; its capabilities are limited to CHOWN, DAC_OVERRIDE and FOWNER. The relay remains non-root with all capabilities dropped. An explicit local-block bind profile remains available for filesystems that pass the actual lock-exclusion probe.

Backups are immutable artifacts in an installation-relative host bind at `/backups`. The entire secrets directory is mounted read-only at `/run/pairlobby-secrets`. Compose UID/GID are supplied by the nonsecret `.env` produced by init. Root filesystems are read-only, temporary space is explicit, and no privilege escalation is permitted. Generated artifacts include `configurationFingerprint(config)`; admin deployment operations reject stale fingerprints.

Online backup executes inside the matching running relay container. Offline named-volume backup and volume restore use one-off containers; volume restore first requires the service stopped and prepares a fresh empty volume. A direct-directory restore remains available separately. Never open a live Docker Desktop database from the host.


Container startup validates secrets and writable storage, obtains an exclusive Linux advisory lock for the data directory, and runs the pinned relay with token-mode login and team-token login disabled. Secret values are never passed in environment variables or arguments; runtime file-path variables are allowed. The process lock must release on crash; a persistent PID-file lock that prevents recovery after container replacement is insufficient.

Container readiness must reflect startup/draining, not only an always-200 process endpoint. On SIGTERM, mark unready, stop new service work, drain/stop the child, make a consistent final backup/checkpoint and exit within the configured grace. Use the admin backup implementation for manifests rather than inventing a second backup format. Invalid external member-file refreshes retain the runtime's last valid identity map and produce fixed redacted diagnostics.

Normal tests require no cloud credentials. Use disposable directories, ephemeral ports other than 8790/8791, and stop every test container/process. Never use the installed PairLobby data directory or disturb the coordination room's relay.


Verified installed runtime exports (0.37.0): `import {parseMembers, issueMemberToken} from '@pairlobby/local-server'`. Signatures are `parseMembers(text: string): Map<string, RelayMember>` and `issueMemberToken(handle: string, name?: string): Promise<{token: string; line: {handle: string; name?: string; tokenSha256: string}}>`; these are documentation signatures, not new implementation declarations. `node:sqlite` supplies `backup(source: DatabaseSync, path: string): Promise<number>` for the fresh backup implementation. The runtime's members watcher refreshes every 60 seconds and supports SIGHUP; directory mounts preserve rename visibility. The main agent will run all commands/tests because the partner has file tools only.


## Recovery and validation decisions

- Node retains the advisory lock descriptor until exit. Startup probes actual exclusion before SQL access; an unsupported filesystem is refused.
- Unique backup snapshots do not use a persistent backup lock. Concurrent retention follows a consistent global order and tolerates already-removed files.
- Known same-inode interrupted-restore aliases do not strand subsequent backups. Other hard-link aliases are refused.
- Credential output canonicalizes parent paths to prevent a symlink into the mounted secret directory.
- Valid empty membership on refresh revokes all personal logins. Room credentials have a separate lifecycle.
- A missing database with backup/interrupted-restore evidence fails startup instead of beginning empty.
- Backup health is exposed on the container-local status endpoint.

Recorded behavior checks and target limitations are in VALIDATION.md.
