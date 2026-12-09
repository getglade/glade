# glade-agent

Glade uses `glade-agent` to run each leaf. It's a static Go binary that every leaf image carries. It runs as PID 1, or as a daemon under another init, and it:

- runs the image's boot, ready and stop hooks
- runs Rex as the leaf's user
- carries every Rex stream over one tunnel back to the gateway
- reports activity, so idle leaves can stop
- answers the in-leaf `glade` command
- prints the welcome screen

The wire protocol between the agent and the gateway is in [docs/agent-protocol.md](../docs/agent-protocol.md).

## The glade command

`glade` is the in-leaf CLI. It's the agent binary run as `glade`, linked from `/usr/local/bin/glade`. It sends each API call over `/run/glade/cli.sock` to the agent, which passes it through the gateway to the server as the leaf's owner, so the command never needs a token. `glade help` lists the commands:

```
  whoami               show this leaf and the owner it acts for
  ls                   list your leaves
  new <name>           create a leaf and start it
  open <leaf> [label]  open a Rex session on a leaf
  start <leaf>         start (wake) a leaf
  stop <leaf>          stop a leaf
  rm <leaf>            delete a leaf and its files
  sessions <leaf>      list a leaf's Rex sessions
  welcome              show the welcome screen (also: welcome)
  help                 show this help
```

A `<leaf>` is a leaf's name or ID, and `--json` prints the API's JSON instead.

- **`whoami`** reads `GET /v1/me`, which names the calling leaf by `leafId` and `leafName`, and names its owner.
- **`new`** creates the leaf, then starts it. When the start fails it says so and keeps the leaf.
- **`open`** asks for a session through `POST /v1/leaves/{id}/sessions`, so it shows up in the owner's Rex session list. On a leaf that's asleep the session waits, and is made when the leaf wakes.

`rex` on `PATH` is a wrapper the image builder adds. It points Rex's CLI at the leaf's own Rex server, `unix:///run/glade/rex.sock`, unless `-S` or `REX_SERVER` names another one, so `rex split` or `rex run` opens panes in your sessions there. See [Rex's CLI in the leaf](../docs/agent-protocol.md#rexs-cli-in-the-leaf).

## The welcome screen

`glade welcome`, or the binary run as `welcome`, prints the welcome screen. It shows a pixel-art leaf, some tips, and facts about the machine: the OS, CPUs, memory, free disk, the user, and the languages and tools on `PATH`. The image builder installs `/etc/profile.d/90-glade-welcome.sh` to show it once, in a person's first interactive shell.

It reads everything itself, so it works on any base image. It takes a few milliseconds. Every command it runs, such as version checks and `sudo -n true`, shares a 120 ms deadline, so a slow binary on `PATH` can't hold up a login.

The screen draws the leaf when stdout is a terminal at least 79 columns wide, or 85 with condensed fonts, and `NO_COLOR` is unset. It uses 24-bit colour when `COLORTERM` is `truecolor` or `24bit`, and 256 colours otherwise. `WELCOME_COLOR=always` and `WELCOME_CELL=WxH`, the cell size in pixels, are for previews.

A session runs its image's ENTRYPOINT and CMD, and Rex starts that program as a login program, with `-` before its name. So an image whose CMD is `glade …` or `welcome` runs `-glade` or `-welcome`, and `main` strips the dash.

## The code

The Go sources are in `src/`, in package `main`. `go.mod`, the build script, `scripts/` and `dist/` stay here.

The wire messages are generated types in `src/protocol/agent.gen.go`, made from `packages/protocol/schema/agent.json`. A hand-written `decode.go` picks the type by `t`. Don't edit `agent.gen.go`. Change the zod schemas in `packages/protocol/src/agent.ts` and run `pnpm gen:protocol` at the repo root, which writes the JSON Schema and then runs `go generate ./src/protocol` here. `go.mod` pins the generator as a tool, `go tool go-jsonschema`, so `go generate` needs nothing installed beyond Go.

## Building and testing

- **`./build.sh`** builds static binaries, `dist/glade-agent-linux-{amd64,arm64}`, with `CGO_ENABLED=0`, and writes their version to `dist/VERSION`. The version is `VERSION` if it's set, and otherwise the commit, with `-dirty` when `agent/` has uncommitted changes. `glade-agent version` prints it.
- **`go test ./...`** runs the Go tests on your machine. The one that needs Linux and root, for CPU accounting of reaped children, is skipped there. `scripts/test-linux.sh` runs every Go test, in both packages, as root in a `debian:bookworm-slim` container, and fails if any test is skipped. `pnpm test:agent` runs both, so it needs Docker.

The Go tests cover what only Go can reach. That's the wire protocol's decode and encode tables against the shared samples, the env file, hook timeouts and the output cap, CPU accounting, and the `glade` command's calls and output against a stand-in API. The `glade` command against the real API, the welcome screen, the leaf's user and the local sockets are tested in a real leaf, in `tests/docker-leaf.test.ts`.

The agent is always tested against the real gateway, never a stand-in for it, and the gateway against the real agent. `pnpm test:docker` runs this binary and a real Rex in Docker containers behind the real gateway and API, in both channel modes. The root README lists the test commands.
