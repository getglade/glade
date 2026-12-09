# glade-agent wire protocol v1

The contract between the gateway (TypeScript, `apps/gateway`) and `glade-agent` (Go, `agent/`).

Message shapes are defined once, as zod schemas in `packages/protocol/src/agent.ts` (the gateway's
TypeScript types are inferred from them). The JSON Schema generated from them,
`packages/protocol/schema/agent.json`, is authoritative for shapes: field names, types, which are
required, enum values. This document says what the messages mean. The agent's Go types
(`agent/src/protocol/agent.gen.go`) are generated from the JSON Schema. To change a message, change
the zod schema, run `pnpm gen:protocol` at the repo root, and update this document.
`packages/protocol/schema/samples.json` holds samples of every message that both sides' tests read,
and `pnpm test` fails when a generated file is stale.

## Connections

Every connection is an ordered byte stream between the gateway and the agent. There are two ways
to open one, chosen per provider by its `channel` capability:

- **dial-home**: the agent opens a WebSocket to `${GLADE_URL}/agent/v1`, subprotocol
  `glade.agent.v1`, header `Authorization: Bearer ${GLADE_TOKEN}`. Binary messages carry the
  bytes; message boundaries mean nothing. The gateway rejects the upgrade (HTTP 401) unless the
  token is the one issued at this leaf's latest `start` and the core records the leaf as
  `starting` or `running`.
- **stdio**: the gateway runs the provider's `channel` verb (for the Docker example with
  `channel: stdio`: `docker exec -i -u root <container> /opt/glade/bin/glade-agent attach`) and uses its stdin and stdout.
  `glade-agent attach` connects to the running agent's local socket `/run/glade/agent.sock` and
  copies bytes both ways. The provider authenticated the channel, so no token is sent.

Each connection starts with **one preamble line** (UTF-8 JSON, then `\n`) from the side that opened it:

| Opened by | Kind | Preamble |
| --- | --- | --- |
| agent (dial-home) | control | `{"t":"control","leaf":"<id>","protocol":"1"}` |
| agent (dial-home) | stream | `{"t":"stream","leaf":"<id>","stream":"<stream id>"}` |
| gateway (stdio) | control | `{"t":"control","protocol":"1"}` |
| gateway (stdio) | stream | `{"t":"stream","stream":"<stream id>"}` |

A leaf has at most one control connection; a newer one replaces the older (the gateway closes the old).

## Streams

A stream is one byte pipe to Rex's Unix socket (`GLADE_REX_SOCKET`). Over it the gateway speaks
plain HTTP + WebSocket to Rex (`/api/control`, `/api/data`), exactly as it would over the socket.

- **dial-home**: the gateway sends `open` on the control connection. The agent connects to Rex's
  socket; on success it dials a new connection with the stream preamble and then copies raw bytes
  both ways; on failure it sends `open.error` on control. The gateway fails the stream if it hasn't
  arrived within 10 s.
- **stdio**: the gateway opens a channel and writes the stream preamble. The agent connects to
  Rex's socket and writes one line, `{"t":"stream.ok"}` or `{"t":"stream.error","message":"…"}`.
  After `stream.ok` the bytes are raw both ways.

Closing either end closes the other. Stream ids are opaque strings chosen by the gateway (≤ 64 chars).

## Control messages

After the preamble, the control connection carries newline-delimited JSON objects in both
directions. Every message has `t`. Unknown `t` values are ignored (forward compatibility); fields
may be added in minor versions, and a reader ignores fields it doesn't know (the schema allows
additional properties). A new value in an existing enum (`hello.state`, `hook.result.phase`) is
different: a reader without that value refuses the message, so adding one is a breaking change.

Both sides check every line against the schema. A line that doesn't match is refused: logged and
not acted on, with the connection left up. The gateway logs a refusal as a warning and an unknown
`t` at debug level.

Removing an optional field or a message type is compatible both ways under these rules, as long as
the side that still sends it needs no answer. Removing a required field or an enum value is a
breaking change: a reader that requires the field refuses messages without it, and a reader without
the value refuses messages with it.

### Agent → gateway

