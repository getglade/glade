# @glade/providers

Glade uses providers to make leaves. You write a provider against this package. It has the types for [provider protocol v1](../../docs/provider-protocol.md), `defineProvider`, the adapter for providers written as executables, and a contract suite your provider should pass.

A provider implements `ProviderV1`, defined in `src/protocol.ts`. Glade stores the opaque `handle` that `create` returns for each leaf, and never looks inside it.

```ts
// Every verb but info and create takes { handle, config }; config is the operator's entry config.
interface ProviderV1 {
  info(): Promise<ProviderInfo>;                    // capabilities: images (oci), arch, channel, sizes…
  create(req: CreateRequest): Promise<CreateReply>; // the compute, stopped; returns its handle
  start(req: { handle; env: AgentEnv; config }): Promise<void>; // boot it; env carries a fresh token each start
  stop(req: { handle; config }): Promise<void>;     // whether the disk is kept is up to the provider
  destroy(req: { handle; config }): Promise<void>;
  status(req: { handle; config }): Promise<{ status: LeafStatus; message?: string }>; // running | starting | stopped | missing | error
  channel?(req: { handle; config }): Promise<Channel>; // stdio providers: a byte stream to `glade-agent attach`
}
```

A verb that fails throws `ProviderFailure`, with a `code`, a `message` and whether it's `retryable`.

## Two kinds of provider

Glade ships with no providers. A config entry names one by absolute path, with one of two keys:

- **A TypeScript module, named with `provider`.** It default-exports `defineProvider(setup)`. `setup({ name, config })` returns a `ProviderV1` and runs once per process, so the SDK clients and connections it makes last between verbs. This is the usual kind. [`examples/provider-docker`](../../examples/provider-docker) is a working one.
- **A program in any language, named with `executable`.** `ExecutableProvider`, in `src/executable.ts`, is the adapter. It runs the program once per verb, with JSON on stdin and stdout, and keeps it open as the byte stream for `channel`. Its environment is `PATH`, `HOME` and the `secrets` on its entry, and nothing else.

## Loading

`Providers.load(entries, { verbs })`, in `src/loaded.ts`, sets up each entry's provider and checks its `info`. The protocol's major version must be 1, and a provider that declares the stdio channel must have a `channel` verb. Each process gets only the verbs it runs. The server gets `lifecycle` and the gateway gets `channel`. `Providers.load` also puts Glade's timeouts on every verb.

## Testing your provider

`test/contract.ts` is the contract suite every provider should pass. The Docker example runs it in both channel modes, so its tests are a good model for your own.

For providers that drive a CLI, `run` and `mustRun` in `src/exec.ts` run a command and collect its output, and `spawnTied` starts a long-running child that exits when Glade does.
