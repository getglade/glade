# Docker provider

This provider runs each leaf as a container on the local Docker engine. It's one TypeScript module, `index.ts`, that default-exports `defineProvider(…)` and drives the `docker` CLI. It implements [provider protocol v1](../../docs/provider-protocol.md), and you can copy it to start your own provider.

The server and the gateway each load it once and keep it, so it asks the engine for its architecture only once.

## Using it

List it under `providers` in both `server()` and `gateway()` of `glade.config.ts`:

```ts
{
  name: "docker",
  provider: "/path/to/examples/provider-docker/index.ts",
  config: { channel: "stdio" }, // or "dial-home", the default
}
```

Its settings are `channel`, `network` and `stopTimeoutS`. `network` is a Docker network for leaves, and `stopTimeoutS` defaults to 10. An unknown key or a bad value stops the process at start, naming the provider.

The `docker` CLI runs with the environment of the server and the gateway, so it uses their Docker context. To use another engine, set `DOCKER_HOST` for those processes.

| Capability | Value |
| --- | --- |
| `images` | `oci` |
| `arch` | the engine's (`docker version`) |
| `channel` | `config.channel`: `dial-home` or `stdio` |
| `sizes` | 1/2/4/8 CPUs with 1/2/4/8 GB of memory; disk is listed but not enforced |

## How the verbs map to Docker

- **`create`** runs `docker container create --name glade-leaf-<leafId> --label dev.glade.leaf=<leafId>`, with the size's `--cpus` and `--memory`, `--restart no`, and the entrypoint `/opt/glade/bin/glade-agent daemon --env-file /run/glade/env`. A container that already has that name and label is returned as it is. The handle is `{id, name}`.
- **`start`** writes the agent's env file, described below, then runs `docker container start` unless the container is running.
- **`stop`** runs `docker container stop --time <stopTimeoutS>`.
- **`destroy`** runs `docker container rm --force --volumes`.
- **`status`** runs `docker container inspect`. `created` and `exited` are `stopped`, and `paused` and `dead` are `error`. A missing container, or one without the label, is `missing`.
- **`channel`** runs only for stdio. It checks the container is running, then runs `docker exec -i -u root <id> /opt/glade/bin/glade-agent attach` and returns its stdin and stdout as the `Channel`. `close()` ends its stdin, which ends `attach` in the container, and stops the child.

## Persistence

`docker stop` keeps the container's writable layer, so a leaf's files are still there when it starts again. `docker rm`, which `destroy` runs, removes them.

## The agent's token

The agent needs a token to reach the gateway. It must reach the agent and nothing else, and it changes at every `start`. There are two ways to do that with Docker:

- **Container env.** This provider doesn't pass the token with `docker create -e GLADE_TOKEN=…`. Docker fixes a container's env at create, so a fresh token per start would mean recreating the container, and losing its files, on every start. The env is also readable by anyone who can run `docker inspect` on the host, and every process the agent starts inherits it unless the agent scrubs it.
- **A root-only file.** This is what the provider does. At every `start`, before `docker start`, it streams a tar into the container with `docker cp - <id>:/`. The tar holds `/run/glade/` with mode 0700, and `/run/glade/env` with mode 0600, owned by root. `docker cp` works on a stopped container, so the file is in place before the agent starts. The token never shows up in `docker inspect` or the agent's process environment, and it never touches the host's disk. The leaf's user can still read it through sudo, and the design accepts that.

The file stays in the container's layer after a stop. Glade revokes the token at stop, so a stale file is harmless, and the next `start` overwrites it.

## Hostname

The agent names each leaf's host after the leaf when the gateway's `welcome` message tells it to, as [docs/agent-protocol.md](../../docs/agent-protocol.md#hostname) describes. That needs `CAP_SYS_ADMIN`, which Docker's default capabilities leave out, so in a Docker leaf the kernel refuses. The agent logs one line and boots as usual, and the leaf keeps the hostname Docker gave it, which is the start of its container ID.

This provider doesn't add the capability, since it would give the leaf far more than its hostname. It can't pass `--hostname` at `create` either, because that request carries the leaf's ID and not its name.

## Testing

```sh
node --test examples/provider-docker/test/docker.test.ts
```

The test builds a stand-in image from `alpine:3` whose `glade-agent` answers `daemon` by waiting and `attach` by echoing. It runs the [contract suite](../../packages/providers/test/contract.ts) on the module's `setup` in both channel modes, and checks the env file's mode, owner and contents and that the token isn't in `docker inspect`. Then it removes the image and every `glade-leaf-ct-*` container. It fails at once if Docker isn't reachable.
