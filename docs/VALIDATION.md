# Local validation results

Validated locally during the initial implementation. No commit, push, package/image publication or cloud deployment was performed.

## Passing checks

| Check | Result |
| --- | --- |
| TypeScript build/typecheck | Passed |
| Host/unit/security/Helm suite | 172 tests passed; zero failures/skips |
| Docker lifecycle suite | 11 scenarios passed (12 Node test records including the parent suite); zero failures/skips |
| Helm | 4.3.2 lint, rendering, schema refusals and rendered-manifest checks passed |
| Runtime | Published local-server 0.37.0, protocol 1; capabilities and integrity pins recorded in runtime-lock.json |

The Docker checks built a uniquely tagged image and verified:

- Named-volume initialization with bounded setup privileges and a non-root relay.
- Personal-token login; the bootstrap create token is not accepted as a shared login.
- A retained room/message, and online backup executed in the container's namespace.
- Refusal of a second writer on the same data volume and refusal of missing storage.
- Unready/draining state, a final manifest backup and exit within the shutdown grace.
- Persistence after down/up without deleting volumes and recovery after SIGKILL.
- Restore into a fresh named volume, preserving the original room/message.
- Revocation of a personal credential in the running relay.

The host suite additionally verifies attachment bytes through backup/restore, concurrent
membership CAS, killed writers, secret redaction, symlink protection, malformed and
single-member inputs, concurrent snapshots, interrupted-restore artifacts, backup health,
configuration fingerprints and Kubernetes secret refresh (including revoking everyone).

## Filesystem finding

This Docker host's shared bind filesystem reported successful flock calls without excluding
an independent opener, even while a long-lived lock holder was alive. Native container
storage did exclude the second opener. The default live-data profile therefore uses a
Docker-managed local volume. An explicit bind profile is refused at startup if actual
lock exclusion fails. Passing the probe is necessary, not proof of persistence or general
network-filesystem safety.

Online backup does not open a Docker Desktop database from the host. It executes inside
the matching running container. Immutable completed snapshots and manifests can be read
from the host backup directory.

## Limits of the evidence

- Local host testing used Node 25.9.0; the container uses the pinned Node 24 image.
- Kubernetes was validated offline, not on a live cluster. CSI ownership, RWOP behavior,
  real ingress and provider operations still need target-specific deployment tests.
- AWS/GCP/Azure provisioning modules, native cloud backup uploaders and the Cloudflare
  profile are planned, not implemented or validated here.
- No HA, multi-replica SQLite or serverless-container support is claimed.
- The CI workflow is written but has not run on GitHub while the changes remain uncommitted.

All disposable test containers and volumes were removed. Test fixtures were isolated from
the installed PairLobby relay and data. The explicitly requested coordination-room membership
is separate from these disposable test resources.
