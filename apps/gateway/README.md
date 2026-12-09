# Gateway

The gateway is the half of Glade that your Rex client talks to. It runs the SSH server, Rex control sessions, the terminal data, the agents' tunnels and idle sleep. A stock Rex client sees one Rex server. Behind it, every session lives on its own leaf, and the gateway routes each request, event and terminal stream to the right one.

The gateway has no database and loads no extensions. It asks the server in `apps/server` for everything else, over the internal API in `@glade/protocol/internal`. It asks for:

- who a key is, and whether `caller.connect` lets it in
- the caller's sessions
- the leaf for a new session, since `session.create` runs at the server
- waking or stopping a leaf
- a leaf's API calls and credentials

`src/ssh.ts` authenticates each caller by SSH key and hands each HTTP or WebSocket stream to `acceptStream`. The gateway itself owns one HTTP listener, `agentListen`, where agents dial home to `/agent/v1`.

```ts
import { Gateway } from "./gateway.ts";

const gateway = new Gateway({
  providers,                     // Providers.load(entries, { verbs: "channel" }): only `channel` runs here
  server,                        // ServerInfo: the Rex version and API revision leaves run
  internal: { url, token },      // the server's internal API and the shared token
  idle: { stopMs, inputMs, busyMs },
  agentListen: { host: "127.0.0.1", port: 8722 },
});
await gateway.start();           // listens for agents, then connects to the server
```

`src/main.ts` is the full wiring, and `tests/harness.ts` a smaller one.

## The server link

The gateway dials the server and keeps one WebSocket open, reconnecting with backoff. Calls made while it's down wait up to 15 s for it. Each time it connects, the server sends the leaves that are running, and the gateway resumes their idle timers and reopens stdio channels to them.

The gateway calls `identify` on every connection to ask the server who a key is, and the server runs `caller.connect` each time, since an extension's answer can depend on what the key has right now. While a client is connected, the server can send `key.owner` to say the key belongs to another owner now. It can also send `key.changed` to say who the key is may have changed, and the key's connections then ask again. Reconnecting to the server forgets everything.

## Connecting

When a client's control WebSocket is accepted, the gateway holds the client's first messages until the server has said who the key is and settled `caller.connect`. A refusal closes the WebSocket with code 1008 and the message, cut to 123 bytes. The rex CLI shows it as `Error: server refused the connection: <message>`.

For a new session, the gateway calls `sessions.prepare` to get its leaf. The server runs `session.create`, then finds or makes the leaf and wakes it. The gateway opens the session on that leaf and records it with `sessions.record`. Each terminal in the session runs the leaf's image's ENTRYPOINT and CMD, in a Rex shell block with `shell: "none"`, unless the client gave the terminal a command. `withProgram` builds that command.

## The SSH server

`src/ssh.ts` is the SSH server. Stock Rex clients connect as `ssh://HOST`, and the gateway identifies each caller by their SSH key. It accepts any key, and each key is its own owner.

```ts
import { startSsh } from "./ssh.ts";
await startSsh(gateway, { host: "0.0.0.0", port: 2222, hostKey, address: "ssh://glade.example" });
```

It answers:

- **Rex's status probe.** Rex runs `rex server status --json` with `exec`, wrapped in a `sh -c` with an autostart branch, and the gateway answers with its own status. `statusProbe()` recognises both forms. It also works out whether the answer needs a leading blank line, since Rex.app 1.0.0 sends `echo;` first and the CLI doesn't.
- **Socket forwards and dial-stdio.** A `direct-streamlocal` forward or an `exec rex -S <path> __internal dial-stdio` each carries one HTTP or WebSocket connection, handed to the gateway with the caller's identity. The socket path the client names is ignored, since clients cache stale ones, and routing is by key.
- **Plain `ssh HOST`.** The gateway prints a short banner saying who you are and how to connect from Rex.

If a handler fails, for example because the server is down, the gateway tells the client and closes the channel. The SSH server is built on [ssh2](https://github.com/mscdex/ssh2).

## Things to know

- Only stock Rex clients, the app and the CLI, may create sessions. `isRexClient` checks this from the client's hello, so it's not a security boundary.
- Methods that act on a leaf's Rex server rather than the user's sessions are refused. They are `server.stop`, `server.config_reload`, pairing, Tailscale and Apple settings, and `hosts.put` and `hosts.remove`.
- A sleeping leaf keeps the client connected. Its next request wakes it. A new terminal stream waits up to 60 s for input to wake it, then fails, and the client retries.

## Modules

| File | |
| --- | --- |
| `gateway.ts` | `Gateway`: holds the parts below; the control and data upgrade handlers; the agent listener; status answers for the SSH probe; the handlers for the server's calls and notes. |
| `server-link.ts` | `ServerLink`: the internal API's gateway end. |
| `control-session.ts` | One client's `rex.control.v1` connection. Sessions come from the server; each request goes to the session's leaf (`Upstream`), and events come back with their `seq` translated. |
| `upstream.ts` | A client connection's link to one leaf's Rex, at the client's API revision. |
| `connector.ts` | Opens WebSockets to a leaf's Rex through its tunnel, asking the server to wake it first (`open`), or on a leaf known to be awake (`openAwake`). |
| `tunnel.ts` | The agent side: dial-home connections at `/agent/v1` and stdio channels, the multiplexed streams, and the control messages. Readiness, boot failures, hook results, API calls and credentials go to the server, which names the caller from its own record of the leaf. |
| `idle.ts` | Idle stop: `stopMs` after the last connection closes, or while connected once nobody has typed for `inputMs` and the agent hasn't reported it busy for `busyMs`. Stopping is the server's job. |
| `sessions.ts` | What a session runs (`withProgram`); making a session on a leaf's Rex for the server (`createOnRex`). |
| `tickets.ts` | Data tickets: clients get tickets of the gateway's own that map to the leaf's, so `/api/data` can be routed and checked against the caller's key. |
| `clients.ts` | Open connections by key and owner, so one connection's changes reach the owner's others, and a key whose owner changes moves with it. |
| `streams.ts`, `types.ts` | Stream framing helpers; `Identity` (from SSH), `Principal` (identity plus what the server says), log context. |
| `request-path.ts` | A request's path, or nothing when the URL parser rejects it. |

## Tests

The gateway's own tests are in `test/`, and `pnpm test:apps` runs them. The end-to-end tests, with real leaves, are in the root `tests/`.
