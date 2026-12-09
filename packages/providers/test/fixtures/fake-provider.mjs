#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const SIZE = { cpu: 1, memoryMb: 512, diskGb: 5 };

function reply(obj, code = 0) {
  writeSync(1, JSON.stringify(obj) + "\n");
  process.exit(code);
}
function fail(code, message, retryable = false) {
  reply({ error: { code, message, retryable } }, 1);
}

function readRequest() {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl < 0) {
        return;
      }
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      const req = JSON.parse(buf.subarray(0, nl).toString("utf8"));
      resolve({ req, rest: buf.subarray(nl + 1) });
    };
    const onEnd = () => {
      resolve({ req: JSON.parse(buf.toString("utf8")), rest: Buffer.alloc(0) });
    };
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
  });
}

const { req, rest } = await readRequest();
process.stderr.write(`fake-provider: ${req.verb}\n`);
if (req.protocol?.split(".")[0] !== "1") {
  fail("protocol_mismatch", `unknown protocol ${req.protocol}`);
}

const dir = req.config?.stateDir;
const file = dir && join(dir, "state.json");
const load = () => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
};
const save = (s) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(s));
};

switch (req.verb) {
  case "info":
    reply({
      protocol: "1.0",
      name: "fake",
      version: "0.0.0",
      capabilities: {
        images: ["oci"],
        arch: ["amd64", "arm64"],
        channel: "stdio",
        sizes: [SIZE],
      },
      configSchema: {
        type: "object",
        properties: { stateDir: { type: "string" } },
        required: ["stateDir"],
      },
    });
    break;
  case "create": {
    const s = load();
    s[req.leafId] ??= "stopped";
    save(s);
    reply({ handle: { leafId: req.leafId }, size: SIZE });
    break;
  }
  case "start": {
    const s = load();
    if (!s[req.handle.leafId]) {
      fail("not_found", "no such leaf");
    }
    s[req.handle.leafId] = "running";
    save(s);
    reply({});
    break;
  }
  case "stop": {
    const s = load();
    if (s[req.handle.leafId]) {
      s[req.handle.leafId] = "stopped";
    }
    save(s);
    reply({});
    break;
  }
  case "destroy": {
    const s = load();
    delete s[req.handle.leafId];
    save(s);
    reply({});
    break;
  }
  case "status":
    reply({ status: load()[req.handle.leafId] ?? "missing" });
    break;
  case "channel":
    if (load()[req.handle.leafId] !== "running") {
      fail("not_running", "leaf is not running");
    }
    writeSync(1, '{"ok":true}\n');
    if (rest.length) {
      process.stdout.write(rest);
    }
    process.stdin.pipe(process.stdout);
    break;
  default:
    fail("unknown_verb", `unknown verb ${req.verb}`);
}
