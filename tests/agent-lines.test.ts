import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import WebSocket from "ws";
import { AGENT_SUBPROTOCOL } from "@glade/protocol/agent";
import { Harness, IMAGE_ID, sleep, until } from "./harness.ts";

const LEAF_ID = "lf_lines";

function hello(state: string): string {
  const msg = {
    t: "hello",
    protocol: "1",
    agent: "test",
    rex: "test",
    leaf: LEAF_ID,
    rexSocket: "/run/glade/rex.sock",
    state,
  };
  return JSON.stringify(msg) + "\n";
}

describe("control lines the gateway refuses", { concurrency: false }, () => {
  let h: Harness;
  let token: string;

  before(async () => {
    h = await Harness.start({});
    const key = await h.key("lines");

    await h.store.insertLeaf({
      id: LEAF_ID,
      owner: key.fingerprint,
      name: "lines",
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

  it("refuses a malformed line, ignores an unknown type, and keeps the connection", async () => {
    const url = `ws://127.0.0.1:${h.agentPort}/agent/v1`;
    const headers = { authorization: `Bearer ${token}` };
    const ws = new WebSocket(url, [AGENT_SUBPROTOCOL], { headers });
    const received: string[] = [];
    ws.on("message", (data) => {
      received.push(String(data));
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    const lines = () => received.join("").split("\n").filter(Boolean);
    const welcomes = () => lines().filter((l) => l.includes('"t":"welcome"'));
    ws.send(JSON.stringify({ t: "control", leaf: LEAF_ID, protocol: "1" }) + "\n");

    ws.send(hello("sleeping"));
    ws.send(JSON.stringify({ t: "hibernate", id: "1" }) + "\n");
    await sleep(500);
    assert.deepEqual(welcomes(), [], "a hello with a state the protocol doesn't have was taken");
    assert.equal(ws.readyState, WebSocket.OPEN, "a bad line closed the connection");

    ws.send(hello("booting"));
    await until(
      async () => welcomes().length > 0,
      10_000,
      () => `no welcome; received ${received.join("")}`,
    );
    await sleep(300);
    assert.equal(welcomes().length, 1);
    assert.equal(ws.readyState, WebSocket.OPEN);

    ws.close();
  });
});
