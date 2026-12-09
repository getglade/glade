import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  MAX_HANDLE_BYTES,
  checkCreateReply,
  checkInfo,
  checkStatusReply,
  handleBytes,
} from "../src/executable/validate.ts";
import type {
  AgentEnv,
  Channel,
  Handle,
  ImageArtifact,
  LeafStatus,
  ProviderInfo,
  ProviderV1,
  Size,
} from "../src/protocol.ts";

export interface ContractOptions {
  name: string;
  image: ImageArtifact;
  size?: Size;
  config?: Record<string, unknown>;
  settleMs?: number;
  testTimeoutMs?: number;
  createdStatus?: LeafStatus[];
  probeChannel?: (ch: Channel) => Promise<void>;
  afterStart?: (ctx: { handle: Handle; env: AgentEnv; leafId: string }) => Promise<void>;
}

function agentEnv(leafId: string, channel: AgentEnv["GLADE_CHANNEL"]): AgentEnv {
  return {
    GLADE_URL: "https://glade.invalid",
    GLADE_LEAF: leafId,
    GLADE_TOKEN: randomBytes(24).toString("base64url"),
    GLADE_REX_SOCKET: "/run/glade/rex.sock",
    GLADE_CHANNEL: channel,
  };
}

export function assertProviderError(e: unknown, code?: string): void {
  assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
  const f = e as Error & { code?: unknown; retryable?: unknown };
  assert.equal(typeof f.code, "string", "error has a string code");
  assert.ok((f.code as string).length > 0, "error code is not empty");
  assert.equal(typeof f.message, "string", "error has a string message");
  assert.equal(typeof f.retryable, "boolean", "error has a boolean retryable");
  if (code) {
    assert.equal(f.code, code);
  }
}

async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  assert.ok(caught !== undefined, `expected failure with code ${code}, but it succeeded`);
  assertProviderError(caught, code);
}

