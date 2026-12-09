import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ExecutableProvider, type ExecutableProviderOptions } from "../src/executable.ts";
import { ProviderFailure } from "../src/protocol.ts";
import { fakeTime, pause, realTime, whileTimePasses } from "../../../tests/fake-time.ts";
import { assertProviderError } from "./contract.ts";

const dir = mkdtempSync(join(tmpdir(), "glade-exec-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function script(body: string): string {
  const path = join(dir, `p${n++}.sh`);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function provider(path: string, opts: Partial<ExecutableProviderOptions> = {}) {
  return new ExecutableProvider({ name: "test", path, env: process.env, ...opts });
}

const req = { handle: { id: "x" }, config: {} };

const AGENT_ENV = {
  GLADE_URL: "",
  GLADE_LEAF: "l",
  GLADE_TOKEN: "t",
  GLADE_REX_SOCKET: "/s",
  GLADE_CHANNEL: "stdio",
} as const;

async function failure(p: Promise<unknown>): Promise<ProviderFailure> {
  try {
    await p;
  } catch (e) {
    assertProviderError(e);
    assert.ok(e instanceof ProviderFailure);
    return e;
  }
  assert.fail("expected a failure");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

const INFO = (protocol: string) =>
  JSON.stringify({
    protocol,
    name: "s",
    version: "1",
    capabilities: {
      images: ["oci"],
      arch: ["arm64"],
      channel: "stdio",
      sizes: [{ cpu: 1, memoryMb: 1, diskGb: 1 }],
    },
    configSchema: {},
  });

describe("executable transport", () => {
  it("kills a hanging executable's whole process group at the verb timeout", async () => {
    const pids = join(dir, "hang.pids");
    const hang = script(`trap '' TERM\nsleep 1000 &\necho $$ $! > ${pids}\nwait`);
    const p = provider(hang);
    fakeTime();

    try {
      const refused = failure(p.status(req));
      while (!existsSync(pids)) {
        await pause(10);
      }

      const f = await whileTimePasses(refused, 10 * 60_000);
      assert.equal(f.code, "timeout");
      assert.equal(f.retryable, true);
    } finally {
      realTime();
    }

    const [leader, child] = readFileSync(pids, "utf8").trim().split(" ").map(Number) as [number, number];
    assert.ok(await gone(leader), "the executable is gone");
    assert.ok(await gone(child), "its child is gone");
    assert.ok(await gone(-leader), "its process group is gone");
  });

  it("kills what an executable leaves behind in its group once it exits", async () => {
    const pidFile = join(dir, "left.pid");
    const body = `cat >/dev/null\nsleep 1000 &\necho $! > ${pidFile}\necho '{"status":"stopped"}'`;
    const p = provider(script(body));
    const started = Date.now();
    assert.deepEqual(await p.status(req), { status: "stopped" });
    assert.ok(Date.now() - started < 3000, "didn't wait for the leftover child, which holds stdout open");
    assert.ok(await gone(Number(readFileSync(pidFile, "utf8"))));
  });

  it("runs the executable with only PATH, HOME and its listed secrets", async () => {
    process.env.DATABASE_URL = "postgres://marker";
    process.env.GLADE_TEST_SECRET = "s3cret";
    process.env.GLADE_TEST_UNLISTED = "unlisted";
    try {
      const dumpEnv = `cat >/dev/null\nprintf '{"status":"stopped","message":"%s"}' "$(env | base64 | tr -d '\\n')"`;
      const p = provider(script(dumpEnv), { secrets: ["GLADE_TEST_SECRET"] });

      const { message } = await p.status(req);
      const env = Buffer.from(message!, "base64").toString("utf8");
      assert.doesNotMatch(env, /DATABASE_URL|marker/);
      assert.doesNotMatch(env, /GLADE_TEST_UNLISTED/);
      assert.match(env, /^GLADE_TEST_SECRET=s3cret$/m);
      assert.match(env, /^PATH=/m);
      assert.match(env, /^HOME=/m);
      const names = env
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("=")[0]);
      const allowed = ["PATH", "HOME", "GLADE_TEST_SECRET", "PWD", "SHLVL", "_"];
      for (const k of names) {
        assert.ok(allowed.includes(k!), `unexpected ${k}`);
      }
    } finally {
      delete process.env.DATABASE_URL;
      delete process.env.GLADE_TEST_SECRET;
      delete process.env.GLADE_TEST_UNLISTED;
    }
  });

  it("refuses a listed secret that isn't set, and a relative path", () => {
    assert.throws(() => provider("/bin/true", { secrets: ["GLADE_TEST_NOT_SET"] }), /GLADE_TEST_NOT_SET/);
    assert.throws(() => provider("bin/provider"), /absolute/);
  });

  it("sends one JSON line with protocol and verb, then closes stdin", async () => {
    const out = join(dir, "req.json");
    const p = provider(script(`cat > ${out}\necho '{}'`));
    await p.stop({ handle: { id: "h1" }, config: { a: 1 } });
    const raw = readFileSync(out, "utf8");
    assert.ok(raw.endsWith("\n") && raw.indexOf("\n") === raw.length - 1, "exactly one line");
    assert.deepEqual(JSON.parse(raw), {
      protocol: "1.0",
      verb: "stop",
      handle: { id: "h1" },
      config: { a: 1 },
    });
  });

  it("sends the operator's config with info", async () => {
    const out = join(dir, "info-req.json");
    const p = provider(script(`cat > ${out}\necho '${INFO("1.0")}'`), { config: { channel: "stdio" } });
    await p.info();
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), {
      protocol: "1.0",
      verb: "info",
      config: { channel: "stdio" },
    });
  });

  it("accepts info from an older executable that still names persistentDisk", async () => {
    const older = JSON.parse(INFO("1.0"));
    older.capabilities.persistentDisk = true;
    const p = provider(script(`cat >/dev/null\necho '${JSON.stringify(older)}'`));
    const info = await p.info();
    assert.equal(info.name, "s");
    assert.equal("persistentDisk" in info.capabilities, false);
  });

  it("rejects a reply that isn't JSON, or is of the wrong shape", async () => {
    const notJson = provider(script(`cat >/dev/null\necho 'not json'`));
    assert.equal((await failure(notJson.status(req))).code, "bad_reply");

    const badStatus = provider(script(`cat >/dev/null\necho '{"status":"asleep"}'`));
    assert.equal((await failure(badStatus.status(req))).code, "bad_reply");

    const badStop = provider(script(`cat >/dev/null\necho '[]'`));
    assert.equal((await failure(badStop.stop(req))).code, "bad_reply");
  });

  it("refuses a provider whose protocol major isn't 1, and accepts a newer minor", async () => {
    const f = await failure(provider(script(`cat >/dev/null\necho '${INFO("2.0")}'`)).info());
    assert.equal(f.code, "protocol_mismatch");
    assert.equal(f.retryable, false);

    const notMajorMinor = provider(script(`cat >/dev/null\necho '${INFO("one")}'`));
    assert.equal((await failure(notMajorMinor.info())).code, "bad_reply");

    const newerMinor = provider(script(`cat >/dev/null\necho '${INFO("1.7")}'`));
    assert.equal((await newerMinor.info()).protocol, "1.7");
  });

  it("refuses a handle over 4 KB", async () => {
    const big = "x".repeat(4100);
    const reply = `{"handle":{"b":"${big}"},"size":{"cpu":1,"memoryMb":1,"diskGb":1}}`;
    const p = provider(script(`cat >/dev/null\necho '${reply}'`));
    const f = await failure(
      p.create({
        leafId: "l",
        image: { kind: "oci", ref: "r", arch: "arm64" },
        size: { cpu: 1, memoryMb: 1, diskGb: 1 },
        env: AGENT_ENV,
        config: {},
      }),
    );
    assert.equal(f.code, "bad_reply");
    assert.match(f.message, /4096/);
  });

  it("maps an error reply to a ProviderFailure, and a bare non-zero exit to provider_failed", async () => {
    const errorReply = `{"error":{"code":"quota","message":"no room","retryable":true}}`;
    const quota = provider(script(`cat >/dev/null\necho '${errorReply}'\nexit 3`));
    const f = await failure(quota.start({ ...req, env: AGENT_ENV }));
    assert.deepEqual([f.code, f.message, f.retryable], ["quota", "no room", true]);

    const g = await failure(provider(script(`cat >/dev/null\necho oops >&2\nexit 2`)).destroy(req));
    assert.equal(g.code, "provider_failed");

    const h = await failure(provider(join(dir, "does-not-exist")).destroy(req));
    assert.equal(h.code, "spawn_failed");
  });

  it("channel: bytes written right after the status line belong to the pipe", async () => {
    const p = provider(script(`head -n1 >/dev/null\nprintf '{"ok":true}\\nhello\\n'\nexec cat`));
    const ch = await p.channel(req);
    const first = await nextChunk(ch);
    assert.equal(first, "hello\n");
    await echoAfter(ch);
    ch.close();
  });

  it("channel: an error line (with or without its newline) is the failure", async () => {
    const errorLine = `{"error":{"code":"not_running","message":"m","retryable":false}}`;

    const withNewline = provider(script(`head -n1 >/dev/null\necho '${errorLine}'\nexit 1`));
    const e1 = await failure(withNewline.channel(req));
    assert.equal(e1.code, "not_running");

    const withoutNewline = provider(script(`head -n1 >/dev/null\nprintf '${errorLine}'\nexit 1`));
    const e2 = await failure(withoutNewline.channel(req));
    assert.equal(e2.code, "not_running");

    const neither = provider(script(`head -n1 >/dev/null\necho '{"ready":1}'\nexec cat`));
    const e3 = await failure(neither.channel(req));
    assert.equal(e3.code, "bad_reply");
  });

  it("channel: an executable that never writes its status line is given up on", async () => {
    const p = provider(script(`exec sleep 1000`));
    fakeTime();

    try {
      const f = await whileTimePasses(failure(p.channel(req)), 10 * 60_000);
      assert.equal(f.code, "timeout");
      assert.equal(f.retryable, true);
    } finally {
      realTime();
    }
  });

  it("channel: close kills the process group", async () => {
    const pidFile = join(dir, "chan.pid");
    const body = `echo $$ > ${pidFile}\nhead -n1 >/dev/null\necho '{"ok":true}'\ntrap '' TERM\nsleep 1000`;
    const p = provider(script(body));
    const ch = await p.channel(req);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(alive(pid));

    const ended = new Promise((r) => ch.readable.on("end", r));
    (ch.readable as NodeJS.ReadableStream).resume();
    ch.close();
    await ended;
    assert.ok(await gone(pid), "the channel process is gone");
    assert.ok(await gone(-pid), "its group is gone");
  });
});

type ExecChannel = Awaited<ReturnType<ExecutableProvider["channel"]>>;

function nextChunk(ch: ExecChannel): Promise<string> {
  return new Promise<string>((resolve) => {
    ch.readable.once("data", (b: Buffer) => {
      resolve(b.toString());
    });
  });
}

async function echoAfter(ch: ExecChannel) {
  const got = nextChunk(ch);
  ch.writable.write("ping\n");
  assert.equal(await got, "ping\n");
}
