#!/bin/sh
# The glade image's entrypoint (under tini): gives user glade the Docker socket's group, makes a
# fresh internal token for this run (the server and the gateway are both in this container, so
# nothing else needs it), then runs both as user glade (run.ts).
set -eu

socket=/var/run/docker.sock
if [ ! -S "$socket" ]; then
  echo "No Docker socket at $socket: mount the host's, as compose.yaml does" >&2
  exit 1
fi
gid=$(stat -c %g "$socket")
group=$(getent group "$gid" | cut -d: -f1 || true)
if [ -z "$group" ]; then
  group=docker-host
  addgroup -g "$gid" "$group"
fi
addgroup glade "$group" 2>/dev/null || true

mkdir -p /data/server /data/gateway
chown -R glade:glade /data

GLADE_INTERNAL_TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
export GLADE_INTERNAL_TOKEN

cd /app
HOME=/home/glade exec su-exec glade node docker/run.ts
