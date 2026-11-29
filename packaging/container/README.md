# Portable relay container

A single-writer image around the pinned `@pairlobby/local-server@0.37.0` runtime (Elastic-2.0
licensed; this repository's own code is MIT). Build from the repository root:

```sh
docker build -f packaging/container/Dockerfile -t pairlobby-relay:0.1.0 .
```

The base image is pinned by manifest-list digest:
`node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530`.

## Startup

1. The Node entry point opens its own data-lock descriptor and uses `flock` on a duplicate
   to acquire ownership. A second independent opener must be excluded before SQLite starts.
   Unsupported shared host filesystems are refused. The descriptor stays referenced until
   process exit; the kernel releases it on exit/crash, and another live owner exits 75.
2. The supervisor refuses `/data`, `/backups` or `/run/pairlobby-secrets` when they are not
   separate mounts, so a missing volume is never silently replaced by the container filesystem.
   This detects a missing mount; it cannot prove the storage is persistent. Persistence is the
   operator's attestation in the configuration.
3. It checks that data and backup directories are writable, that both secret files are
   owner-only regular files, and that the members file is valid and non-empty.
4. It starts the relay in-process with token-mode login, personal tokens only (team-token
   login off), no forwarded-header trust and no runtime-managed backups. Secrets reach the
   runtime only as file paths.

## Readiness and shutdown

`GET http://127.0.0.1:8081/readyz` (container-internal) returns 200 only while ready, and 503
while starting or draining; the image healthcheck uses it. `/livez` reports process liveness.
The relay's own `/health` is always 200 and is not used for readiness.

On SIGTERM/SIGINT the supervisor marks itself draining, closes the relay, waits for any running
backup, takes a final manifest backup through the admin backup implementation, and exits 0. It
exits 1 if the final backup fails or the work exceeds the shutdown grace minus a two-second
margin. SIGHUP rereads the members file. An invalid refresh keeps the last valid identity map.

## Settings (environment, non-secret)

| Variable | Meaning |
| --- | --- |
| `PAIRLOBBY_PUBLIC_URL` | Endpoint origin advertised in invitations |
| `PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME` | File name of the create token inside the secrets mount |
| `PAIRLOBBY_DEPLOY_MEMBERS_NAME` | File name of the members JSONL inside the secrets mount |
| `PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS` | Periodic backup interval (10–86400) |
| `PAIRLOBBY_DEPLOY_BACKUP_KEEP` | Backups retained (1–10000) |
| `PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS` | Shutdown budget (3–3600) |

`PAIRLOBBY_CREATE_TOKEN`, `PAIRLOBBY_TRUSTED_PROXY_HEADER`, `PAIRLOBBY_PROXY_IS_ACCESS_GATE` and
`PAIRLOBBY_BACKUP` are refused.

## Known limits

- Docker's port publishing makes every caller appear to come from the bridge gateway, so the
  runtime's per-caller rate limits are effectively shared across callers.
- Periodic backups run on every interval, even when nothing has changed; retention bounds the
  disk they use.
