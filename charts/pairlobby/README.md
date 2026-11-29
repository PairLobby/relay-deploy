# pairlobby Helm chart (standalone, single writer)

Runs one PairLobby relay pod that owns one SQLite database on a persistent CSI volume.

**Validation status: offline checks passed with Helm 4.3.2.** Chart lint, template/schema
refusals, rendered-manifest checks and materializer tests are included in the passing
local test suite. The chart has not been deployed to a live cluster or any cloud provider.
CSI behavior, ingress integration and provider-specific lifecycle remain unvalidated.

## What it enforces

- **One writer:** the schema accepts only `replicas: 1`, and a template guard repeats the check
  when schema validation is skipped. The strategy is `Recreate`. There is no HPA, PDB or
  StatefulSet, and no scaling values.
- **Storage:** two PVCs (`data`, `backups`), `ReadWriteOncePod` by default, `volumeMode:
  Filesystem`, kept on uninstall (`helm.sh/resource-policy: keep`). Inside the pod, the image's
  `flock` on `/data` refuses a second relay that reaches the same volume.
- **Secrets:** the chart references an existing Secret by name and key. It never creates a
  Secret and renders no secret values.
- **Endpoint:** required. Use `https://…` for your own TLS ingress or load balancer (the chart
  creates none), or `http://127.0.0.1:<port>` / `http://localhost:<port>` for
  `kubectl port-forward`. Forwarded-address headers are not trusted.
- **Hardening:** non-root, read-only root filesystem, no privilege escalation, all
  capabilities dropped, `RuntimeDefault` seccomp, no service-account token.

## CSI and storage requirements

- `ReadWriteOncePod` needs Kubernetes 1.29 or later and a CSI driver that supports it. Clusters
  or in-tree volume plugins without it need `persistence.accessMode=ReadWriteOnce`, which
  only limits mounting to one node. The `Recreate` strategy and the in-container lock still
  keep a single writer, but RWOP is the stronger guarantee.
- The StorageClass must provision persistent local or block volumes, such as a cloud block
  disk or a local-PV CSI driver with node affinity. NFS, SMB, CephFS, other shared or network
  filesystems, and ephemeral or `emptyDir`-backed classes are not supported. SQLite locking and
  durability are not guaranteed there. The chart can't inspect a StorageClass, so you must set
  `persistence.attestPersistentBlockStorage=true` to state this.
- An empty `storageClassName` uses the cluster's default class. The chart names no provider
  classes.
- The `fsGroup` (default 1000) must be applicable to the volume, so the CSI driver must support
  fsGroup ownership changes. `fsGroupChangePolicy: OnRootMismatch` limits recursive chowns.

## Secrets

Create the Secret yourself, outside Helm values. It has two keys, defaulting to `create-token`
(one line) and `members.jsonl` (runtime member lines from `pairlobby-deploy member issue`).
Rename them with `existingSecret.createTokenKey` / `membersKey`.

A projected Secret volume is root-owned, made of symlinks, and group-readable under `fsGroup`.
That can't satisfy the relay's owner-only (0600) file check, so the pod doesn't mount it into
the relay:

1. The `materialize-secrets` init container reads the projected Secret (mode 0440, group
   `fsGroup`). It validates the create token and the members JSONL with the runtime's
   `parseMembers`, then atomically writes owner-only regular files into an in-memory
   `emptyDir`. **At startup a valid but empty member list is refused** (`members_empty`), so a
   pod never starts with nobody able to log in.
2. The relay mounts that `emptyDir` read-only at `/run/pairlobby-secrets`.
3. With `secrets.refreshSidecar=true` (the default), the `refresh-secrets` sidecar repeats step
   1 every `secrets.refreshSeconds`, and the relay rereads changed members within about a
   minute. On refresh:
   - **A valid empty member list is applied and revokes every member** (logged as
     `members-empty-all-revoked`). A deliberate revocation is never held back.
   - A missing key or malformed content is invalid. The last valid files are kept, and a fixed
     code (`secret_unreadable` or `members_invalid`) is logged, never content.
   - **A create-token change always needs `kubectl rollout restart`,** because the relay reads
     it once at startup.
4. With `refreshSidecar=false`, every Secret change needs a rollout.

## Probes and shutdown

- **Readiness and startup** run `node …/healthcheck.js` inside the container. It queries the
  supervisor's loopback-only `127.0.0.1:8081/readyz`, which fails while starting or draining.
- **Liveness** is `GET /health` on port 8080.
- `terminationGracePeriodSeconds` equals `shutdownGraceSeconds`. On SIGTERM the relay marks
  itself unready, closes and takes its final backup within that time, minus a two-second
  margin.

## Ingress

Route the endpoint to the ClusterIP Service on port 8080 and **preserve the Host header**. The
relay accepts the endpoint's host and its own addresses only.

## Minimal install

```sh
kubectl create secret generic relay-credentials \
  --from-file=create-token=./secrets/create-token \
  --from-file=members.jsonl=./secrets/members.jsonl
helm install relay charts/pairlobby \
  --set endpoint=https://relay.example.test \
  --set existingSecret.name=relay-credentials \
  --set persistence.attestPersistentBlockStorage=true \
  --set image.repository=<your-registry>/pairlobby-relay --set image.digest=sha256:<digest>
```

The image is built from `packaging/container/Dockerfile` and must be pushed to a registry the
cluster can pull from.

## Backups

Periodic and final backups go to the `backups` PVC in the admin manifest format. Copying them
off the cluster, and restoring onto an empty `data` claim, is not automated by this chart yet.
