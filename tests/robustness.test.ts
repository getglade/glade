import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { Harness } from "./harness.ts";

/** Writes a raw request and returns the status line, or "" when the server just closes. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let answer = "";
    socket.on("data", (d) => {
      answer += d;
    });
    socket.on("close", () => {
      resolve(answer.split("\r\n")[0] ?? "");
    });
    socket.on("error", () => {});
    socket.write(request);
  });
}

const UPGRADE =
  "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";

describe("requests that used to end the process", { concurrency: false }, () => {
  let h: Harness;

  before(async () => {
    h = await Harness.start();
  });
  after(async () => {
    await h?.stop();
  });

  it("a request target new URL() rejects, on the agent port and the API port", async () => {
    for (const target of ["//", "//a:b", "http://"]) {
      const upgrade = await rawRequest(h.agentPort, `GET ${target} HTTP/1.1\r\nHost: x\r\n${UPGRADE}\r\n`);
      assert.doesNotMatch(upgrade, /^HTTP\/1\.1 101/, target);
      const plain = await rawRequest(
        h.apiPort,
        `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      );
      assert.match(plain, /^HTTP\/1\.1 400/, target);
    }
    assert.equal(await h.dialAgent("still-here"), 401);
  });

  it("a connection reset while the gateway checks an agent's token", async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const socket = connect({ host: "127.0.0.1", port: h.agentPort });
        socket.on("error", () => {});
        socket.on("close", () => resolve());
        socket.write(
          `GET /agent/v1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer reset-${i}\r\n${UPGRADE}\r\n`,
          () => {
            socket.resetAndDestroy();
          },
        );
      });
    }
    assert.equal(await h.dialAgent("still-here"), 401);
  });
});
