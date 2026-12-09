import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { defineExtension } from "@glade/core";
import { createExtensionHost } from "../apps/server/src/extensions/host.ts";
import { INTERNAL_PATH, INTERNAL_SUBPROTOCOL } from "@glade/protocol/internal";
import { Harness, type TestKey } from "./harness.ts";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * A config whose server() and gateway() each leave a mark in `marks` when called, and return a
 * short internal token, so the app refuses to start right after reading its settings. The server's
 * settings name an extension, which a config never imports.
 */
function refusingConfig(marks: string): string {
  const extension = join(ROOT, "tests/fixtures/e2e-extension.ts");
  const providers = [{ name: "mac", provider: "/opt/glade/provider" }];
  const server = {
    internalToken: "short",
    databaseUrl: "postgres://127.0.0.1:9/none",
    providers,
    extensions: [extension],
  };
  const gateway = { internalToken: "short", providers };
  return [
    'import { writeFileSync } from "node:fs";',
    "export default {",
    "  server: async () => {",
    `    writeFileSync(${JSON.stringify(join(marks, "server"))}, "");`,
    `    return ${JSON.stringify(server)};`,
    "  },",
    "  gateway: async () => {",
    `    writeFileSync(${JSON.stringify(join(marks, "gateway"))}, "");`,
    `    return ${JSON.stringify(gateway)};`,
    "  },",
    "};",
    "",
  ].join("\n");
}

interface AppRun {
  /** The URL of every module the app loaded. */
  modules: string[];
  /** Which of server() and gateway() the app called. */
  called: string[];
  stderr: string;
}

/** Runs an app up to its refusal to start: it reads its settings, then exits over the short token. */
function runUntilRefused(app: "server" | "gateway"): AppRun {
  const dir = mkdtempSync("/tmp/rsv-imports-");
  const out = join(dir, "imports.json");
  const marks = join(dir, "marks");
  mkdirSync(marks);
  const config = join(dir, "glade.config.mjs");
  writeFileSync(config, refusingConfig(marks));
  try {
    const recorder = join(ROOT, "tests/fixtures/record-imports.mjs");
    const main = join(ROOT, "apps", app, "src/main.ts");
    const env = { PATH: process.env.PATH, RECORD_IMPORTS_TO: out, GLADE_CONFIG: config, LOG_FORMAT: "json" };
    const r = spawnSync(process.execPath, ["--import", recorder, main], { env, encoding: "utf8" });
    assert.notEqual(r.status, 0, `the ${app} started with a short internal token`);
    const modules = JSON.parse(readFileSync(out, "utf8"));
    return { modules, called: readdirSync(marks).sort(), stderr: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function loading(modules: string[], part: string): string[] {
  return modules.filter((url) => url.includes(part));
}

describe("what each process loads", () => {
  it("the gateway calls only gateway(), and loads no database, extension, API or image code", () => {
    const { modules, called, stderr } = runUntilRefused("gateway");
    assert.deepEqual(called, ["gateway"]);
    assert.match(stderr, /gateway\(\)\.internalToken in .* must be at least 32 characters/);
    assert.ok(
      loading(modules, "/apps/gateway/src/gateway.ts").length > 0,
      "the recorder saw no gateway code",
    );
    assert.ok(loading(modules, "/apps/gateway/src/ssh.ts").length > 0, "the recorder saw no SSH code");

    for (const part of [
      "/apps/server/",
      "/packages/core/",
      "/examples/extensions/",
      "/node_modules/pg/",
      "/node_modules/drizzle-orm/",
      "/node_modules/better-auth/",
    ]) {
      assert.deepEqual(loading(modules, part), [], `the gateway loads ${part}`);
    }
  });

  it("the server calls only server(), and loads no SSH or gateway code", () => {
    const { modules, called, stderr } = runUntilRefused("server");
    assert.deepEqual(called, ["server"]);
    assert.match(stderr, /server\(\)\.internalToken in .* must be at least 32 characters/);
    assert.ok(loading(modules, "/apps/server/src/control/").length > 0, "the recorder saw no server code");

    for (const part of ["/apps/gateway/", "/node_modules/ssh2/"]) {
      assert.deepEqual(loading(modules, part), [], `the server loads ${part}`);
    }
  });
});

describe("the internal API", () => {
  let h: Harness;

  before(async () => {
    h = await Harness.start({ noAutostart: true });
  });
  after(async () => {
    await h?.stop();
  });

  /** The status the internal API answers a gateway's connection with, 101 when it takes it. */
  const connectWith = (headers: Record<string, string>): Promise<number> => {
    const url = `ws://127.0.0.1:${h.internalPort}${INTERNAL_PATH}`;
    return new Promise((resolve) => {
      const ws = new WebSocket(url, [INTERNAL_SUBPROTOCOL], { headers });
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
      ws.once("error", () => {});
    });
  };

  it("refuses a gateway with no token or the wrong one, and takes one with the right token", async () => {
    const gatewayId = { "x-glade-gateway": "gw_test" };
    assert.equal(await connectWith(gatewayId), 401);
    assert.equal(await connectWith({ ...gatewayId, authorization: `Bearer ${"0".repeat(64)}` }), 401);
    assert.equal(await connectWith({ ...gatewayId, authorization: h.internalToken }), 401);
    assert.equal(await connectWith({ ...gatewayId, authorization: `Bearer ${h.internalToken}` }), 101);
  });
});

describe("who a key is, as the gateway remembers it", { concurrency: false }, () => {
  let h: Harness;
  let member: TestKey;
  const connects: string[] = [];

  before(async () => {
    const counting = defineExtension("counting", (g) => {
      g.on("caller.connect", async (c) => {
        connects.push(c.input.principal.owner);
      });
    });
    h = await Harness.start({
      noAutostart: true,
      extensions: async ({ store }) => {
        return createExtensionHost({ db: store.db, extensions: [counting], publicUrl: "http://127.0.0.1:9" });
      },
    });
    member = await h.key("member");
  });
  after(async () => {
    await h?.stop();
  });

  it("runs caller.connect at the server for every connection, with the key as the owner", async () => {
    await h.rexOk(["session", "list", "--json"], { key: member });
    await h.rexOk(["session", "list", "--json"], { key: member });
    assert.deepEqual(connects, [member.fingerprint, member.fingerprint]);
  });
});