export function runProviderContract(
  makeProvider: () => ProviderV1 | Promise<ProviderV1>,
  opts: ContractOptions,
): void {
  const config = opts.config ?? {};
  const settleMs = opts.settleMs ?? 30_000;
  const t = { timeout: opts.testTimeoutMs ?? 120_000 };
  const suffix = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const leafA = `ct-a-${suffix}`;
  const leafB = `ct-b-${suffix}`;
  const created: Handle[] = [];

  let p: ProviderV1;
  let info: ProviderInfo;
  let size: Size;
  let handle: Handle;
  let env: AgentEnv;

  const status = async () => checkStatusReply(await p.status({ handle, config })).status;
  const waitFor = async (want: LeafStatus, pass: LeafStatus[]) => {
    const deadline = Date.now() + settleMs;
    for (;;) {
      const s = await status();
      if (s === want) {
        return;
      }
      assert.ok(pass.includes(s), `waiting for ${want}, status was ${s}`);
      assert.ok(Date.now() < deadline, `status still ${s} after ${settleMs} ms, waiting for ${want}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  const stdio = () => info.capabilities.channel === "stdio";

  describe(`provider contract: ${opts.name}`, () => {
    before(async () => {
      p = await makeProvider();
    });

    after(async () => {
      for (const h of created) {
        await p?.destroy({ handle: h, config }).catch(() => {});
      }
    });

    it("info has the v1 shape", t, async () => {
      info = checkInfo(await p.info());
      assert.equal(info.protocol.split(".")[0], "1");
      if (info.capabilities.channel === "stdio") {
        assert.equal(typeof p.channel, "function", "stdio providers implement channel");
      }
      assert.ok(
        info.capabilities.images.includes(opts.image.kind),
        `provider takes ${opts.image.kind} images`,
      );
      assert.ok(info.capabilities.arch.includes(opts.image.arch), `provider runs ${opts.image.arch}`);
      size = opts.size ?? info.capabilities.sizes[0]!;
    });

    it("create is idempotent per leafId", t, async () => {
      env = agentEnv(leafA, info.capabilities.channel);
      const req = { leafId: leafA, image: opts.image, size, env, config };
      const first = checkCreateReply(await p.create(req));
      created.push(first.handle);
      const second = checkCreateReply(await p.create(req));
      created.push(second.handle);
      assert.deepEqual(
        second.handle,
        first.handle,
        "a second create for the same leafId returns the same handle",
      );
      handle = first.handle;

      for (const k of ["cpu", "memoryMb", "diskGb"] as const) {
        assert.ok(
          first.size[k] >= size[k],
          `chosen ${k} ${first.size[k]} is at least the requested ${size[k]}`,
        );
      }
    });

    it("handles fit in 4 KB and differ per leaf", t, async () => {
      assert.ok(handleBytes(handle) <= MAX_HANDLE_BYTES);
      const otherEnv = agentEnv(leafB, info.capabilities.channel);
      const other = checkCreateReply(
        await p.create({ leafId: leafB, image: opts.image, size, env: otherEnv, config }),
      );
      created.push(other.handle);
      assert.notDeepEqual(other.handle, handle);

      await p.destroy({ handle: other.handle, config });
      const otherStatus = checkStatusReply(await p.status({ handle: other.handle, config })).status;
      assert.equal(otherStatus, "missing");
      assert.notEqual(await status(), "missing", "the other leaf's destroy left this one alone");
    });

    it("create does not start the compute, and status is read-only", t, async () => {
      const allowed = opts.createdStatus ?? ["stopped"];
      const s = await status();
      assert.ok(allowed.includes(s), `status after create is ${s}, expected one of ${allowed.join(", ")}`);
      for (let i = 0; i < 3; i++) {
        assert.equal(await status(), s);
      }
    });

    it("channel fails with not_running while stopped, and does not start the leaf", t, async (tc) => {
      if (!stdio()) {
        return tc.skip("dial-home provider");
      }
      await rejects(p.channel!({ handle, config }), "not_running");
      await new Promise((r) => setTimeout(r, 500));
      const s = await status();
      assert.ok(s === "stopped", `status after a refused channel is ${s}`);
    });

    it("start is idempotent and the leaf comes up", t, async () => {
      await p.start({ handle, env, config });
      env = { ...env, GLADE_TOKEN: randomBytes(24).toString("base64url") };
      await p.start({ handle, env, config });
      await waitFor("running", ["starting", "stopped"]);
      await p.start({ handle, env, config });
      assert.equal(await status(), "running");
      await opts.afterStart?.({ handle, env, leafId: leafA });
    });

    it("channel opens a byte pipe while running", t, async (tc) => {
      if (!stdio()) {
        return tc.skip("dial-home provider");
      }
      const ch = await p.channel!({ handle, config });
      try {
        await opts.probeChannel?.(ch);
      } finally {
        ch.close();
      }
      assert.equal(await status(), "running", "closing a channel leaves the leaf running");
    });

    it("stop is idempotent and status stays stopped", t, async () => {
      await p.stop({ handle, config });
      await p.stop({ handle, config });
      await waitFor("stopped", ["running", "starting"]);
      await p.stop({ handle, config });
      for (let i = 0; i < 3; i++) {
        assert.equal(await status(), "stopped");
      }
    });

    it("channel after stop fails with not_running and leaves it stopped", t, async (tc) => {
      if (!stdio()) {
        return tc.skip("dial-home provider");
      }
      await rejects(p.channel!({ handle, config }), "not_running");
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await status(), "stopped");
    });

    it("destroy is idempotent and status is missing after it", t, async () => {
      await p.destroy({ handle, config });
      await p.destroy({ handle, config });
      assert.equal(await status(), "missing");
      await p.destroy({ handle, config });
      assert.equal(await status(), "missing");
    });

    it("channel on a destroyed leaf fails with a well-formed error", t, async (tc) => {
      if (!stdio()) {
        return tc.skip("dial-home provider");
      }
      let caught: unknown;
      await p.channel!({ handle, config }).then(
        (ch) => ch.close(),
        (e) => {
          caught = e;
        },
      );
      assert.ok(caught, "channel on a destroyed leaf must fail");
      assertProviderError(caught);
    });
  });
}
