import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { Channel } from "@glade/providers";

const MAX_LINE = 1024 * 1024;

export function readLine(s: Duplex, timeoutMs: number, max = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (err: Error | undefined, line?: string, rest?: Buffer) => {
      clearTimeout(timer);
      s.off("data", onData);
      s.off("close", onClose);
      s.off("error", onError);
      s.pause();
      if (rest?.length) {
        s.unshift(rest);
      }
      if (err) {
        reject(err);
      } else {
        resolve(line!);
      }
    };
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf(0x0a);
      if (i >= 0) {
        done(undefined, buf.subarray(0, i).toString("utf8"), buf.subarray(i + 1));
        return;
      }
      if (buf.length > max) {
        done(new Error("line too long"));
      }
    };
    const onClose = () => done(new Error("closed before a full line"));
    const onError = (e: Error) => done(e);
    const timer = setTimeout(() => done(new Error("timed out waiting for a line")), timeoutMs);

    s.on("data", onData);
    s.once("close", onClose);
    s.once("error", onError);
    s.resume();
  });
}

export function readJsonLines(s: Duplex, onLine: (msg: Record<string, unknown>) => void): void {
  let buf = "";
  const decoder = new StringDecoder("utf8");
  s.on("data", (d: Buffer | string) => {
    buf += typeof d === "string" ? d : decoder.write(d);
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) {
        continue;
      }

      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        s.destroy(new Error("control message isn't JSON"));
        return;
      }
      if (msg && typeof msg === "object" && !Array.isArray(msg)) {
        onLine(msg as Record<string, unknown>);
      }
    }
    if (buf.length > MAX_LINE) {
      s.destroy(new Error("control line too long"));
    }
  });
  s.resume();
}

export function channelDuplex(ch: Channel): Duplex {
  const d = Duplex.from({ readable: ch.readable as any, writable: ch.writable as any });
  d.once("close", () => ch.close());

  let ended = false;
  ch.readable.once("end", () => {
    ended = true;
  });
  ch.readable.once("close", () => {
    setImmediate(() => {
      if (!ended) {
        d.destroy();
      }
    });
  });
  return d;
}

/**
 * Give a plain stream the socket methods node:http and ws call on sockets, so it can carry an
 * HTTP request or a WebSocket (as `createConnection`'s result, or a server's "connection").
 */
export function socketLike<T extends Duplex>(s: T): T {
  const x = s as unknown as Record<string, unknown>;
  for (const fn of ["setTimeout", "setNoDelay", "setKeepAlive"]) {
    if (typeof x[fn] !== "function") {
      x[fn] = () => x;
    }
  }
  return s;
}