| `t` | Fields | Meaning |
| --- | --- | --- |
| `hello` | `protocol`, `agent` (version), `rex` (version), `leaf`, `rexSocket`, `state`: `"booting"`\|`"ready"` | First message. `ready` if Rex is already up (a reconnect). |
| `ready` | — | Boot hooks ran and Rex accepts connections. The leaf now counts as running. |
| `boot.failed` | `hook`, `exitCode`, `output` | A `boot` hook failed, or (`hook` `welcome`, `exitCode` 1) the agent couldn't read the gateway's `welcome`, so it can't boot: it was built for another version of the protocol. Rex was not started. The start fails with this output. |
| `activity` | `cpuMs`, `streamBytes`, `intervalMs` | Every `activityIntervalS`: CPU time used by the leaf's user processes and bytes copied through streams, both since the last report. |
| `open.error` | `stream`, `message` | dial-home only: couldn't open that stream. |
| `hook.result` | `phase`, `hook`, `ok`, `exitCode`, `output` (last 4 KB), `durationMs` | After every hook run, any phase. |
| `prepareStop.done` | `id`, `ok` | The `stop` hooks finished (or timed out). The gateway may now stop the compute. |
| `api` | `id`, `method`, `path`, `body`? | The in-leaf `glade` command calling the public API as the leaf's owner. `path` starts with `/v1/`. |
| `credentials` | `id`, `name` | A root process in the leaf asked for credentials `name` (see [Credentials](#credentials)). |
| `pong` | `id` | |

While no control connection is up, the agent keeps the messages it couldn't send (all but
`activity` and `pong`) and sends them right after the next `hello`. After a failed boot, `hello`
keeps saying `booting` and is followed by the same `boot.failed` on every new connection.

### Gateway → agent

| `t` | Fields | Meaning |
| --- | --- | --- |
| `welcome` | `activityIntervalS`, `hookTimeoutsS`: `{boot,ready,stop}`, `hostname`? | Reply to `hello`. The agent runs no hook until the first `welcome` arrives. `hostname` is the leaf's name as a hostname label (see [Hostname](#hostname)). |
| `open` | `stream` | dial-home only: open a stream connection with this id. |
| `prepareStop` | `id` | Run the `stop` hooks, then answer `prepareStop.done`. |
| `api.result` | `id`, `status`, `body` | Reply to `api`. |
| `credentials.result` | `id`, `ok`, `value`? (any JSON), `error`? | Reply to `credentials`. |
| `ping` | `id` | Liveness; the agent answers `pong`. The gateway pings every 30 s and drops a control connection silent for 90 s. |

## Hostname

The gateway sends the leaf's name in `welcome.hostname`, made a valid hostname label
(`hostnameLabel` in `packages/protocol/src/agent.ts`): ASCII letters are lowercased, anything else
outside `[a-z0-9-]` becomes `-`, runs of `-` collapse to one, `-` is trimmed at both ends, the
label is cut to 63 characters, and an empty result becomes `leaf`. A leaf named `My Leaf` is
`my-leaf`. The agent applies the same rules again (`sanitizeHostname`), so only a valid label
reaches the system. `samples.json` holds the cases both sides test.

On a `welcome` with a `hostname` it hasn't applied yet, the agent, before it lets the first
`welcome` through to the boot hooks and Rex:

- sets the kernel's hostname (`sethostname`), unless it already is that name;
- writes the name to `/etc/hostname`;
- maps the name to `127.0.1.1` in `/etc/hosts`, on one line of its own that ends with
  `# glade-agent`, so `sudo` and other programs that look the hostname up find it. It replaces only
  that line, in place, and never changes the image's lines.

Both files are rewritten in place, not replaced by a rename, because container runtimes
bind-mount them. Rex starts only after the first `welcome`, so every shell starts with the new
name; bash reads the hostname once, when it starts. A later `welcome` with another name (after a
rename, at the next wake) sets it again, for shells started from then on.

`sethostname` needs `CAP_SYS_ADMIN` in the leaf's UTS namespace. When the kernel refuses (Docker's
default capabilities leave it out), the agent logs one line, writes neither file, and boots as
usual: the leaf keeps the hostname its runtime gave it. The Docker example's leaves keep Docker's
name (the container ID) for that reason. Its `create` can't pass `docker run --hostname` either,
because the provider protocol's `create` request carries the leaf's ID, not its name.

## Inside the leaf

