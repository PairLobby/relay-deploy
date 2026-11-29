# Configuration version 1

`init` writes `relay-deploy.json` and a nonsecret `.env` with the operator's `RELAY_UID` and `RELAY_GID`. The container runs as those IDs, which must own the protected bind-mounted files. Initialization as root is refused.

```json
{
    "schemaVersion": 1,
    "name": "my-team",
    "target": "compose",
    "runtimeVersion": "0.37.0",
    "endpoint": "http://127.0.0.1:8080",
    "port": 8080,
    "bindAddress": "127.0.0.1",
    "storage": {"kind": "docker-volume", "persistent": true, "volume": "data"},
    "authentication": {
        "mode": "personal-tokens",
        "createTokenFile": "secrets/create-token",
        "membersFile": "secrets/members.jsonl"
    },
    "backup": {"directory": "backups", "intervalSeconds": 60, "keep": 10},
    "shutdownGraceSeconds": 30
}
```

All fields are required; unknown fields and unsupported schema/runtime versions are rejected. Validation never echoes rejected values or raw JSON errors. Version 1 has no implicit migrations. A future schema upgrade must supply an explicit transformation and reviewable plan rather than silently reinterpreting existing configuration.

| Setting | Meaning |
| --- | --- |
| `name` | Unique Compose project name on this Docker host: lowercase letter followed by letters, digits or hyphens, at most 48 characters |
| `target` | `compose` only; the separate Helm chart has its own strict values schema |
| `runtimeVersion` | Exact supported runtime, currently `0.37.0` |
| `endpoint` | Advertised origin, without credentials, path, query or fragment. HTTP is allowed only for loopback and must match the published port. HTTPS requires your ingress |
| `port` | Published host port, 1–65535; container service port is 8080 |
| `bindAddress` | `127.0.0.1` or `0.0.0.0`. Non-loopback exposure requires HTTPS and ingress/firewall configuration |
| `storage` | Default Docker local volume, named `<deployment>-<volume>`. An explicit `local-block` bind profile is also available, with a `directory` instead of `volume` |
| `authentication` | File references only. Both files live in the same installation-relative subdirectory |
| `backup.intervalSeconds` | 10–86400 seconds between scheduled snapshot attempts |
| `backup.keep` | 1–1000 completed snapshots; default 10. Retention is conservative during concurrent operations or clock anomalies |
| `shutdownGraceSeconds` | 10–300 seconds; the supervisor leaves a two-second orchestrator margin |

Paths are relative to the installation directory. Absolute paths, parent traversal, control characters and variable interpolation are refused. Bind data, backups and the secrets directory cannot overlap. Docker volume names are separate from host directory names. A rendered Compose document must be written beside its configuration so relative mounts remain anchored correctly.

The validator cannot prove that a mount survives host loss or that a filesystem correctly implements SQLite locking. The operator must select suitable storage. A writable mount, a successful health response and a backup on the same disk are not evidence of disaster recovery.

No `env_file` is passed to the service. `.env` supplies only nonsecret Compose UID/GID interpolation. Secret values are not supported in configuration, service environment variables, command-line arguments or rendered plans.

The create token is an operator bootstrap capability required by the runtime's room-creation gate. It is not accepted as a shared login. Personal login tokens are issued to separate protected files outside the mounted secrets directory, while the relay's JSONL file holds only their verifiers and identities.

The supported interface is deliberate: anonymous creation, trusted forwarded headers, multiple replicas, network filesystems, cloud-function targets and arbitrary runtime versions are not accepted as extra settings. Add a validated profile rather than bypassing these checks.


## Live data and Docker Desktop

The default is a Docker-managed local volume with no driver options. This keeps live SQLite data in the Docker engine's filesystem instead of a shared host filesystem that may ignore advisory locks. A one-shot storage initializer runs as root with only CHOWN, DAC_OVERRIDE and FOWNER, sees only the data volume, and sets ownership on an empty volume. It refuses to change existing data owned by another UID/GID. The relay itself remains non-root with all capabilities dropped. Backups and secrets remain explicit host directory binds.

For a native Linux Docker host with validated local/block storage, the alternative is:

```json
{"kind":"local-block","persistent":true,"directory":"data"}
```

Create that protected host directory before startup. The container probes actual lock exclusion before opening SQLite and refuses a filesystem that reports success without excluding another opener. Passing this check still does not prove persistence, remote-filesystem correctness or host-loss recovery. Never add network driver options to the generated Docker volume.

Generated Compose files carry a fingerprint of the normalized configuration. After changing configuration, render a new file and use it explicitly. Online backup/restore refuses stale generated metadata instead of selecting a different dataset silently.
