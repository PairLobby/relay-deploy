#!/bin/sh
# The Node entry point acquires and retains its own kernel lock descriptor before
# starting the relay. No operator value is interpolated into a shell command.
set -eu

exec node /app/dist/packaging/container/src/entrypoint.js
