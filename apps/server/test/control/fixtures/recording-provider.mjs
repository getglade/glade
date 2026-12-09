#!/usr/bin/env node
// A provider with no compute: it appends each lifecycle verb to <stateDir>/calls.log, and its
// start fails with the text of <stateDir>/fail-start while that file exists.
import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const SIZE = { cpu: 1, memoryMb: 1024, diskGb: 10 };

function reply(body, code = 0) {
  writeSync(1, JSON.stringify(body) + "\n");
  process.exit(code);
}

function fail(code, message) {
  reply({ error: { code, message, retryable: false } }, 1);
}

async function readRequest() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    if (chunk.includes(10)) {
      break;
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(text.split("\n")[0]);
}

const req = await readRequest();
const dir = req.config?.stateDir;

function record() {
  appendFileSync(join(dir, "calls.log"), `provider ${req.verb}\n`);
}

switch (req.verb) {
  case "info":
    reply({
      protocol: "1.0",
      name: "recording",
      version: "1.0.0",
      capabilities: {
        images: ["oci"],
        arch: ["arm64"],
        channel: "dial-home",
        sizes: [SIZE],
      },
      configSchema: {
        type: "object",
        properties: { stateDir: { type: "string" } },
        required: ["stateDir"],
      },
    });
    break;
  case "create":
    record();
    reply({ handle: { id: req.leafId }, size: SIZE });
    break;
  case "start": {
    record();
    const failure = join(dir, "fail-start");
    if (existsSync(failure)) {
      fail("no_capacity", readFileSync(failure, "utf8"));
    }
    reply({});
    break;
  }
  case "stop":
    record();
    reply({});
    break;
  case "destroy":
    record();
    reply({});
    break;
  case "status":
    reply({ status: "stopped" });
    break;
  default:
    fail("unknown_verb", `unknown verb ${req.verb}`);
}
