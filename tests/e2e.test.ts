import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Harness, until, type TestKey } from "./harness.ts";
import {
  CONFIG_EXTENSIONS,
  containerState,
  containersOf,
  dockerHarness,
  inLeaf,
  stopAndCheck,
  useDocker,
} from "./docker-leaves.ts";

const IDLE_STOP_MS = 3_000;

useDocker();

/**
 * The server and the gateway run as two processes from a config file, as an install runs them:
 * each loads its own providers, and the server loads its extensions by path.
 */
describe("glade", { concurrency: false }, () => {
  let h: Harness;
  let alice: TestKey;
  let bob: TestKey;
  const startsOf = async (leafId: string) => {
    const events = await h.events();
    return events.filter((e) => e.type === "leaf.started" && e.leafId === leafId).length;
  };
  /** Connects as the key and lists its sessions, within the rex CLI's default timeout. */
  const connect = async (key: TestKey) => {
    const out = JSON.parse(await h.rexOk(["session", "list", "--json"], { key }));
    return out.sessions.map((s: { label: string }) => s.label).sort();
  };
  const keyLeaves = (key: TestKey) => h.store.leavesOf(key.fingerprint);
  /** Waits for the e2e extension's session.create handler to have seen this caller and label. */
  const sawSessionCreate = (caller: string, label: string) => {
    return h.waitForLog({ logger: "glade.ext.e2e", message: "Saw session.create", caller, label });
  };

  before(async () => {
    h = await dockerHarness("dial-home", {
      processes: { extensions: CONFIG_EXTENSIONS },
      idle: { stopMs: IDLE_STOP_MS },
    });
    alice = await h.key("alice");
    bob = await h.key("bob");
  });
  after(async () => {
    if (!h) {
      return;
    }
    await stopAndCheck(h);
  });

  it("a new key connects as its own owner, with no leaves and no sessions", async () => {
    assert.deepEqual(await connect(alice), []);
    assert.deepEqual(await keyLeaves(alice), []);
  });

  it("creates a leaf per new session, through session.create, with a working shell", async () => {
    const created = JSON.parse(await h.rexOk(["new", "first", "--json"], { key: alice, timeoutMs: 120_000 }));
    assert.match(created.session_id, /^session:/);
    await sawSessionCreate(alice.fingerprint, "first");

    const [leaf] = await keyLeaves(alice);
    assert.equal(leaf?.owner, alice.fingerprint);
    assert.equal((await h.store.session(created.session_id))?.leafId, leaf!.id);
    assert.equal(await startsOf(leaf!.id), 1);
    assert.equal((await containerState(leaf!.id)).Status, "running");

    await h.type(alice, "first", "echo marker-$((6*7))\r");
    await h.waitForScreen(alice, "first", /marker-42/);

    await h.rexOk(["new", "second", "--json"], { key: alice, timeoutMs: 120_000 });
    assert.deepEqual(await h.labels(alice), ["first", "second"]);
    assert.equal((await keyLeaves(alice)).length, 2);

    const types = (await h.events()).map((e) => e.type);
    for (const t of ["leaf.created", "leaf.started", "session.created"]) {
      assert.ok(types.includes(t), `no ${t} event`);
    }
  });

  it("a key sees only its own sessions, and reaches only its own leaves from inside one", async () => {
    assert.deepEqual(await connect(bob), []);
    await h.rexOk(["new", "mine", "--json"], { key: bob, timeoutMs: 120_000 });
    assert.deepEqual(await h.labels(bob), ["mine"]);
    assert.deepEqual(await h.labels(alice), ["first", "second"]);

    const [bobLeaf] = await keyLeaves(bob);
    const whoami = await inLeaf(bobLeaf!.id, ["glade", "whoami"], { user: "root" });
    assert.equal(whoami.code, 0, whoami.stderr);
    assert.equal(whoami.stdout, `leaf   ${bobLeaf!.name} (${bobLeaf!.id})\nowner  ${bob.fingerprint}\n`);
    const ls = await inLeaf(bobLeaf!.id, ["glade", "--json", "ls"], { user: "root" });
    assert.equal(ls.code, 0, ls.stderr);
    const listed = JSON.parse(ls.stdout) as { id: string }[];
    assert.deepEqual(
      listed.map((l) => l.id),
      [bobLeaf!.id],
    );

    await h.rexOk(["kill", "mine"], { key: bob });
  });

  it("stores the label Rex picks for an unlabeled session, and follows renames", async () => {
    const created = JSON.parse(await h.rexOk(["new", "--json"], { key: alice }));
    const listed = async () => {
      const out = JSON.parse(await h.rexOk(["session", "list", "--json"], { key: alice }));
      const sessions = out.sessions as { session_id: string; label: string }[];
      return sessions.find((s) => s.session_id === created.session_id)?.label;
    };

    const picked = await listed();
    assert.ok(picked, "an unlabeled session got an empty label");
    await h.rexOk(["session", "rename", picked, "renamed"], { key: alice });
    assert.equal(await listed(), "renamed");
    await h.rexOk(["kill", "renamed"], { key: alice });
  });

  it("stops idle leaves, lists without waking them, and wakes them with files kept", async () => {
    await h.type(alice, "first", "echo kept > note-$PPID.txt; echo saved\r");
    await h.waitForScreen(alice, "first", "saved");
    const first = (await h.store.sessionsOf(alice.fingerprint)).find((s) => s.label === "first")!;

    await until(
      async () => (await h.store.leaf(first.leafId))?.state === "stopped",
      IDLE_STOP_MS + 30_000,
      () => "never stopped",
    );
    const stopped = (await h.events()).filter((e) => e.type === "leaf.stopped" && e.leafId === first.leafId);
    assert.equal(stopped.at(-1)?.data.reason, "idle");

    const starts = await startsOf(first.leafId);
    await h.labels(alice);
    assert.equal(await startsOf(first.leafId), starts, "listing sessions woke a leaf");
    assert.equal((await containerState(first.leafId)).Status, "exited");

    await h.type(alice, "first", "cat note-*.txt\r");
    await h.waitForScreen(alice, "first", /cat note-\*\.txt\s*kept/, 60_000);
    assert.equal(await startsOf(first.leafId), starts + 1);
  });

  it("stops the leaf when its last session is killed, and keeps it", async () => {
    const second = (await h.store.sessionsOf(alice.fingerprint)).find((s) => s.label === "second")!;
    const out = await h.rexOk(["kill", "second"], { key: alice });
    assert.deepEqual(await h.labels(alice), ["first"], `rex kill said: ${out}`);
    await until(
      async () => (await h.store.leaf(second.leafId))?.state === "stopped",
      30_000,
      () => "the leaf never stopped",
    );
    const events = await h.events();
    const stopped = events.filter((e) => e.type === "leaf.stopped" && e.leafId === second.leafId);
    assert.equal(stopped.at(-1)?.data.reason, "idle");
    assert.ok(!events.some((e) => e.type === "leaf.destroyed" && e.leafId === second.leafId));
    assert.equal(containersOf(new Set([second.leafId])).length, 1, "the leaf's container was removed");
  });
});
