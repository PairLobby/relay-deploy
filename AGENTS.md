# Project guidance

- This is deployment/admin tooling around a pinned published PairLobby runtime. Do not copy private deployment code or implement another room protocol here.
- Keep secrets as protected files/references. Errors must be fixed, redacted messages; never log raw parser errors, subprocess output or credentials.
- The default live SQLite storage is a Docker local volume. Do not weaken second-writer tests to accommodate a host filesystem that ignores locks.
- Live SQLite backup runs in the writer's OS/filesystem namespace. Do not read an active Docker Desktop WAL database from the host.
- Membership mutations use content-revision CAS and an exclusive administration lock. A crash lock is reported for explicit recovery, never stolen on a timer.
- Backups must remain recoverable after interrupted operations. Do not reintroduce a persistent backup lock or silently initialize an empty database when history exists.
- `parseConfig`, the Compose renderer, the container entrypoint and the Helm schema must agree on supported values and limits.
- Use named object-shaped TypeScript parameter/return types, four-space indentation, semicolons and single quotes. Keep destructuring compact without interior brace padding. Do not run broad formatting changes.
- Tests use disposable data and ephemeral ports, avoiding installed relay ports 8790/8791. Never use an existing PairLobby installation or its data. Remove only test-owned containers, images, volumes and processes; never use global Docker prune.
- Run `npm run typecheck`, `HELM=<executable> npm test`, and `npm run test:integration` for affected behavior. A skipped prerequisite is not a passed target validation.
- Helm rendering/linting is distinct from a real Kubernetes deployment. Do not claim AWS/GCP/Azure/Cloudflare support from local container tests.
- Update docs and runtime compatibility evidence together with behavior changes. Keep task-specific notes and papercut logs local and out of published artifacts.