- Files: `/opt/glade/bin/glade-agent` (also linked as `/usr/local/bin/glade`), `/opt/glade/rex/rex`,
  `/usr/local/bin/rex` (see [Rex's CLI in the leaf](#rexs-cli-in-the-leaf)), the image's hooks in `/opt/glade/hooks.d/<phase>/*` (see [Leaf images](#leaf-images)), optional `/opt/glade/agent.json` (`{"user","uid","shell","startCommand"}`,
  from the image's `dev.glade.config` label; defaults: user `glade`, uid 1000, `/bin/sh`).
- Environment: the `AgentEnv` of the provider protocol (`GLADE_URL`, `GLADE_LEAF`, `GLADE_TOKEN`,
  `GLADE_REX_SOCKET`, `GLADE_CHANNEL`), passed by the provider either in the process environment or
  in the root-only file `/run/glade/env` (`KEY=value` lines; `glade-agent daemon --env-file`).
- The agent runs as root. As PID 1 it reaps children; under another init it runs as a
  daemon. It starts Rex as the leaf's user: `rex server run --listen unix://$GLADE_REX_SOCKET
  --state-dir /var/lib/glade/rex`, never with `--allow-anonymous` or an extra listener.
- Local sockets: `/run/glade/agent.sock` (root only, mode 0600): `attach` connections (they begin
  with a preamble, as above) and `credentials` requests; `/run/glade/cli.sock` (mode 0666): the
  `glade` command's API calls. Local requests are one JSON line, one JSON line reply:
  - agent.sock: `{"t":"credentials","name"}` → `{"ok","value"?,"error"?}`
  - cli.sock: `{"t":"api","method","path","body"?}` → `{"status","body"?,"error"?}`; the agent
    answers `status` 503 with `error` itself when it has no control connection or no reply comes.
- When Rex's socket is in `/run/glade`, that folder is `root:<user's group>` mode `1775`: Rex,
  running as the user, can create its socket there but can't remove or replace root's files.
- Subcommands: `glade-agent daemon`, `glade-agent attach`, `glade-agent credentials <name>` (prints
  the JSON value), `glade-agent version`, and `glade <command>` (the user CLI, when invoked as `glade`).
- Hooks: the image's, as [Leaf images](#leaf-images) says.

### Rex's CLI in the leaf

`rex` on `PATH` is `/usr/local/bin/rex`, a `/bin/sh` script the image builder adds:

```sh
: "${REX_SERVER:=unix:///run/glade/rex.sock}"
export REX_SERVER
exec /opt/glade/rex/rex "$@"
```

Rex's CLI talks to the server that `-S` names, else the one in `REX_SERVER`, else a personal server
(under `~/.local/state/rex/run` by default), which it starts when none is running. The terminals Rex opens get
`REX_BLOCK` (the pane) but no `REX_SERVER`, and the agent removes `REX_SERVER` from what it starts,
so without the wrapper a `rex` in a leaf's pane would start a second, empty server. With it, `rex`
reaches the leaf's own Rex, the one the person's sessions run on, so `rex split`, `rex run` and
`rex capture` act on those sessions. An explicit `-S` or `REX_SERVER` still wins. Rex never starts a
server at a socket it doesn't own: while the leaf's Rex is down, `rex` fails instead.

## Leaf images

A leaf's hooks are part of its image: whoever builds the image decides what runs at each phase of
the leaf's life. Glade's image builder (`pnpm image:build`, and the server's own builds) adds the
agent and Rex to a source image, and the source image's `/opt/glade/hooks.d` stays as it is.

**Folders and phases.** The agent reads `/opt/glade/hooks.d/<phase>/`, one folder per phase. A
missing folder is a phase with no hooks.

| Phase | Runs | Default timeout |
| --- | --- | --- |
| `boot` | After the first `welcome`, before Rex starts | 300 s |
| `ready` | Once Rex is up, after the agent sends `ready` | 60 s |
| `stop` | On `prepareStop`, before the compute is stopped | 60 s |

The timeouts come from the gateway in `welcome.hookTimeoutsS`; the agent uses the defaults above
for any it isn't given. The server waits 60 s for `prepareStop.done`, and 120 s for a start to be
ready, boot hooks included, before it gives up on the leaf; a hook that may run longer than that
outlives what waits for it.

**What runs.** Each executable regular file in the folder runs, in byte order of its name
(`10-mount` before `20-sync`), one at a time; hooks of one leaf never run concurrently, whatever
their phase. A symbolic link counts as the file it points to, and the hook is named, reported and
run (`argv[0]`) by the link's name, so one program installed once can be linked into several
phases and tell them apart by its name or by `GLADE_PHASE`. Names starting with `.`, folders,
and files without an execute bit are skipped.

**How it runs.** As root, from `/`, with stdin closed (`/dev/null`) and stdout and stderr
together. The environment holds only `GLADE_LEAF` (the leaf's ID), `GLADE_PHASE`,
`GLADE_HOOK_OUTPUT_MAX` (4096: the bytes of output that are kept, the last ones), a standard
`PATH` and `HOME=/root`; never `GLADE_TOKEN`. The image contract promises only `/bin/sh`, so a
hook that needs more brings it, or is a static binary.

**Results.** Every run is reported as `hook.result` with its name, exit code, the last 4 KB of its
output and how long it took; the server logs it under the leaf. A hook past its timeout has its
whole process group killed and reports exit code 124.

**Failures.** The first `boot` hook that fails (a non-zero exit or a timeout) stops the rest:
Rex isn't started, the agent sends `boot.failed` with that hook's name, exit code and output, and
the start fails with them. The agent repeats `boot.failed` on every new control connection. In
the other phases a failed hook doesn't stop the ones after it, or the leaf. A `stop` hook that
fails makes `prepareStop.done` say `ok: false`; the leaf is stopped all the same.

## Credentials

A root process in the leaf, a hook or anything else, asks for a secret with
`glade-agent credentials <name>`, which prints the JSON value and exits 0, or prints the error on
stderr and exits non-zero. The agent asks the gateway, which asks the server; an extension answers
with `glade.leaf.credentials(name, handler)`. Only root can ask (the request goes over
`/run/glade/agent.sock`), and the agent keeps nothing: each call asks again. The server answers
while the leaf is starting, running or stopping, so `stop` hooks can ask too.
