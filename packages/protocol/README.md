# @glade/protocol

The protocols Glade speaks. This package has the message types and a small client for `rex.control.v1`, which is Rex's own control protocol. It also has the schemas for the wire protocol between the gateway and `glade-agent`. Both apps use the internal API between the gateway and the server, so it's here too, as `@glade/protocol/internal`.

## rex.control.v1

The gateway talks to Rex clients and to each leaf's Rex in `rex.control.v1`. The reference for it is any Rex server's own `GET /llms.txt`, and `GET /api/help` for each method's JSON Schema.

```ts
import { RexClient } from "@glade/protocol";

const c = await RexClient.connect("ws+unix:///path/to.sock:/api/control", {
  api_revision: 31,
  client: { kind: "other", name: "glade-gateway" },
});
c.onEvent = (ev) => { ... };
const r = await c.request("session.list", {});
c.close();
```

`connect` pins `api_min_revision` to `api_revision`, so the server speaks exactly that revision. The gateway uses each client's own revision. `replaceStrings` rewrites IDs anywhere in a message, for translating between connections, and `rexError` builds an error payload.

## The glade-agent protocol

`@glade/protocol/agent` defines the wire protocol between the gateway and `glade-agent` as zod schemas, and infers the TypeScript types from them. [docs/agent-protocol.md](../../docs/agent-protocol.md) describes the protocol. `readWire(kind, value)` reads one parsed line as a kind, such as `AgentMessage` or `Preamble`. It returns the message, or says the line has an unknown `t` to ignore, or says the line is invalid and why.

The agent is written in Go, so its types are generated from these schemas. `pnpm gen` here, or `pnpm gen:protocol` at the root, writes `schema/agent.json` from the schemas and then regenerates the agent's Go types from it. Both sides test against `schema/samples.json`, and `test/drift.test.ts` fails when a generated file is stale.
