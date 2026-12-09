#!/bin/sh
# Sets up a local Glade: pnpm dev:setup, then pnpm dev.
# Safe to run again: it keeps an existing .env and glade.config.ts, and rebuilds the rest.
set -eu

cd "$(dirname "$0")/.."

step() {
	printf '\n==> %s\n' "$1"
}

fail() {
	printf 'setup: %s\n' "$1" >&2
	exit 1
}

need() {
	if ! command -v "$1" >/dev/null 2>&1; then
		fail "$1 is not on PATH. $2"
	fi
}

step "Checking what's installed"

need node "Install Node $(cat .node-version) (https://nodejs.org)."
need pnpm "Install pnpm (https://pnpm.io)."
need go "Install Go (https://go.dev); it builds glade-agent."
need docker "Install Docker; it runs the database, the image builder and the leaves."

wanted_node=$(cat .node-version)
node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt "$wanted_node" ]; then
	fail "Node $wanted_node or later is needed; this is $(node -v)."
fi

if ! docker info >/dev/null 2>&1; then
	fail "Docker is installed but not running. Start it and run this again."
fi

if ! command -v rex >/dev/null 2>&1; then
	echo "rex is not on PATH. The server runs without it, but you need Rex to connect"
	echo "(https://www.superlogical.com/rex)."
fi

step "Installing dependencies"
pnpm install

step "Starting Postgres in Docker"
pnpm db:up

step "Building glade-agent"
sh agent/build.sh

step "Secrets in .env"
touch .env
for name in GLADE_INTERNAL_TOKEN; do
	if grep -q "^$name=" .env; then
		echo "$name is already set"
	else
		secret=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
		echo "$name=$secret" >>.env
		echo "$name added"
	fi
done

step "Config file"
if [ -f glade.config.ts ]; then
	echo "glade.config.ts is already there; left as it is"
else
	cp glade.config.example.ts glade.config.ts
	echo "glade.config.ts copied from glade.config.example.ts"
fi

step "Building the welcome example's image"
pnpm --filter @glade/example-welcome image:build

cat <<'EOF'

Glade is set up. Start it with:

  pnpm dev

It's ready when the server and the gateway both log "Ready". Then add ssh://localhost:2222 as a
remote host in Rex.app, or from the CLI:

  ssh-keyscan -p 2222 localhost >> ~/.ssh/known_hosts
  rex -S ssh://localhost:2222 ls
EOF
