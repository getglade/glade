import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import WebSocket from "ws";
import { AGENT_SUBPROTOCOL } from "@glade/protocol/agent";
import { Harness, IMAGE_ID, until } from "./harness.ts";

const LEAF_ID = "lf_hooks";

function hello(arch?: string): Record<string, unknown> {
  return {
    t: "hello",
    protocol: "1",
    agent: "test",
    rex: "test",
    leaf: LEAF_ID,
    rexSocket: "/run/glade/rex.sock",
    state: "booting",
    ...(arch ? { arch } : {}),
  };
}

/** A dial-home agent's control connection: what it sends, and the gateway's lines as they come. */
class FakeAgent {
  readonly ws: WebSocket;
  private received = "";

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data) => {
      this.received += String(data);
    });
  }

  send(msg: Record<string, unknown>) {
    this.ws.send(JSON.stringify(msg) + "\n");
  }

  lines(t: string): Record<string, any>[] {
    const all = this.received.split("\n").filter(Boolean);
    return all.map((l) => JSON.parse(l)).filter((m) => m.t === t);
  }

  async next(t: string, after = 0): Promise<Record<string, any>> {
    await until(
      async () => this.lines(t).length > after,
      10_000,
      () => `no ${t}; received ${this.received}`,
    );
    return this.lines(t)[after]!;
  }
}

describe("an agent of another 1.x version", { concurrency: false }, () => {
  let h: Harness;
  let token: string;
  let url: string;

  const control = async (): Promise<FakeAgent> => {
    const ws = new WebSocket(url, [AGENT_SUBPROTOCOL], { headers: { authorization: `Bearer ${token}` } });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ t: "control", leaf: LEAF_ID, protocol: "1" }) + "\n");
    return new FakeAgent(ws);
  };

  before(async () => {
    h = await Harness.start();
    url = `ws://127.0.0.1:${h.agentPort}/agent/v1`;
    const key = await h.key("hooks");

    await h.store.insertLeaf({
      id: LEAF_ID,
      owner: key.fingerprint,
      name: "hooks",
      provider: "none",
      imageId: IMAGE_ID,
      size: { cpu: 1, memoryMb: 512, diskGb: 1 },
      rexSocket: "/run/glade/rex.sock",
    });
    await h.store.leafCreated(LEAF_ID, {}, { cpu: 1, memoryMb: 512, diskGb: 1 });
    token = randomBytes(24).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await h.store.leafStarting(LEAF_ID, tokenHash, null);
  });
  after(async () => {
    await h?.stop();
  });

  it("is welcomed with no hooks bundle when it names its arch", async () => {
    const agent = await control();
    agent.send(hello("arm64"));
    const welcome = await agent.next("welcome");
    assert.equal(welcome.hooks, undefined, JSON.stringify(welcome));
    assert.ok(welcome.hookTimeoutsS, "the welcome still carries the hooks' timeouts");
    agent.ws.close();
  });

  it("gets no stream for hooks.want, and its connection stays up", async () => {
    const agent = await control();
    agent.send(hello("arm64"));
    await agent.next("welcome");

    agent.send({ t: "hooks.want", digest: "0".repeat(64) });
    agent.send(hello("arm64"));
    await agent.next("welcome", 1);
    assert.deepEqual(agent.lines("open"), []);
    agent.ws.close();
  });
});
