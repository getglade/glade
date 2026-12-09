import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { after, describe, mock, test } from "node:test";
import WebSocket, { createWebSocketStream } from "ws";
import { setupLogging } from "@glade/log";
import { AGENT_PATH, AGENT_SUBPROTOCOL, readWire } from "@glade/protocol/agent";
import type { LeafView } from "@glade/protocol/internal";
import type { LoadedProvider } from "@glade/providers";
import type { ServerLink } from "../src/server-link.ts";
import { readLine } from "../src/streams.ts";
import { DEFAULT_AGENT_SETTINGS, Tunnels } from "../src/tunnel.ts";

const TOKEN = "agent-token";

function hello(leaf: string): string {
  const msg = {
    t: "hello",
    protocol: "1",
    agent: "dev",
    rex: "0.31.0",
    leaf,
    rexSocket: "/run/glade/rex.sock",
    state: "booting",
  };
  return JSON.stringify(msg) + "\n";
}

function fakeLink(leafId: string, name: string): ServerLink {
  const link = {
    call: async (method: string) => {
      if (method === "agent.authenticate") {
        return { leafId, name };
      }
      throw new Error(`unexpected call ${method}`);
    },
    note: () => {},
  };
  return link as unknown as ServerLink;
}

function tunnels(link: ServerLink, settings = DEFAULT_AGENT_SETTINGS): Tunnels {
  const t = new Tunnels({ link, settings, events: { activity: () => {} } });
  after(() => t.close());
  return t;
}

function readWelcome(line: string) {
  const read = readWire("GatewayMessage", JSON.parse(line));
  if (read.kind !== "message" || read.message.t !== "welcome") {
    assert.fail(`expected a welcome, got ${line}`);
  }
  return read.message;
}

describe("the agent's welcome", () => {
  test("carries the leaf's name as its hostname, over a stdio channel", async () => {
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const provider = {
      name: "fake",
      info: { capabilities: { channel: "stdio" } },
      config: {},
      impl: {
        channel: async () => ({ readable: fromAgent, writable: toAgent, close: () => {} }),
      },
    } as unknown as LoadedProvider;
    const leaf: LeafView = {
      id: "lf_1",
      owner: "o_1",
      name: "My Dev Box",
      state: "starting",
      provider: "fake",
      handle: { id: "c1" },
    };

    await tunnels(fakeLink("lf_1", "unused")).attachStdio(leaf, provider);
    const preamble = JSON.parse(await readLine(toAgent, 2_000));
    assert.equal(preamble.t, "control");
    fromAgent.write(hello("lf_1"));
    const welcome = readWelcome(await readLine(toAgent, 2_000));

    assert.equal(welcome.hostname, "my-dev-box");
    toAgent.destroy();
    fromAgent.destroy();
  });

  test("carries the leaf's name as its hostname, over dial-home", async () => {
    const t = tunnels(fakeLink("lf_2", "dev"));
    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      if (!t.handleUpgrade(req, socket, head)) {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    after(() => server.close());
    const { port } = server.address() as AddressInfo;

    const ws = new WebSocket(`ws://127.0.0.1:${port}${AGENT_PATH}`, AGENT_SUBPROTOCOL, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const conn = createWebSocketStream(ws);
    conn.on("error", () => {});
    conn.write(JSON.stringify({ t: "control", leaf: "lf_2", protocol: "1" }) + "\n");
    conn.write(hello("lf_2"));
    const welcome = readWelcome(await readLine(conn, 2_000));

    assert.equal(welcome.hostname, "dev");
    conn.destroy();
  });
});

describe("an agent that doesn't get ready", () => {
  const READY_WARN_MS = 100;

  async function logsAfter(leafId: string, after: string[]): Promise<string> {
    const lines: string[] = [];
    setupLogging({ format: "json" });
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      mock.method(console, method, (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }

    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const provider = {
      name: "fake",
      info: { capabilities: { channel: "stdio" } },
      config: {},
      impl: { channel: async () => ({ readable: fromAgent, writable: toAgent, close: () => {} }) },
    } as unknown as LoadedProvider;
    const leaf: LeafView = {
      id: leafId,
      owner: "o_1",
      name: "box",
      state: "starting",
      provider: "fake",
      handle: { id: "c1" },
    };
    const settings = { ...DEFAULT_AGENT_SETTINGS, readyWarnMs: READY_WARN_MS };
    await tunnels(fakeLink(leafId, "unused"), settings).attachStdio(leaf, provider);
    await readLine(toAgent, 2_000);
    fromAgent.write(hello(leafId));
    await readLine(toAgent, 2_000);
    for (const line of after) {
      fromAgent.write(line);
    }
    await new Promise((resolve) => setTimeout(resolve, READY_WARN_MS * 3));
    mock.restoreAll();
    toAgent.destroy();
    fromAgent.destroy();
    return lines.join("\n");
  }

  test("is named in a warning, with its version, once the wait is over", async () => {
    const logs = await logsAfter("lf_slow", []);
    assert.match(logs, /Agent of \\?"?lf_slow\\?"? isn't ready 0\.1s after welcome \(agent \\?"?dev/);
  });

  test("isn't warned about once it's ready, or once its boot failed", async () => {
    const ready = await logsAfter("lf_ready", [JSON.stringify({ t: "ready" }) + "\n"]);
    const failed = await logsAfter("lf_failed", [
      JSON.stringify({ t: "boot.failed", hook: "welcome", exitCode: 1, output: "no" }) + "\n",
    ]);
    assert.doesNotMatch(ready + failed, /isn't ready/);
  });
});
