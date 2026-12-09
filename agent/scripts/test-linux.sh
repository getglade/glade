#!/bin/sh
# Runs every Go test as root on Linux, in a container: the ones that need both (CPU accounting of
# reaped children) are skipped anywhere else. Fails if any test is skipped here.
set -eu
cd "$(dirname "$0")/.."
IMAGE=${IMAGE:-debian:bookworm-slim}
ARCH=$(docker version --format '{{.Server.Arch}}')
OUT=dist/test-linux
mkdir -p "$OUT"
CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go test -c -o "$OUT/agent.test" ./src
CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go test -c -o "$OUT/protocol.test" ./src/protocol

# The protocol tests read the schema and its samples by a path relative to their package.
SCHEMA="$PWD/../packages/protocol/schema"
LOG="$OUT/output"
docker run --rm \
	-e GLADE_TEST_SETHOSTNAME=fails \
	-v "$PWD/$OUT:/tests:ro" \
	-v "$SCHEMA:/glade/packages/protocol/schema:ro" \
	-w /glade/agent/src \
	"$IMAGE" sh -c '
		set -e
		/tests/agent.test -test.v "$@"
		mkdir -p protocol
		cd protocol
		/tests/protocol.test -test.v "$@"
	' sh "$@" >"$LOG" 2>&1 || {
	cat "$LOG"
	exit 1
}

docker run --rm \
	--cap-add SYS_ADMIN \
	-e GLADE_TEST_SETHOSTNAME=works \
	-v "$PWD/$OUT:/tests:ro" \
	-v "$SCHEMA:/glade/packages/protocol/schema:ro" \
	-w /glade/agent/src \
	"$IMAGE" /tests/agent.test -test.v -test.run '^TestSethostnameInAContainer$' >>"$LOG" 2>&1 || {
	cat "$LOG"
	exit 1
}

if grep -q -e '--- SKIP' "$LOG"; then
	cat "$LOG"
	echo "test-linux.sh: a test was skipped in the Linux container" >&2
	exit 1
fi
grep -c -e '--- PASS' "$LOG" | sed 's/$/ Go tests passed as root on Linux/'
