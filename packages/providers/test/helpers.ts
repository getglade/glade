import assert from "node:assert/strict";
import type { Channel } from "../src/protocol.ts";

export async function echoProbe(ch: Channel): Promise<void> {
  const line = JSON.stringify({ t: "control", protocol: "1" }) + "\n";
  const got = new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      reject(new Error(`no echo; got ${JSON.stringify(buf)}`));
    }, 10_000);
    ch.readable.on("data", (b: Buffer | string) => {
      buf += b.toString();
      if (buf.includes("\n")) {
        clearTimeout(timer);
        resolve(buf);
      }
    });
    ch.readable.on("error", reject);
  });
  ch.writable.write(line);
  assert.equal(await got, line);
}
