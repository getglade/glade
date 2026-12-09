import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Denied, type Principal } from "@glade/core";
import { createExtensionHost } from "../../../../apps/server/src/extensions/host.ts";
import { FAILS_ONCE, startHarness, type Harness } from "../../../../apps/server/test/api/harness.ts";
import { waitFor } from "../../../../apps/server/test/extensions/helpers.ts";
import welcome from "../index.ts";

type KeyCaller = Extract<Principal, { kind: "owner" }>;

const SIGN_IN_FIRST = 'Sign in first: open the "Welcome to Glade" session on this host.';
const dir = mkdtempSync(join(tmpdir(), "glade-welcome-test-"));
const CONFIG = {
  image: "registry.test/welcome:1",
  provider: "fake",
  size: { cpu: 1, memoryMb: 512 },
  database: join(dir, "users.sqlite"),
};

let h: Harness;

before(async () => {
  h = await startHarness({ extensions: () => [{ module: welcome, config: CONFIG }] });
});

after(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

function newKey(on: Harness = h): KeyCaller {
  return { kind: "owner", owner: on.owner().id };
}

function connect(on: Harness, principal: KeyCaller): Promise<string> {
  return on.extensions.run("caller.connect", { principal }, async () => "connected");
}

function signIn(key: KeyCaller, username: string, password: string) {
  return h.call("POST", "/v1/x/welcome/sign-in", { as: key.owner, body: { username, password } });
}

async function onlyLeaf(on: Harness, key: KeyCaller) {
  const leaves = await on.leaves.list(key);
  assert.equal(leaves.length, 1);
  return leaves[0]!;
}

function made(on: Harness, key: KeyCaller, leafId: string): Promise<void> {
  return waitFor(
    async () => (await on.leaves.get(key, leafId)).state === "stopped",
    5_000,
    "the leaf to be made",
  );
}

const denied = (error: unknown) => error instanceof Denied && error.message === SIGN_IN_FIRST;

describe("a key that hasn't signed in", () => {
  test("connecting twice at once gets one leaf with the configured image, provider and size, and one session", async () => {
    const kim = newKey();

    const both = await Promise.all([connect(h, kim), connect(h, kim)]);

    assert.deepEqual(both, ["connected", "connected"]);
    const leaf = await onlyLeaf(h, kim);
    assert.equal(leaf.name, "welcome");
    assert.equal(leaf.provider, "fake");
    assert.deepEqual([leaf.size.cpu, leaf.size.memoryMb], [1, 512]);
    const images = await h.images.bySource(null, CONFIG.image);
    assert.deepEqual(
      images.map((image) => image.id),
      [leaf.imageId],
    );
    const sessions = await h.leaves.sessions(kim, leaf.id);
    assert.deepEqual(
      sessions.map((session) => [session.label, session.waiting]),
      [["Welcome to Glade", true]],
    );
    await made(h, kim, leaf.id);
  });

  test("can open no session and create no leaf, not even one named like the welcome leaf", async () => {
    const kim = newKey();

    const session = h.extensions.run("session.create", { principal: kim }, async () => "opened");
    await assert.rejects(session, denied);
    await assert.rejects(h.leaves.create(kim, { name: "dev" }), denied);
    await assert.rejects(h.leaves.create(kim, { name: "welcome" }), denied);
    const names = (await h.leaves.list(kim)).map((l) => l.name);
    assert.deepEqual(names, ["welcome"], "only the welcome leaf the refused session brought");

    const overApi = await h.call("POST", "/v1/leaves", { as: kim.owner, body: { name: "dev" } });
    assert.equal(overApi.status, 403);
    assert.deepEqual(overApi.body.error, { code: "denied", message: SIGN_IN_FIRST });
  });

  test("that closed its welcome session gets it back when it asks for a new session, which is still refused", async () => {
    const kim = newKey();
    await connect(h, kim);
    const closed = await onlyLeaf(h, kim);
    await made(h, kim, closed.id);
    await h.leaves.destroy(kim, closed.id);

    const session = h.extensions.run("session.create", { principal: kim }, async () => "opened");
    await assert.rejects(session, denied);

    const leaf = await onlyLeaf(h, kim);
    assert.notEqual(leaf.id, closed.id);
    assert.equal(leaf.name, "welcome");
    const sessions = await h.leaves.sessions(kim, leaf.id);
    assert.deepEqual(
      sessions.map((s) => s.label),
      ["Welcome to Glade"],
    );
    await made(h, kim, leaf.id);
  });

  test("a welcome leaf that couldn't be made (its image didn't build) is made again, which tries the build again", async () => {
    const config = { image: `${FAILS_ONCE}welcome:1`, database: join(dir, "fails-once.sqlite") };
    const other = await startHarness({ extensions: () => [{ module: welcome, config }] });
    try {
      const kim = newKey(other);
      await connect(other, kim);
      const failed = await onlyLeaf(other, kim);
      await waitFor(
        async () => (await other.leaves.get(kim, failed.id)).state === "error",
        5_000,
        "the build to fail",
      );

      await connect(other, kim);

      const leaf = await onlyLeaf(other, kim);
      assert.notEqual(leaf.id, failed.id);
      const sessions = await other.leaves.sessions(kim, leaf.id);
      assert.deepEqual(
        sessions.map((session) => session.waiting),
        [true],
      );
      await made(other, kim, leaf.id);
    } finally {
      await other.close();
    }
  });
});

describe("signing in", () => {
  test("a new username makes an account; the key can then create leaves and open sessions, and connects to no welcome leaf", async () => {
    const kim = newKey();
    const before = await h.call("GET", "/v1/x/welcome/status", { as: kim.owner });
    assert.deepEqual(before.body, { fingerprint: kim.owner, username: null });

    const created = await signIn(kim, " Kim ", "correct horse");
    assert.equal(created.status, 200);
    assert.deepEqual(created.body, { username: "kim", created: true });

    const status = await h.call("GET", "/v1/x/welcome/status", { as: kim.owner });
    assert.deepEqual(status.body, { fingerprint: kim.owner, username: "kim" });
    const opened = await h.extensions.run("session.create", { principal: kim }, async () => "opened");
    assert.equal(opened, "opened");
    const leaf = await h.leaves.create(kim, { name: "dev" });
    await made(h, kim, leaf.id);

    await connect(h, kim);
    const names = (await h.leaves.list(kim)).map((l) => l.name);
    assert.deepEqual(names, ["dev"]);
  });

  test("a second key signs in to the account with its password, and is refused with another", async () => {
    const first = newKey();
    const second = newKey();
    assert.equal((await signIn(first, "ada", "lovelace-1815")).body.created, true);

    const wrong = await signIn(second, "ada", "not-the-password");
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, "wrong_password");
    await assert.rejects(h.leaves.create(second, { name: "dev" }), denied);

    const right = await signIn(second, "ada", "lovelace-1815");
    assert.deepEqual(right.body, { username: "ada", created: false });
    const leaf = await h.leaves.create(second, { name: "dev" });
    await made(h, second, leaf.id);
    assert.deepEqual(await h.leaves.list(first), [], "each key has its own leaves");
  });

  test("refuses a username or a password it can't use, and the operator", async () => {
    const kim = newKey();

    const badName = await signIn(kim, "no spaces", "long enough");
    assert.equal(badName.status, 400);
    const shortPassword = await signIn(kim, "kim2", "short");
    assert.equal(shortPassword.status, 400);
    assert.match(shortPassword.body.error.message, /at least 8 characters/);

    const operator = await h.call("POST", "/v1/x/welcome/sign-in", {
      body: { username: "root", password: "long enough" },
    });
    assert.equal(operator.status, 403);
    assert.equal(operator.body.error.code, "owner_only");
  });

  test("finish removes the key's welcome leaf and leaves its others", async () => {
    const kim = newKey();
    await connect(h, kim);
    const welcomeLeaf = await onlyLeaf(h, kim);
    await made(h, kim, welcomeLeaf.id);
    await signIn(kim, "finisher", "long enough");
    const dev = await h.leaves.create(kim, { name: "dev" });
    await made(h, kim, dev.id);

    const finished = await h.call("POST", "/v1/x/welcome/finish", { as: kim.owner });
    assert.equal(finished.status, 202);

    await waitFor(async () => (await h.leaves.list(kim)).length === 1, 5_000, "the welcome leaf to go");
    assert.equal((await onlyLeaf(h, kim)).id, dev.id);
  });
});

describe("the welcome extension's config", () => {
  test("refuses settings it doesn't know and values it can't use", async () => {
    const load = (config: unknown) => {
      return createExtensionHost({ db: h.db, extensions: [{ module: welcome, config }], publicUrl: h.url });
    };

    await assert.rejects(load({ imagee: "x" }), /config.imagee isn't a setting/);
    await assert.rejects(load({ image: "" }), /config.image must be a non-empty string/);
    await assert.rejects(load({ size: { cpu: 0 } }), /config.size.cpu must be a number above 0/);
    await assert.rejects(load({ database: "" }), /config.database must be a non-empty string/);
  });
});
