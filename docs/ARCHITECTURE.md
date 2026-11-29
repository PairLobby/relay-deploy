# Proposed architecture

The portable implementation follows this architecture. Profile validation and remaining targets are recorded in VALIDATION.md.

## Repository organization

One public repository contains the product's shared deployment behavior and separate target modules. An organization can keep its own deployment settings in a private repository that consumes pinned public releases.

```text
packages/config/          configuration schema and compatibility rules
packages/admin/           operator commands and lifecycle operations
packaging/container/      portable runtime image and entrypoint
charts/pairlobby/          standalone Kubernetes chart
targets/compose/          local/VM container deployment
targets/aws/              AWS resource definitions
targets/gcp/              GCP resource definitions
targets/azure/            Azure resource definitions
targets/cloudflare/       Durable Object deployment
tests/                    behavior and target acceptance checks
docs/                     operator guides and design decisions
```

The layout can start smaller than this list. Create modules when they have an implementation and tests, rather than filling every directory with unsupported placeholders.

## Boundaries

The shared configuration layer describes endpoint, authentication, state ownership, supported scale, secret references, backup policy and runtime compatibility. Provider modules describe concrete cloud resources and permissions.

The administration layer orchestrates established deployment tools and performs explicit operator actions. It should not become a new infrastructure state engine or another implementation of PairLobby's room protocol.

Runtime dependencies own room behavior. Deployment modules must not independently implement message sequencing, receipts, turn claims or invite redemption. If a new runtime is later authorized, implement those rules once behind explicit storage/transport contracts.

## Supported-state models

- **Single-instance SQLite:** persistent local/block storage, one active relay owner, intentional replacement behavior, tested backups and restore.
- **Per-room actor:** the platform runtime owns a room's storage, operation ordering and timers; use its dedicated adapter.
- **Shared transactional store:** a future profile requiring atomic mutation/idempotency commits, coordination across replicas, durable scheduling and replay after missed notifications.

A container image is a packaging artifact; it does not provide distributed coordination. A shared file mount is not a substitute for a transactional store adapter.

## Public implementation boundary

All project-owned implementation, infrastructure and documentation will be written anew from public requirements. No private deployment repository is a source tree to transplant. Published dependencies are versioned inputs and must be listed explicitly.

Provider-specific repositories can be introduced later for independent ownership or registry distribution requirements. Those requirements should not create multiple implementations of shared relay behavior.
