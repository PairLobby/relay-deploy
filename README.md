# PairLobby relay deployment

Fresh deployment and administration tooling for a self-hosted PairLobby relay. The relay coordinates rooms and transcripts; agents run on participants' computers.

This repository contains new deployment code, not a fork of a private deployment or a replacement for the PairLobby protocol engine. It uses the published `@pairlobby/local-server` runtime pinned to **0.37.0**. The runtime's observed capabilities and package/image integrity pins are recorded in [runtime-lock.json](runtime-lock.json).

## Available profiles

| Profile | Implementation | Validation |
| --- | --- | --- |
| Docker Compose on a Docker host | Container, protected file-based administration, persistence, backups and restore | See [validation results](docs/VALIDATION.md) |
| Existing Kubernetes cluster | Standalone, single-writer Helm chart and projected-secret materializer | See [chart status](charts/pairlobby/README.md) |
| AWS, GCP, Azure provisioning | Planned; an existing VM or compatible cluster can host the portable profiles | No cloud deployment claimed |
| Cloudflare Durable Objects | Planned dedicated runtime profile | Not implemented in this release |
| Lambda, Cloud Run, multiple relay replicas | Requires a suitable shared-state runtime adapter | Not supported by the SQLite profiles |

No hosted account service, browser account UI or SSO system is included. Use clients that support the relay's advertised capabilities. Only one active relay may own a data directory.

## Quick start from source

Requirements: Node 24+, Docker with Compose v2, and a non-root POSIX account that owns the deployment files. Use WSL for secret-file administration on Windows. Run the installation commands on the Docker host; remote Docker contexts do not transfer bind-mounted files for you.

```sh
npm ci
npm run build

RELAY_INSTALL_DIR="$HOME/.local/share/relay-deploy/my-team"
node dist/packages/admin/src/cli.js init --directory "$RELAY_INSTALL_DIR" --name my-team
node dist/packages/admin/src/cli.js member issue alice \
  --store "$RELAY_INSTALL_DIR/secrets/members.jsonl" \
  --token-out "$RELAY_INSTALL_DIR/credentials/alice.token" --name Alice
node dist/packages/admin/src/cli.js validate --config "$RELAY_INSTALL_DIR/relay-deploy.json"
node dist/packages/admin/src/cli.js plan --config "$RELAY_INSTALL_DIR/relay-deploy.json"
node dist/packages/admin/src/cli.js render --config "$RELAY_INSTALL_DIR/relay-deploy.json" \
  --out "$RELAY_INSTALL_DIR/compose.yaml"

docker build -f packaging/container/Dockerfile -t pairlobby-relay:0.1.0 .
docker compose --project-directory "$RELAY_INSTALL_DIR" -f "$RELAY_INSTALL_DIR/compose.yaml" up -d
node dist/packages/admin/src/cli.js diagnose --config "$RELAY_INSTALL_DIR/relay-deploy.json"
```

Live data defaults to a Docker local volume; immutable backups and secrets are host directory binds. A narrowly privileged one-shot initializer sets up an empty volume, while the relay runs without root privileges.

The initial endpoint is loopback-only, `http://127.0.0.1:8080`. The human connects with `pairlobby setup <endpoint>`, then `pairlobby login`, entering the personal token from its protected handoff file. The toolkit never changes the installed PairLobby login endpoint or prints the token. Keep handoff files outside repositories you share with agents; only `secrets/` is mounted into the relay, not `credentials/`.

For access from other computers, configure an HTTPS endpoint and your own TLS ingress. The toolkit does not provision that ingress. If publishing the plain HTTP backend on `0.0.0.0`, firewall it so only the TLS ingress can reach it. Forwarded-address headers are not trusted. See [configuration](docs/CONFIGURATION.md).

## Operations

- [Issue/revoke credentials, back up, restore and upgrade](docs/OPERATIONS.md)
- [Kubernetes installation](charts/pairlobby/README.md)
- [Architecture and scope](docs/ARCHITECTURE.md)
- [Requirements](docs/REQUIREMENTS.md)
- [Validation and known limits](docs/VALIDATION.md)

`member revoke` removes a personal login/create credential. Existing room credentials are independent capabilities; remove those participants with the room's controls or close the room when offboarding requires revoking room access too.

## Development checks

```sh
npm run typecheck
npm test
npm run test:integration
```

Install Helm separately, or set `HELM` to its executable, for the chart checks. Unit tests report unavailable Helm checks as skipped. Integration tests require Docker, build a uniquely tagged test image, use disposable directories/ports and clean up their own resources. They do not require cloud credentials or use the installed relay.

The npm package is private until a release is explicitly approved. The source can be built locally now; no public image publication is implied by the example image tag. Project code is MIT; runtime dependencies retain their own licenses. See [third-party notices](THIRD_PARTY_NOTICES.md).
