# Dependency boundaries

The deployment and administration code in this repository is MIT licensed under [LICENSE](LICENSE).

The packaged PairLobby runtime is a separately versioned dependency. `@pairlobby/local-server`, `@pairlobby/protocol`, `@pairlobby/room-core`, `@pairlobby/server-core` and `@pairlobby/sqlite` retain their published Elastic-2.0 licenses. Their package license files remain in the container's `node_modules`. This repository's MIT license does not relicense them.

The container also includes the pinned official Node/Debian base and its existing notices, including the system `flock` utility. Development tools and transitive dependencies retain the licenses in their distributed packages. Exact npm artifacts are recorded in `package-lock.json`; runtime and base-image pins are recorded in `runtime-lock.json`.
