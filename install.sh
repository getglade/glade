#!/bin/sh
# Installs Glade, or upgrades it: run it again to upgrade. Needs only Docker.
#   curl -fsSL https://raw.githubusercontent.com/getglade/glade/main/install.sh | sh
#
# It writes compose.yaml and .env into $GLADE_DIR (default ~/glade), then starts Glade and its
# Postgres with docker compose. Leaves run as containers on the same Docker engine. A second run
# keeps .env, fetches the latest compose.yaml and image, and restarts.
#
# Settings, for a first install without questions:
#   GLADE_LISTEN   localhost (the default), tailscale (this machine's tailnet address), or an IP
#   GLADE_DIR      where compose.yaml and .env go
#   GLADE_IMAGE    the image to run, default ghcr.io/getglade/glade:latest
#   GLADE_SSH_PORT the SSH port for Rex, default 2222
#   GLADE_API_PORT the HTTP API's port on localhost, default 8723
#   GLADE_LEAF_NETWORK  the Docker network leaves join, default glade-leaves
set -eu

SOURCE=${GLADE_SOURCE:-https://raw.githubusercontent.com/getglade/glade/main}
DIR=${GLADE_DIR:-$HOME/glade}
READY_TIMEOUT_S=600

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'glade: %s\n' "$*" >&2
  exit 1
}

ask() {
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf '%s' "$1" > /dev/tty
    read -r answer < /dev/tty || answer=
    printf '%s' "$answer"
  fi
}

random_secret() {
  head -c 32 /dev/urandom | base64 | tr -d '/+=\n' | cut -c1-32
}

tailnet_address() {
  if command -v tailscale > /dev/null 2>&1; then
    tailscale ip -4 2> /dev/null | head -1
  fi
}

check_docker() {
  if ! command -v docker > /dev/null 2>&1; then
    fail "Docker is required, and isn't installed: https://docs.docker.com/get-docker/"
  fi
  if ! docker info > /dev/null 2>&1; then
    fail "Docker isn't running, or this user can't reach it (docker info failed). Start it, then run this again."
  fi
  if ! docker compose version > /dev/null 2>&1; then
    fail "Docker Compose v2 is required (the docker compose command): https://docs.docker.com/compose/install/"
  fi
}

choose_listen_address() {
  listen=${GLADE_LISTEN:-}
  tailnet=$(tailnet_address)
  if [ -z "$listen" ] && [ -n "$tailnet" ]; then
    say ""
    say "Rex connects to Glade over SSH. Anyone who reaches that port can make leaves, so keep it"
    say "on this machine or on a network you trust."
    answer=$(ask "Listen on your tailnet address $tailnet, so your other devices can connect? [y/N] ")
    case "$answer" in
      y | Y | yes | YES) listen=tailscale ;;
      *) listen=localhost ;;
    esac
  fi
  case "${listen:-localhost}" in
    localhost)
      bind=127.0.0.1
      public_host=localhost
      ;;
    tailscale)
      if [ -z "$tailnet" ]; then
        fail "GLADE_LISTEN=tailscale, but tailscale ip -4 gave no address: is Tailscale up?"
      fi
      bind=$tailnet
      public_host=$tailnet
      ;;
    *)
      bind=$listen
      public_host=$listen
      ;;
  esac
}

write_env() {
  choose_listen_address
  umask 077
  {
    printf '# Written by install.sh. Run it again to upgrade; this file is kept.\n'
    printf 'POSTGRES_PASSWORD=%s\n' "$(random_secret)"
    printf 'GLADE_SSH_BIND=%s\n' "$bind"
    printf 'GLADE_SSH_PORT=%s\n' "${GLADE_SSH_PORT:-2222}"
    printf 'GLADE_API_PORT=%s\n' "${GLADE_API_PORT:-8723}"
    printf 'GLADE_PUBLIC_HOST=%s\n' "$public_host"
    printf 'GLADE_LEAF_NETWORK=%s\n' "${GLADE_LEAF_NETWORK:-glade-leaves}"
    if [ -n "${GLADE_IMAGE:-}" ]; then
      printf 'GLADE_IMAGE=%s\n' "$GLADE_IMAGE"
    fi
  } > .env.new
  mv .env.new .env
}

env_value() {
  sed -n "s/^$1=//p" .env | tail -1
}

wait_until_ready() {
  waited=0
  while [ "$waited" -lt "$READY_TIMEOUT_S" ]; do
    status=$(docker inspect -f '{{.State.Status}}' "$(docker compose ps -q glade)" 2> /dev/null || true)
    if [ "$status" = "exited" ] || [ "$status" = "dead" ]; then
      docker compose logs --tail 30 glade >&2
      fail "Glade stopped while starting; its last lines are above (docker compose logs glade in $DIR)"
    fi
    if docker compose logs glade 2> /dev/null | grep -q 'Ready: in Rex'; then
      return 0
    fi
    sleep 3
    waited=$((waited + 3))
  done
  fail "Glade wasn't ready after $READY_TIMEOUT_S s: see docker compose logs glade in $DIR"
}

check_docker
mkdir -p "$DIR"
cd "$DIR"

curl -fsSL "$SOURCE/docker/compose.yaml" -o compose.yaml.new
mv compose.yaml.new compose.yaml

if [ -f .env ]; then
  say "Upgrading the Glade in $DIR (keeping its .env)"
else
  say "Installing Glade in $DIR"
  write_env
fi

network=$(env_value GLADE_LEAF_NETWORK)
network=${network:-glade-leaves}
if ! docker network inspect "$network" > /dev/null 2>&1; then
  docker network create "$network" > /dev/null
fi

docker compose pull --quiet --ignore-pull-failures
docker compose up -d --remove-orphans
say "Starting. The first start builds the leaf image, which takes a few minutes."
wait_until_ready

host=$(env_value GLADE_PUBLIC_HOST)
port=$(env_value GLADE_SSH_PORT)
say ""
say "Glade is running."
say ""
say "  In Rex, add the remote host  ssh://$host:$port  and trust its host key."
say "  Each new session there runs on a leaf of its own."
say ""
say "  Logs:       cd $DIR && docker compose logs -f glade"
say "  Upgrade:    run this installer again"
say "  Stop:       cd $DIR && docker compose down"
say "  Uninstall:  cd $DIR && docker compose down --volumes"
say "              docker rm -f \$(docker ps -aq --filter network=$network) && docker network rm $network"
