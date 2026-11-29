# syntax=docker/dockerfile:1
# Portable single-writer PairLobby relay image. Build from the repository root:
#   docker build -f packaging/container/Dockerfile -t pairlobby-relay:0.1.0 .
#
# Base image pinned by its verified manifest-list digest (node:24-bookworm-slim).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages ./packages
COPY targets ./targets
COPY packaging ./packaging
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY packaging/container/entrypoint.sh ./packaging/container/entrypoint.sh
# flock(1) comes from util-linux, which the Debian base image ships; fail the build if it is absent.
RUN command -v flock >/dev/null \
    && mkdir -p /data /backups /run/pairlobby-secrets \
    && chown node:node /data /backups
# The Compose document overrides the user with the operator's explicit UID:GID.
USER node
EXPOSE 8080
# No VOLUME instruction: an anonymous volume would silently replace a missing persistent mount.
# entrypoint.js refuses to start when /data or /backups is not a separate mount.
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
    CMD ["node", "/app/dist/packaging/container/src/healthcheck.js"]
ENTRYPOINT ["/bin/sh", "/app/packaging/container/entrypoint.sh"]
