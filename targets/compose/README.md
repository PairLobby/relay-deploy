# Compose target

`renderCompose(config)` produces a single-service Compose document (JSON, valid YAML) for a
validated configuration. `pairlobby-deploy render` writes it.

- **Location:** write the rendered file into the installation directory. Bind sources are
  `./`-relative and Compose resolves them beside the file. `create_host_path: false` makes a
  missing directory an error instead of a new empty directory.
- **State:** one replica, one active writer, with the data directory on attested local or block
  storage. The rendered document deliberately has no scaling knobs. Running more than one copy
  against the same data is refused by the container's lock.
- **Secrets:** the directory containing both secret files is mounted read-only at
  `/run/pairlobby-secrets`, so atomic replacement of the members file is visible. Only file
  names are passed. Both files must share one subdirectory that doesn't overlap the data or
  backup directories.
- **User:** the container runs as `${RELAY_UID}:${RELAY_GID}`, the non-secret owner of the
  installation's protected files. `init` writes them to the installation's `.env`, which
  Compose reads from the project directory (the rendered file's directory). Compose refuses to
  start when they are unset.
- **Credentials:** personal-token handoff files go in `credentials/` (for example
  `credentials/alice.token`), never in `secrets/`. Only `secrets/` is mounted.
- **Storage (default `docker-volume`):** room data lives in a Docker local named volume
  (`volumes.state`, `driver: local`, named `<name>-<volume>`, no driver options) mounted at
  `/data`. Docker Desktop bind mounts were observed to ignore `flock`, which defeats the
  single-writer lock. Native container storage enforces it. A one-shot `storage-init` service
  (same image, user `0:0`, read-only root, no network, only `CHOWN`, `DAC_OVERRIDE` and
  `FOWNER`) prepares an empty volume for `RELAY_UID:RELAY_GID` and refuses to change ownership
  of existing data. The relay waits for it to complete successfully and runs non-root with all
  capabilities dropped.
- **Storage (`local-block`):** an explicit bind directory, for hosts whose filesystem
  supports locking. The relay probes locking at startup and refuses filesystems where it
  doesn't hold.
- **Persistence:** neither mode survives loss of the host or its Docker storage. The backup
  directory is a host bind directory for immutable snapshots; copy it elsewhere.
- **Config fingerprint:** the relay carries `com.pairlobby.config-sha256` (the
  configuration's fingerprint). Admin backup and restore compare it with the rendered
  document and the running container, so a stale rendered file fails instead of selecting the
  wrong data. Re-render after changing the configuration.
- **Cleanup:** `docker compose down` keeps the data volume. `down --volumes` deletes the rooms.
- **Backup and restore:** online backups run inside the container. Restore into an empty
  configured volume runs with the relay stopped, using `pairlobby-deploy restore --config`.
- **Ports:** any host port works. 8790/8791 are avoided only by this repository's tests.
- **Network:** the document publishes `bindAddress:port` to container port 8080. HTTPS endpoints
  assume an operator-managed TLS ingress that this release doesn't configure, and forwarded
  headers are not trusted.
- **Image:** `pairlobby-relay:0.1.0` with `pull_policy: never`. Build it locally first (see
  `packaging/container/README.md`).
