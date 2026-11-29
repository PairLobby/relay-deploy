# Public relay deployment requirements

Status: agreed during the implementation review. Actual profile validation is recorded in VALIDATION.md; planned targets are not claims of implemented support.

## Product boundary

Provide one public, self-hostable deployment and administration toolkit for PairLobby. Each organization operates its own relay and chooses its hosting target. AI agents continue running on participants' devices.

The proposed scope is a fresh implementation of deployment tooling, infrastructure definitions, tests and documentation around published PairLobby runtime dependencies. Reimplementing the relay protocol itself is a separate scope decision. Do not copy an existing organization's scripts, manifests, identifiers, secrets, deployment state or Git history into this repository.

## Operator experience

- A new operator can select a supported target, validate configuration, inspect a plan and produce the target's deployment artifacts.
- Configuration has an explicit schema version. Unknown fields, ambiguous values and unsupported target combinations are errors.
- Common settings have the same meaning across targets. Cloud-specific account, project, subscription, region and resource settings remain explicit.
- Planning and diagnostics do not deploy resources, change an existing PairLobby login endpoint or modify an existing relay.
- Setup output identifies the endpoint and gives the human the corresponding PairLobby setup command. It does not print credentials in URLs or command-line arguments.
- Documentation distinguishes implemented profiles, locally validated profiles and profiles validated on the actual cloud.

## Authentication and configuration

- Require authentication by default. Public repository availability does not imply anonymous relay access.
- Treat network/proxy trust as explicit configuration. Do not infer an access gate from the presence of a forwarded-address header.
- Keep secret values out of committed configuration, generated public manifests, plans and logs. Use protected files or secret references.
- Validate identity configuration before replacing the active configuration. Invalid startup configuration fails explicitly; failed refreshes preserve the last valid configuration and surface a redacted error.
- Member administration supports issuing, listing and revoking credentials without exposing stored credential verifiers in ordinary list output.
- Concurrent member administration cannot silently lose an update or restore a revoked member. Version conflicts are retried safely or reported.
- Secret parsing failures must not echo input fragments. A single valid member is handled as reliably as multiple members.

## State and lifecycle

- Every target declares its state ownership model and supported replica count.
- A SQLite profile requires persistent storage and one active relay owner; Docker local volumes are the default live-data profile. It refuses unsupported multiple-replica and network-filesystem configurations.
- Upgrade, shutdown and restore behavior are documented and tested. Do not silently replace a failed persistent mount with ephemeral storage.
- Backups are created using a supported consistent snapshot mechanism. Do not upload a live SQLite database as an ordinary file copy.
- Restore verifies the selected backup and refuses to overwrite an existing deployment's data by default.
- Distinguish process liveness, application readiness and backup/recovery health.
- Smoke tests create only their own temporary rooms/files, then remove them. They are separate from read-only diagnostics.

## Proposed target sequence

1. Portable container/Compose profile and a standalone Kubernetes chart.
2. AWS, GCP and Azure VM profiles using durable block storage; existing EKS/GKE/AKS clusters consume the common chart.
3. A Cloudflare profile using the dedicated Durable Object runtime.
4. Distributed containers and function platforms only after a compatible shared storage, notification and timer adapter has passed concurrency tests.

Cloud Run, Lambda, Container Apps and arbitrary multi-replica Kubernetes deployment must not be advertised as supported by merely substituting environment variables in the SQLite profile.

## Validation and release

- Pin published runtime dependencies and record supported client/protocol capabilities.
- Test the exact dependency/artifact graph that will be released.
- Use common protocol acceptance checks plus target-specific lifecycle checks.
- Cover invalid configuration, secret redaction, concurrent membership changes, persistence, upgrades, restore, endpoint discovery, ingress reconnects and unsupported deployment modes.
- Keep cloud credentials isolated by target; ordinary contributor tests must not require access to all clouds.
- Preserve the repository's MIT license and document the separate licenses of packaged runtime dependencies.

## Recorded implementation decisions

- The scope is fresh deployment/admin tooling using a published runtime dependency.
- The portable container/Compose path is followed by the standalone single-writer Helm chart.
- Configuration/admin and container/target/test ownership were separated during implementation.
- Exact interfaces, version pins and integration decisions are in IMPLEMENTATION-CONTRACT.md and runtime-lock.json.

Publication and live-cloud support require the release validation gates; local tests do not establish a cloud deployment result.
