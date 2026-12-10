<img alt="Three clay dinosaurs graze in a forest glade" src="assets/banner.png">

<h1 align="center">Glade</h1>

<p align="center">
  Every <a href="https://www.superlogical.com/rex">Rex</a> session gets a machine of its own.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#running-it-from-source">Run it from source</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/provider-protocol.md">Provider protocol</a> ·
  <a href="#known-gaps">Known gaps</a>
</p>

Add a Glade server to Rex.app or the `rex` CLI as an SSH host, and each session you create there runs on a separate, isolated machine called a *leaf*.

Glade is meant to be self-hostable and extensible. You bring the parts of the system that can decide things like who can connect or where leaves run (docker, cloud services). It handles the routing for each Rex session to its leaf and its lifecycle.

Glade is open by default: it has no accounts and no sign-in. Whoever can reach the server can use it, and an SSH key is its own owner. It is made to run on a network you trust, such as a tailnet. An extension can refuse SSH connections (`caller.connect`), but the HTTP API has no sign-in by default: everyone who reaches it is the operator, so keep it on a private address.

- **Stock Rex client.** Rex needs no plugin. Your Rex app sees one Rex server and each session gets a dedicated leaf.
- **Your own compute.** Leaves come from *providers*: TypeScript modules that implement the [provider protocol](docs/provider-protocol.md). See [`examples/provider-docker`](examples/provider-docker) to see how you can run leaves as Docker containers.
- **Your own images.** A leaf runs any OCI image that Rex can run in.
- **Extensions.** TypeScript modules that run in the server. They can allow or refuse connections, manage leaf starts, react to events, and add API routes ([packages/core](packages/core/README.md)).
- **An HTTP API.** Leaves, sessions, images and events over HTTP, for the operator and for leaves themselves.

