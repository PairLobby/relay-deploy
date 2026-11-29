# Operating a portable relay

Run administration as the non-root owner of the installation files. The examples assume the source is built and `RELAY_INSTALL_DIR` identifies the installation directory.

## Credentials

```sh
node dist/packages/admin/src/cli.js member list --store "$RELAY_INSTALL_DIR/secrets/members.jsonl" --json
node dist/packages/admin/src/cli.js member issue alice --name Alice \
  --store "$RELAY_INSTALL_DIR/secrets/members.jsonl" \
  --token-out "$RELAY_INSTALL_DIR/credentials/alice.token"
node dist/packages/admin/src/cli.js member revoke alice --store "$RELAY_INSTALL_DIR/secrets/members.jsonl"
```

Issuance refuses an existing handoff file, including one reached through a symlink. Plaintext personal credentials must remain outside the mounted secrets directory. List output contains identities and a content revision, not individual credential verifiers.

Each change uses the SHA-256 of the current JSONL file as its expected revision. `--revision <hash>` makes this explicit for automation. The exclusive administration lock covers read/compare/replace; concurrent stale writes fail rather than overwrite another operator's work. Writes normalize and sort the runtime-compatible member entries.

An interrupted administration process can leave `members.jsonl.lock`. The tool reports `store_busy` and never steals that lock. Inspect its PID/timestamp and remove it only after confirming the owning operation is gone. After an uncertain write, inspect the current revision and retain any new credential handoff file; do not blindly issue another token.

The running relay notices member-file replacement, with the runtime's periodic check as a fallback. SIGHUP can explicitly request a refresh:

```sh
docker compose --project-directory "$RELAY_INSTALL_DIR" -f "$RELAY_INSTALL_DIR/compose.yaml" kill --signal SIGHUP relay
```

A valid empty member list revokes all personal logins. Invalid refreshes retain the last valid map and log a safe error. A new relay cannot start with no configured members. Revoking personal login does not revoke already-issued room credentials; use the room controls for that separate action.

## Backup

Periodic and final backups run inside the relay container. An online manual backup also executes there, using the running deployment's namespace:

```sh
node dist/packages/admin/src/cli.js backup --config "$RELAY_INSTALL_DIR/relay-deploy.json"
```

If the rendered file has another name, pass `--compose-file <path>`. The command verifies the container's project working directory and runtime labels before executing the snapshot worker. It refuses to fall back silently to host-side SQLite access.

**Do not open a live Docker Desktop SQLite database from the macOS/Windows host.** The host and Linux VM do not share SQLite's WAL coordination environment. The same-namespace container command avoids this. `backup --config <file> --offline` requires the relay stopped. For named volumes it uses a one-off container; for an explicit bind profile it reads the stopped host directory. Never use host-side SQLite against a live Docker Desktop database.

Snapshots use SQLite's online backup mechanism, are made self-contained without WAL sidecars, and pass integrity and supported-schema checks before publication. The manifest records the checksum, pinned runtime/schema version and a fingerprint of the captured schema. The fingerprint binds the copy to its manifest; it is not a signature or proof of origin. Structural compatibility is checked separately against the pinned runtime's required tables/columns and schema version.

Snapshot names are unique, so a killed backup cannot strand later snapshots behind a persistent backup lock. Retention applies only after publication and tolerates concurrent removal. Damaged, incomplete and unrelated files are preserved for diagnosis. Concurrent snapshots or a clock rollback can temporarily retain more than `keep`; choose a sensible retention count and monitor disk space.

Backups contain room data, including attachments. They do not contain the operator's create-token or member files. Protect and recover those secret files through a separate secure process. The default backup directory is on the host; configure a separate off-host copy of completed snapshots/manifests for host-loss recovery. Native cloud backup uploaders are not implemented here.

## Backup health

The public runtime health endpoint reports the relay process, while container readiness also reflects startup/draining. The supervisor exposes last successful backup time, last failure and current activity on its container-local status endpoint:

```sh
docker compose --project-directory "$RELAY_INSTALL_DIR" -f "$RELAY_INSTALL_DIR/compose.yaml" \
  exec -T relay node /app/dist/packaging/container/src/healthcheck.js --status
```

Readiness can remain green after a backup failure so the relay stays available; operators must monitor the separate backup status and error logs. A retention-cleanup warning can accompany an otherwise durable new snapshot.

## Restore

Stop the old relay and select an explicit completed manifest from the installation backup directory. For the default named-volume profile, set `storage.volume` to a new name (for example `data-restored`), render a new Compose file, and restore into that new empty volume:

```sh
docker compose --project-directory "$RELAY_INSTALL_DIR" -f "$RELAY_INSTALL_DIR/compose.yaml" stop
# Edit relay-deploy.json: storage.volume = "data-restored".
node dist/packages/admin/src/cli.js render --config "$RELAY_INSTALL_DIR/relay-deploy.json" \
  --out "$RELAY_INSTALL_DIR/compose.restored.yaml"
node dist/packages/admin/src/cli.js restore --config "$RELAY_INSTALL_DIR/relay-deploy.json" \
  --compose-file "$RELAY_INSTALL_DIR/compose.restored.yaml" --manifest "$BACKUP_MANIFEST"
docker compose --project-directory "$RELAY_INSTALL_DIR" -f "$RELAY_INSTALL_DIR/compose.restored.yaml" up -d
```

Restore verifies checksum, SQLite integrity, schema and the exact supported runtime before publishing `rooms.sqlite` with a no-overwrite operation. A running relay or a non-empty destination is refused. Existing data volumes and old lock files are not removed automatically. The new volume's ownership is prepared by the same initializer as first startup.

For an offline standalone directory, the lower-level command remains `restore --manifest <file> --data-directory <new-empty-directory>`. This does not automatically replace a container's data mount.

Preserve the endpoint so saved clients can reconnect. Verify retained messages and attachment bytes before removing an old directory or volume. Do not use `docker compose down --volumes` as ordinary shutdown: it deletes the deployment's named data volume. The integration suite uses that option only for its own disposable test projects.

If restore is interrupted before `rooms.sqlite` appears, retry into another empty directory. If publication completed before the process died, a `.restore-*.pending` hard link and `.restore.lock` can remain beside a complete database. Backups recognize those specific same-inode aliases without deleting them or refusing all future snapshots. Only clean these markers up after stopping related operations and confirming the pending file links to the canonical database; never delete `rooms.sqlite` as lock cleanup.

## Upgrade and shutdown

Read compatibility notes, take a completed backup, stop the old container, and deploy the newly tested image/configuration. A single-writer deployment has intentional downtime during replacement; it is not a high-availability service. Do not run two relay owners during an upgrade.

SIGTERM marks the container unready, stops/drains the runtime and makes a final consistent backup within the configured grace. A kernel lock owned by the Node process rejects a second live owner and is released on exit/crash. The lock file's continued presence does not mean the lock is held.

The first schema release deliberately rejects unknown versions and destructive forced restores. Config/schema migrations and database downgrade guarantees must be added and tested explicitly in future releases.

## Diagnosing without mutations

```sh
node dist/packages/admin/src/cli.js diagnose --config "$RELAY_INSTALL_DIR/relay-deploy.json" --json
```

This performs bounded GET-only health, discovery and capability checks. It sends no credentials, follows no redirects, prints no arbitrary server response bodies and creates no rooms. End-to-end room-writing checks belong in the disposable integration suite, not in this command.
