# Provider protocol v1

How a provider gives Glade its leaves. The contract is `ProviderV1` in
`packages/providers/src/protocol.ts`: the verbs `info`, `create`, `start`, `stop`, `destroy`,
`status`, and `channel` for providers whose agents don't dial home. The core ships no providers.

A provider is one of two kinds:

- **A module**: a trusted TypeScript or JavaScript module that default-exports
  `defineProvider(setup)`. It runs inside the server and the gateway, the way an extension runs in
  the server. This is the usual kind.
- **An executable**: a program in any language that answers one verb per run, with JSON on stdin
  and stdout. The core drives it through `ExecutableProvider`, an adapter that turns it into a
  `ProviderV1`. See [Executables](#executables).

Working example: [`examples/provider-docker`](../examples/provider-docker), a module that runs each
leaf as a Docker container, with either channel.

## Configuration

In `glade.config.ts`, under `providers`, the same list in both `server()` and `gateway()`. Each
entry has a `name` and exactly one of `provider` and `executable`:

```ts
providers: [
  {
    name: "docker",
    provider: "/opt/glade/examples/provider-docker/index.ts", // absolute path: a module
    config: { channel: "stdio" },
  },
  {
    name: "cloud",
    executable: "/usr/local/bin/glade-provider-cloud",        // absolute path: an executable
    config: { workerUrl: "https://leaves.example.com" },
    secrets: { CLOUD_TOKEN: process.env.CLOUD_TOKEN },
  },
],
```

- `name`: `[a-z][a-z0-9-]{0,31}`, unique. The first entry is the default for new leaves.
- `provider`: the absolute path of a module.
- `executable`: the absolute path of an executable.
- `config`: the provider's own settings. A module gets it in `setup` and with every verb; an
  executable gets it with every request.
- `secrets`: only for an executable, as its environment (see [One run](#one-run)). A module runs
  in the process that loads it, so a module entry with `secrets` is refused: put the values it needs
  in `config`, and fetch them inside `server()` and `gateway()`.

Providers are trusted. A module can read anything the server or the gateway can; an executable runs
with their privileges. List only providers you trust.

## Modules

```ts
import { defineProvider, ProviderFailure, type ProviderV1 } from "@glade/providers";

export default defineProvider(({ name, config }) => {
  const client = new CloudClient(parseConfig(config)); // made once, kept between verbs

  const provider: ProviderV1 = {
    info: async () => ({ protocol: "1.0", name: "cloud", version: "1.0.0", capabilities, configSchema }),
    create: async ({ leafId, image, size, env }) => { … },
    start: async ({ handle, env }) => { … },
    stop: async ({ handle }) => { … },
    destroy: async ({ handle }) => { … },
    status: async ({ handle }) => { … },
  };
  return provider;
});
```

`defineProvider(setup)` takes `setup({ name, config })`, which returns a `ProviderV1` or a promise
of one. `name` is the entry's name and `config` its `config` (`{}` if none).

When the server or the gateway starts, it imports each module by its path, checks that the default
export came from `defineProvider`, and calls `setup` once. It keeps the provider that `setup`
returns until the process exits, so clients, connections and caches made in `setup` serve every
verb. Each process makes its own instance from the same entry.

The core refuses to start, naming the entry, if the module doesn't import, its default export isn't
from `defineProvider`, `setup` throws, the provider it returns is missing a verb, `info` names a
protocol major other than 1, or `info` declares the `stdio` channel and there is no `channel` verb.
Check `config` in `setup` and throw there, so a mistake shows at start and not at the first leaf.

To fail a verb, throw a `ProviderFailure({ code, message, retryable })`. `retryable` says whether
the same request may succeed later (Docker restarting: yes; no such image: no). Codes the core relies
on are under [Errors](#errors).

The core wraps every provider, a module or an executable, the same way:

- **Verbs per process.** The server calls only `info` and the lifecycle verbs (`create`, `start`,
  `stop`, `destroy`, `status`). The gateway calls only `info` and `channel`, which carries session
  bytes. A call to a verb the process doesn't own fails.
- **Timeouts.** A verb that doesn't answer in time fails with `timeout` (retryable). The core doesn't
  cancel the work, so keep verbs short and idempotent. A `channel` that opens after its timeout is
  closed.

| Verb | Timeout |
| --- | --- |
| `info`, `status` | 10 s |
| `create`, `start`, `stop`, `destroy` | 120 s |
| `channel` | 30 s to open; none after that |

## Verbs

Field types are those of `protocol.ts`. Every verb but `info` gets `config`, the entry's settings.

| Verb | Request fields | Reply |
| --- | --- | --- |
| `info` | none | `protocol` (`"1.x"`), `name`, `version`, `capabilities`, `configSchema` |
| `create` | `leafId`, `image`, `size`, `env`, `config` | `handle`, `size` (what you chose, rounded up) |
| `start` | `handle`, `env`, `config` | nothing |
| `stop` | `handle`, `config` | nothing |
| `destroy` | `handle`, `config` | nothing |
| `status` | `handle`, `config` | `status` (`running`, `starting`, `stopped`, `missing`, `error`), optional `message` |
| `channel` | `handle`, `config` | a `Channel`: see [The channel verb](#the-channel-verb) |

Rules (the contract suite checks each one):

- **`info`**: the core refuses a provider whose `protocol` major isn't 1. `capabilities` lists
  `images` (`oci`), `arch` (`amd64`, `arm64`), `channel` (`dial-home` or `stdio`) and `sizes`
  (each `cpu`, `memoryMb`, `diskGb`, all positive). Capabilities may depend on the config
  (`channel`, for the Docker example). The core ignores capabilities it doesn't know.
- **`create`** is idempotent per `leafId`: a second create for the same leaf returns the same handle
  and makes nothing new. It does not start the compute: `status` right after it is `stopped`.
- **`handle`** is a JSON object you own, at most 4096 bytes as UTF-8 JSON. The core stores it with
  the leaf and sends it back on every verb. It comes back from storage, so check it before using any
  part of it in a command line.
- **`start`** succeeds if already running, and returns once the compute is booting, not when the
  agent is up (the agent's hello says that). `env` carries a fresh `GLADE_TOKEN` every time.
- **`stop`** succeeds if already stopped (or gone). Whether the disk outlives it is up to you: the
  core doesn't ask.
- **`destroy`** succeeds if already gone.
- **`status`** is read-only: it never starts, stops or repairs anything. `missing` when you have no
  record of the leaf, including after `destroy`.
- Only the core starts and stops leaves: no idle timers, no restart policies, no saving files on the
  way down.

### The agent's environment

`env` is the `AgentEnv`: `GLADE_URL`, `GLADE_LEAF`, `GLADE_TOKEN`, `GLADE_REX_SOCKET`,
`GLADE_CHANNEL`. Make it visible to the agent and to nothing else in the leaf. The agent reads it
from its process environment or from the root-only file `/run/glade/env` (`KEY=value` lines;
`glade-agent daemon --env-file /run/glade/env`); see [agent-protocol.md](agent-protocol.md). The
token changes at every `start`, so a platform whose environment is fixed at create must write the file.

## The channel verb

Only for providers with `capabilities.channel: "stdio"`. The gateway calls it once per connection
to the agent, and it returns a `Channel`: `readable` (bytes from the agent), `writable` (bytes to
it) and `close()`.

1. Check the leaf. If its compute isn't running, fail with `not_running`; never start it.
2. Connect a byte pipe to the agent, typically by running `glade-agent attach` in the leaf with its
   stdin and stdout as the pipe, and return it. Copy bytes unchanged.
3. When the agent's side closes, end `readable`. When the gateway is done it calls `close()`: make
   sure end of file reaches the agent's side (as closing the stdin of `docker exec -i` does), so
   `attach` in the leaf ends too.

The Docker example's `channel` returns the stdin and stdout of a `docker exec -i … glade-agent attach`
child.

## Executables

For a provider written in another language. The entry names it with `executable`, and the core's
`ExecutableProvider` (`packages/providers/src/executable.ts`) runs it once per verb, with one JSON
request on stdin and one JSON reply on stdout. Each run is a new process, so nothing is kept between
verbs: an SDK client, its credentials and its connections are made again every time, `status`
included. Replies are checked against the shapes below at runtime. A module has none of these
costs; prefer one where you can.

### One run

For every verb the core starts the executable, with no arguments, as the leader of a new process
group (a new session):

1. **Environment.** Exactly `PATH` and `HOME` from the process that runs it (the server or the
   gateway), plus the entry's `secrets`, each a variable name and its value. Nothing else: not the
   database URL, not `LOG_LEVEL`. This limits accidents; it is not a sandbox. The working
   directory is that process's; don't rely on it.
2. **Request.** The core writes one line to stdin: a JSON object, then `\n`. Then it closes stdin,
   except for `channel` (below). Read the first line, or to end of file; both work for every verb but
   `channel`.

   ```json
   {"protocol":"1.0","verb":"status","handle":{"id":"…"},"config":{…}}
   ```

   `protocol` is the core's version. Refuse a major you don't speak with `protocol_mismatch`.
3. **Reply.** Write one JSON object to stdout (a trailing newline is fine) and exit 0. Stdout is
   for the reply only; at most 1 MiB.
4. **Logs.** Anything on stderr is logged by the core, one record per line, tagged with the
   provider's name and the verb. Don't log secrets or the agent's token.
5. **Errors.** Write `{"error":{"code":"…","message":"…","retryable":false}}` to stdout and exit
   non-zero.
6. **Cleanup.** When the process exits, the core kills whatever is left in its process group. Anything
   that must outlive the verb (rare: a provider must not run its own timers) has to start its own session.

A verb that runs past its timeout (the table under [Modules](#modules)) gets `SIGTERM` to the whole
process group, then `SIGKILL` 2 s later, and fails with `timeout`.

### Requests and replies

Each request is the verb's fields from [Verbs](#verbs) plus `protocol` and `verb`. `info` also gets
`config`, the entry's settings, if it has any. `start`, `stop` and `destroy` reply `{}`; the other
verbs reply with their fields as JSON.

### The channel verb on the wire

The core runs the executable once per connection to the agent; the process's stdin and stdout become
the byte pipe.

1. The core writes the request line and **leaves stdin open**. It writes nothing more until it has
   read your status line. Read exactly one line; anything after the first `\n` is pipe data.
2. You check the leaf. If its compute isn't running, fail with `not_running`; never start it. To
   fail, write the error object as one line, then exit non-zero.
3. On success write exactly `{"ok":true}` and `\n`. From the byte after that newline, stdout is the
   pipe from the agent, and stdin (from the byte after the request's newline) is the pipe to it. Copy
   both ways, unchanged, typically by running `glade-agent attach` in the leaf with its stdin and
   stdout connected to yours.
4. When the agent's side closes, exit; the core sees end of file. When the core is done it closes
   your stdin, then sends `SIGTERM` to your process group and `SIGKILL` 2 s later. Make sure end of
   file on stdin reaches the agent's side (as `docker exec -i` does), so `attach` in the leaf ends too.

The status line has 30 s. The core treats any first line that is neither `{"ok":true}` (other fields
are ignored) nor an error object as `bad_reply`, and a process that exits before its status line as
`provider_failed`.

## Errors

Codes the core relies on:

| Code | From | Meaning |
| --- | --- | --- |
| `not_running` | provider | `channel` on a leaf whose compute isn't running |
| `protocol_mismatch` | either | the other side's major version isn't 1 |
| `timeout` | core | the verb ran past its timeout (retryable) |
| `bad_reply` | core, executables only | stdout wasn't JSON, didn't have the verb's shape, or a handle was over 4 KB |
| `provider_failed` | core, executables only | non-zero exit with no error object on stdout (retryable) |
| `spawn_failed` | core, executables only | the executable couldn't be started |

Any other code is yours; the core shows `message` to the operator and uses `retryable`. If an
executable's stdout holds an error object the verb failed, whatever the exit status.

## Testing a provider

`packages/providers/test/contract.ts` exports `runProviderContract(makeProvider, options)`, which
runs the rules above as `node:test` tests against a real provider. For a module, call its `setup`:

```ts
import { runProviderContract } from "../packages/providers/test/contract.ts";
import mine from "./index.ts";

const config = { region: "test" };
runProviderContract(() => mine.setup({ name: "mine", config }), {
  name: "mine",
  image: { kind: "oci", ref: "registry.example.com/leaf@sha256:…", arch: "amd64" },
  config,
});
```

For an executable, pass `() => new ExecutableProvider({ name: "mine", path: "/abs/path/to/provider", env: process.env, config })`
from `packages/providers/src/executable.ts`.

See `examples/provider-docker/test/docker.test.ts`.
