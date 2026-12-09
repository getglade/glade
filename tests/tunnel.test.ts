import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asOwner, Harness, until, type TestKey } from "./harness.ts";
import {
  agentEnv,
  container,
  containerState,
  docker,
  dockerHarness,
  startsSeen,
  stopAndCheck,
  useDocker,
  hookRuns,
} from "./docker-leaves.ts";

useDocker();

async function eventsOf(h: Harness, leafId: string, from = 0): Promise<string[]> {
  const all = await h.events();
  const mine = all.slice(from).filter((e) => e.leafId === leafId);
  return mine.map((e) => {
    const reason = e.data.reason;
    return reason ? `${e.type}:${reason}` : e.type;
  });
}

for (const channel of ["dial-home", "stdio"] as const) {
  describe(`the tunnel (${channel})`, { concurrency: false }, () => {
    let h: Harness;
    let alice: TestKey;
    let one: string;

    before(async () => {
      h = await dockerHarness(channel, { agent: { activityIntervalS: 1 } });
      alice = await h.key("alice");
    });
    after(async () => {
      if (!h) {
        return;
      }
      await stopAndCheck(h);
    });

    it("creates a leaf, starts it, and counts it running when the agent says ready", async () => {
      const leaves = h.control.leaves;
      const leaf = await leaves.create(asOwner(alice), { name: "one" });
      one = leaf.id;
      assert.equal(leaf.state, "creating");
      assert.equal(leaf.rexSocket, "/run/glade/rex.sock");

      await until(
        async () => (await h.store.leaf(one))?.state === "stopped",
        120_000,
        () => "the leaf was never made",
      );

      const started = await leaves.start(asOwner(alice), one);
      assert.equal(started.state, "running");
      assert.equal((await containerState(one)).Status, "running");

      const env = await agentEnv(one);
      assert.equal(env.GLADE_CHANNEL, channel);
      assert.equal(env.GLADE_LEAF, one);
      assert.equal(env.GLADE_REX_SOCKET, "/run/glade/rex.sock");
      const stored = await h.store.leaf(one);
      assert.match(stored?.tokenHash ?? "", /^[0-9a-f]{64}$/);
      assert.notEqual(stored?.tokenHash, env.GLADE_TOKEN, "the store keeps only the token's hash");

      assert.deepEqual(await eventsOf(h, one), ["leaf.created", "leaf.started"]);
    });

    it("carries data streams (rex cp) through the tunnel, both ways, and none of a session's bytes reach the server", async () => {
      const nonce = randomBytes(6).toString("hex");
      const typed = `typed-${nonce}`;
      const computed = `computed-${nonce}-42`;
      await h.rexOk(["new", "work", "--json"], { key: alice, timeoutMs: 120_000 });
      await h.type(alice, "work", `echo ${typed} computed-${nonce}-$((6*7))\r`);
      await h.waitForScreen(alice, "work", computed);

      const marker = `copied-${nonce}`;
      const data = Buffer.concat([Buffer.from(marker), randomBytes(256 * 1024)]);
      const src = join(h.dir, "up.bin");
      writeFileSync(src, data);
      await h.rexOk(["cp", "-s", "work", src, ":up.bin"], { key: alice });

      await h.type(alice, "work", "wc -c < up.bin\r");
      await h.waitForScreen(alice, "work", String(data.length));

      const back = join(h.dir, "back.bin");
      await h.rexOk(["cp", "-s", "work", ":up.bin", back], { key: alice });
      assert.ok(readFileSync(back).equals(data), "the file came back different");

      const carried = h.serverTap.text();
      assert.ok(carried.includes('"sessions.record"'), "the tap didn't see the gateway's calls");
      assert.ok(carried.includes('"work"'), "the tap didn't see the session's label");
      for (const secret of [typed, computed, marker]) {
        assert.ok(!carried.includes(secret), `the server's sockets carried ${secret}`);
      }
    });

    it("wakes a leaf whose compute died for the next keystroke, with its session there again", async () => {
      await h.rexOk(["new", "gone", "--json"], { key: alice, timeoutMs: 120_000 });
      const session = (await h.store.sessionsOf(alice.fingerprint)).find((s) => s.label === "gone")!;
      const leafId = session.leafId;
      const tokenBefore = (await h.store.leaf(leafId))!.tokenHash;

      await docker.must(["kill", container(leafId)]);
      await until(
        async () => (await containerState(leafId)).Status === "exited",
        10_000,
        () => "the container never died",
      );
      assert.equal((await h.store.leaf(leafId))?.state, "running");

      const events = (await h.events()).length;
      await h.type(alice, "gone", "echo back-$((7*6))\r");
      await h.waitForScreen(alice, "gone", "back-42");

      assert.deepEqual(await eventsOf(h, leafId, events), ["leaf.stopped:reconciled", "leaf.started"]);
      const after = await h.store.leaf(leafId);
      assert.equal(after?.state, "running");
      assert.notEqual(after?.tokenHash, tokenBefore, "the restart issued a fresh token");
      assert.equal((await containerState(leafId)).Status, "running");
      assert.equal(startsSeen(h, leafId).at(-1), "wake", "leaf.start handlers run for the wake");
    });
  });

  describe(`reconciliation after a gateway restart (${channel})`, { concurrency: false }, () => {
    const STOP_MS = 8_000;
    let h: Harness;

    before(async () => {
      h = await dockerHarness(channel, { idle: { stopMs: STOP_MS } });
    });
    after(async () => {
      if (!h) {
        return;
      }
      await stopAndCheck(h);
    });

    it("corrects stored state and resumes idle stop", async () => {
      const dave = await h.key("dave");
      const a = await h.control.leaves.create(asOwner(dave), { name: "a" });
      const b = await h.control.leaves.create(asOwner(dave), { name: "b" });
      await h.control.leaves.start(asOwner(dave), a.id);
      await h.control.leaves.start(asOwner(dave), b.id);

      await h.stopServices();
      await docker.must(["kill", container(b.id)]);
      const hooksFrom = h.log.length;
      await h.startServices();

      assert.equal((await h.store.leaf(b.id))?.state, "stopped");
      assert.deepEqual((await eventsOf(h, b.id)).slice(-1), ["leaf.stopped:reconciled"]);

      assert.equal((await h.store.leaf(a.id))?.state, "running");
      await until(
        async () => (await h.store.leaf(a.id))?.state === "stopped",
        STOP_MS + 40_000,
        () => "leaf a was never idle-stopped",
      );
      const aStops = (await eventsOf(h, a.id)).filter((e) => e.startsWith("leaf.stopped"));
      assert.deepEqual(aStops, ["leaf.stopped:idle"]);
      assert.equal((await containerState(a.id)).Status, "exited");
      const stopHooks = hookRuns(h, a.id, hooksFrom).filter((r) => r.phase === "stop");
      assert.equal(stopHooks.length, 1, "the restarted gateway didn't reach a's agent to stop it");
    });
  });
}
