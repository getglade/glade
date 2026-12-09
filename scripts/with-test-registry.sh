#!/bin/sh
# Runs a command with a throwaway OCI registry: GLADE_TEST_REGISTRY names it for the image builder's
# tests. The registry is a container of its own, removed when the command ends, however it ends.
set -eu

name="glade-test-registry-$$"

cleanup() {
	docker rm -f -v "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker run -d --name "$name" -p 127.0.0.1::5000 registry:2 >/dev/null
port=$(docker port "$name" 5000/tcp | sed -n '1s/.*://p')
if [ -z "$port" ]; then
	echo "with-test-registry: couldn't read the registry's port" >&2
	exit 1
fi

GLADE_TEST_REGISTRY="127.0.0.1:$port/glade" "$@"