Glade is new, alpha software. [Known gaps](#known-gaps) lists what doesn't work yet, and [How it works](#how-it-works) explains the design.

## Install

You need Docker, on Linux or macOS. Then:

```sh
curl -fsSL https://raw.githubusercontent.com/getglade/glade/main/install.sh | sh
```

[install.sh](install.sh) puts [docker/compose.yaml](docker/compose.yaml) and a `.env` in `~/glade`, and starts Glade and its Postgres with Docker Compose. When it's done, it prints the address to add in Rex, `ssh://localhost:2222` by default. Each leaf is a container on the same Docker engine.

- **Who can connect.** SSH listens on localhost unless you choose otherwise. If Tailscale is up, the script asks whether to listen on this machine's tailnet address so your other devices can connect. Anyone who reaches that port can make leaves, so keep it on this machine or a network you trust. The HTTP API is only ever on `127.0.0.1:8723`, because everyone who reaches it is the operator.
- **What it can do.** The Glade container has the host's Docker socket, which it needs to start leaves and build their images. That's the same as root on the host.
- **Upgrading.** Run the script again. It keeps `.env`, then pulls the latest image and restarts.
- **Settings.** For an install without questions, set `GLADE_LISTEN` (`localhost`, `tailscale` or an IP), `GLADE_DIR`, `GLADE_SSH_PORT` or `GLADE_IMAGE` first. The script prints how to stop and uninstall.

The image (`ghcr.io/getglade/glade`, built from [docker/Dockerfile](docker/Dockerfile)) runs [docker/glade.config.ts](docker/glade.config.ts), with the Docker provider and no extensions. To change more than `.env` covers, mount your own config into the container and set `GLADE_CONFIG` to it.

## Running it from source

You need [Node 26](.node-version), [pnpm](https://pnpm.io), [Go 1.27](https://go.dev) (for the agent), [Rex](https://www.superlogical.com/rex) and Docker (it runs the database, the image builder and the leaves).

```sh
pnpm dev:setup
pnpm dev
```

It's ready when the server and the gateway both log `Ready`.

`pnpm dev:setup` ([scripts/setup.sh](scripts/setup.sh)) is safe to run again. It:

- checks that Node, pnpm, Go and Docker are there, and that Docker is running
- installs dependencies and starts Postgres in Docker (`docker-compose.yml`; the server migrates it
  on start)
- builds the static `glade-agent` binaries into `agent/dist/` (linux amd64 and arm64)
- adds `GLADE_INTERNAL_TOKEN` to `.env` if it's missing
- copies `glade.config.example.ts` to `glade.config.ts` if there isn't one
- builds the welcome example's image, `glade-welcome:dev`

### Configuration

`glade.config.ts` is at the repository root (git-ignored), or any file named by `GLADE_CONFIG`. It's a TypeScript module whose default export is
`defineConfig({ server, gateway })`. The server and the gateway import it and call their respective functions. Each returns that process's settings, so fetch a process's secrets inside its own function. Extensions and providers are named by path, never imported here, so the gateway loads no extension code.

```ts
import { join } from "node:path";
import { defineConfig } from "@glade/config";

const repo = import.meta.dirname;
const providers = [
  {
    name: "docker",
    provider: join(repo, "examples/provider-docker/index.ts"),
  },
];

export default defineConfig({
  server: async () => {
    return {
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      databaseUrl: "postgres://glade:glade@127.0.0.1:5432/glade",  // pnpm db:up
      providers,
      registry: "local",                      // OCI images stay in this machine's Docker engine
      defaultImage: "alpine:3.23",            // what new leaves run; built at first start
    };
  },
  gateway: async () => {
    return {
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      providers,
      idle: { stopSeconds: 300, inputSeconds: 1200, busySeconds: 300 },
    };
  },
});
```

It **must** name at least one provider by the absolute path of its module and there is no default.

### Prebuilt images

By default the server builds its images itself, so it needs Docker. A deployed server can run without Docker if you build its images ahead of time and list them under `images`:

```sh
pnpm image:build alpine:3.23 --arch amd64,arm64 --registry registry.example.com/glade
```

This runs the same image builder on your machine and prints an entry to paste into `server()`:

```ts
images: [
  {
    name: "alpine-3.23",
    artifacts: [
      { kind: "oci", ref: "registry.example.com/glade/alpine-3.23@sha256:…", arch: "amd64" },
      { kind: "oci", ref: "registry.example.com/glade/alpine-3.23@sha256:…", arch: "arm64" },
    ],
    command: ["/bin/sh"],
  },
],
defaultImage: "alpine-3.23",  // one of the names above; default the first
```

With `images` set, the server builds nothing: it doesn't need Docker, the agent binary or `registry`, and registering an image by its source over the API fails with `images_prebuilt`. A leaf or an extension that names an image gets the listed image of that name (`image: "harness"`), and any other name or reference fails with `images_prebuilt`. Each listed image is recorded at start as an operator image, by name. Changing an image's artifacts updates that record, and leaves on it keep working.

It doesn't read your config. A leaf runs the hooks its source image has in `/opt/glade/hooks.d` ([Leaf images](docs/agent-protocol.md#leaf-images)), so to give leaves hooks, build them into the source image. `--local` keeps the result in the local Docker engine instead of pushing it, so another tool can push it; its refs are then local image IDs until you replace them with pushed ones.

### Providers

Glade uses providers to provision and manage leaves. It asks your configured provider for a machine and the provider makes one. Leaves can be a Docker container, a VM, an instance at a cloud host. Glade doesn't ship with a built-in provider or make any assumptions about where leaves run, so you bring your own.

A provider is a TypeScript module that default-exports `defineProvider(…)` from `@glade/providers`. The server and the gateway each load it once and keep it, so its clients and connections last between calls. It answers a handful of verbs (mostly CRUD): `info`, `create`, `start`, `stop`, `destroy` and `status`. Everything else that happens in a leaf (running Rex, the tunnel back to the gateway, idle detection) is `glade-agent`'s job, so a provider only has to manage compute.

List providers under `providers` in both `server()` and `gateway()`. The first one is the default.

```ts
{
  name: "docker",
  provider: "/path/to/examples/provider-docker/index.ts",  // absolute path to the module
  config: { channel: "stdio" },                             // the provider's own settings, secrets included
}
```

A provider written in another language (Go, Rust, etc.) can be an executable instead: name it with `executable` in place of `provider`. Glade runs it once per call, with a JSON request on stdin and a JSON reply on stdout, and its environment is `PATH`, `HOME` and the entry's `secrets`.

Providers are trusted and run with the privileges of the server and the gateway, so only list ones you trust.

- [`examples/provider-docker`](examples/provider-docker) runs each leaf as a container on the local Docker engine. It's one TypeScript module that drives the `docker` CLI, and a good starting point for your own.
- [docs/provider-protocol.md](docs/provider-protocol.md) is the full protocol.
- [packages/providers](packages/providers/README.md) has the TypeScript types and a contract suite your provider should pass.

### Extensions

Glade uses extensions to decide who can use a leaf and what they can do on it. It asks your configured extensions before it acts, and an extension can allow or refuse. That covers things like who can connect, who can start a leaf, and what happens when one starts. Glade ships with no accounts, sign-in or access policy of its own, so you bring your own if you share the machine Glade runs on.

An extension is a TypeScript module. The server loads it once at start, and it registers handlers for the things it cares about. It can:

- **Allow or refuse actions** before they happen (connecting and leaf lifecycle): `caller.connect`, `session.create`, `leaf.create` and `leaf.start`. Throwing `Denied` with a message refuses the action, and the person sees the message.
- **React to events** after they happen, such as `leaf.created` and `leaf.started`.
- **Add API routes** under `/v1/x/<name>`. Routes give the extension its own endpoints on Glade's API, so you don't run a second server for them.
- **Hand credentials to leaves.** A root process in a leaf, such as one of its image's hooks ([Leaf images](docs/agent-protocol.md#leaf-images)), asks for credentials by name, and an extension answers.

```ts
import { defineExtension, Denied } from "@glade/core";

export default defineExtension("invite-only", async (glade) => {
  const { keys } = glade.config as { keys: string[] };  // its `config` entry; validate it
  const allowed = new Set(keys);

  // For a Rex client, the owner is its SSH key's fingerprint.
  glade.on("caller.connect", async (c) => {
    if (!allowed.has(c.input.principal.owner)) {
      throw new Denied("This server is invite-only.");
    }
  });

  // POST /v1/x/invite-only/keys invites a key without a restart. By default every caller over HTTP
  // is the operator, so this is only as private as the network the API listens on.
  glade.routesFor("operator").post("/keys", async (c) => {
    const { fingerprint } = await c.req.json();
    allowed.add(fingerprint);  // in memory; keep it in your own database to survive a restart
    return c.body(null, 204);
  });
});
```

List extensions by path under `extensions` in `server()`. Each one gets its own `config`.

```ts
extensions: [
  { module: "/path/to/my-extension/index.ts", config: { keys: ["SHA256:…"] } },
],
```

Extensions are trusted and run in the server process, where they can read anything the server can, so only list ones you trust. The gateway never loads them.

- [`examples/extensions/welcome`](examples/extensions/welcome) asks each new SSH key for a username and a password, in a short welcome session in a leaf of its own. It is an example, not for production.
- [packages/core](packages/core/README.md) is the full extension API.

### Connecting

If the machine running Glade is accessible over your network (Tailscale is recommended here, see [Connecting from another computer](#connecting-from-another-computer)), add `ssh://<your machine's address>:2222` as a remote host and trust its host key. Any SSH key connects, and sees the leaves and sessions made with that key: to share them between computers, use the same key on each. Every **New Session** on this host is a new leaf, named after the session's label, or like `leaf-63b3e0` when it has none. Closing a leaf's last session stops the leaf and keeps it, with its files. Only `glade rm <leaf>` deletes a leaf and its files, so leaves made for new tabs pile up stopped until you remove them with `glade rm`. With the welcome example, which the example config lists, a new key first sees a **Welcome to Glade** session: pick a username and a password there, and launch your first leaf.

Inside a leaf, the `glade` command calls the API as the leaf's owner: `glade whoami` (this leaf and its owner), `glade ls`, `glade new <name>` (creates a leaf and starts it), `glade open <leaf> [label]` (opens a session on it, which shows up in your Rex session list), `glade start|stop|rm <leaf>` and `glade sessions <leaf>`. `glade help` lists them. `rex` in a leaf talks to that leaf's own Rex, so `rex split` or `rex run` opens panes in your sessions there.

## Connecting from another computer

Any SSH key that reaches the gateway can create leaves, and by default anyone who reaches the API is the operator, so don't listen on a public or shared network. The server and gateway log a warning when they listen on a public address.

With [Tailscale](https://tailscale.com), listen on this machine's tailnet address only, in `gateway()`:

```ts
listen: { ssh: { host: "100.x.y.z", port: 2222 } },   // tailscale ip -4
publicHost: "<machine>.<tailnet>.ts.net",
```

On your client, add `ssh://<machine>.<tailnet>.ts.net:2222` as the host. It signs in with that computer's SSH key (`~/.ssh/id_ed25519` or your agent; make one with `ssh-keygen -t ed25519` if needed).

## Configuration from the environment

The config is code, so a setting that should come from the environment reads `process.env` in
`glade.config.ts` (a root `.env` is loaded by `pnpm dev`). Glade itself reads only these:

| Variable | Default | |
|---|---|---|
| `GLADE_CONFIG` | `glade.config.ts` at the root | the config file |
| `GLADE_AGENT_DIST` | none: the server runs `agent/build.sh` | a directory with `glade-agent-linux-<arch>` and `VERSION` built ahead of time; the server uses those instead of building the agent, so it needs no Go (the glade image sets it) |
| `DATABASE_ADMIN_URL` | `server().databaseUrl` | `pnpm db:migrate` only: a role that can change the schema, for a server whose own role can only read and write rows (`migrateOnStart: false`) |
| `LOG_LEVEL` | `info` | `trace`, `debug` (adds SSH sign-ins and probe commands), `info`, `warning`, `error`, `fatal` |
| `LOG_FORMAT` | `pretty` in a terminal, else `json` | `json` writes one JSON object per line, with every field at the top level |

## Testing

```sh
pnpm test            # all of the below
pnpm test:core       # no leaves: config, dial-home auth, the agent's control lines, caller.connect and session.create refusals, the status probe over SSH, the split (imports, internal token, caller.connect on every connection), robustness, hooks
pnpm test:apps       # the apps' and packages' own suites (server: api, control, extensions, the image service, store; gateway; protocol; providers), the example extensions
pnpm test:agent      # go test in agent/, then the agent's Linux tests in a container (needs Docker)
pnpm test:docker     # the image builder, the Docker reference provider, and the real gateway with real leaves (real agent, real Rex)
```

`pnpm test` needs `rex` on PATH, the Postgres from `pnpm db:up`, Go, and Docker. Every suite that needs a database creates its own on a Postgres database. The gateway tests start their own server and gateway on free ports, joined only by the internal API, with their own data, sockets and test SSH keys, and run `rex` with `HOME` set to a temp folder, so they
never touch your own Rex.

## Layout

```
apps/server            the server process: the database, the API, extensions, images, leaves' lifecycle
  src/control/         leaves' lifecycle, session records, caller.connect, session.create, the internal API's server end
  src/api/             the public HTTP API (/v1): zod schemas, OpenAPI
  src/extensions/      the extension host: loads the configured modules, runs action and event handlers, routes, credentials
  src/images/          builds leaf images (OCI) from any image that runs Rex; the Images service
  src/store/           Postgres via Drizzle: leaves, sessions, images, events (pnpm db:generate after schema changes)
apps/gateway           the gateway process: the Rex protocol gateway, the SSH front door (src/ssh.ts), tunnels, idle stop
agent/                 glade-agent (Go): runs Rex in each leaf, the tunnel, activity, the in-leaf `glade` command
packages/core          the extension SDK: defineExtension, action and event handlers, Denied, the services and events extensions see
packages/providers     provider protocol v1: its types, defineProvider, the executable adapter, the contract suite (both apps, provider authors)
packages/protocol      rex.control.v1 types and client; the internal API between the gateway and the server (both apps)
packages/config        defineConfig, and reading glade.config.ts: server() in the server, gateway() in the gateway (both apps)
packages/log           logging (LogTape): getLogger("name") in any module, setupLogging() in apps (both apps)
examples/provider-docker  a provider: leaves as Docker containers
examples/extensions/welcome  an extension: a new key signs in with a username and a password, in a welcome leaf
docs/                  the provider protocol and the agent wire protocol
tests/                 the gateway end-to-end suites (tests/harness.ts sets up isolation, tests/docker-leaves.ts real leaves)
```

## How it works

Glade runs as two processes. The server owns the database, the API, extensions, the image builder, and starting and stopping leaves. The gateway owns SSH, Rex sessions and the tunnels to leaves. What you type in a session only passes through the gateway, which has no database and loads no extensions. It asks the server for everything else over an internal API.

**Connecting.** Glade uses SSH to look like an ordinary Rex host. A stock Rex client reaches an `ssh://` host by running `rex server status --json` there and then forwarding a Unix socket. The gateway's SSH server answers both itself, and it knows which key signed in. It speaks `rex.control.v1` to the client and keeps one connection per leaf behind it, so the client sees a single Rex server whose sessions live on many leaves. Session lists come from the database, so listing never wakes a leaf.

**Inside a leaf.** Glade uses `glade-agent` to run each leaf. The agent runs Rex inside the leaf and carries every Rex stream over one tunnel back to the gateway. It also reports activity (so idle leaves can stop), runs the image's boot, ready and stop hooks, and forwards the in-leaf `glade` command's API calls. The tunnel is one of two kinds, and the provider picks:

- **stdio**: the gateway asks the provider for a byte stream into the leaf (the Docker example runs `docker exec -i glade-agent attach`), so nothing in the leaf listens on a network.
- **dial-home**: the agent opens a WebSocket to the gateway at `GLADE_URL/agent/v1`, with a token minted for that start.

**Images.** Glade uses OCI images for leaves. The image builder pulls the image you name (or finds it in the local engine), checks that Rex can run in it, and adds Rex and the agent. It pushes the result to `registry`, or keeps it in the local engine with `registry: "local"`. A server with `images` in its config runs only those, built ahead of time with `pnpm image:build`. A session runs the image's ENTRYPOINT and CMD, as `docker run -it` would, or a shell when the image sets neither.


## Known gaps

- The HTTP API has no sign-in by default: anyone who reaches it is the operator.
- Nothing is encrypted by Glade itself. The API, the internal link between the gateway and the server, and dial-home agents use plain HTTP and WebSocket. Run them on a network that encrypts for you, such as a tailnet, or behind a TLS proxy.
- One gateway connects to the server at a time.
- Reconnecting resumes nothing: a dropped client gets a fresh connection, but this can be solved via extensions if you choose.
- After a leaf sleeps, its terminals come back running a fresh shell in the same session and windows. While Rex restores the layout, processes can only be resumed if they follow the [Program Resume Protocol](https://www.superlogical.com/rex/docs/build/program-resume)

