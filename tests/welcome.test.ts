import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Harness, until, type TestKey } from "./harness.ts";
import {
  buildWelcomeImage,
  CONFIG_EXTENSIONS,
  containersOf,
  containerState,
  dockerHarness,
  removeWelcomeImage,
  stopAndCheck,
  useDocker,
  WELCOME_EXTENSION,
  WELCOME_IMAGE,
} from "./docker-leaves.ts";

/** The label the welcome example gives a new key's session, as Rex lists it. */
const WELCOME_SESSION = "Welcome to Glade";
const SIGN_IN_FIRST = "Sign in first";

useDocker();

/**
 * The welcome example on a real server: a key that hasn't signed in gets a leaf running the
 * welcome image's program, and can do nothing else until it has signed in there.
 */
describe("the welcome example", { concurrency: false }, () => {
  let h: Harness;
  let alice: TestKey;
  let bob: TestKey;
  const keyLeaves = (key: TestKey) => h.store.leavesOf(key.fingerprint);
  const startsOf = async (leafId: string) => {
    const events = await h.events();
    return events.filter((e) => e.type === "leaf.started" && e.leafId === leafId).length;
  };

  before(async () => {
    await buildWelcomeImage();
    h = await dockerHarness("dial-home", {
      processes: { extensions: [...CONFIG_EXTENSIONS, WELCOME_EXTENSION] },
    });
    alice = await h.key("alice");
    bob = await h.key("bob");
  });
  after(async () => {
    if (h) {
      await stopAndCheck(h);
    }
    await removeWelcomeImage();
  });

  it("gives a new key a welcome leaf of its own, asleep, with one session, however many clients connect", async () => {
    const all = await Promise.all(Array.from({ length: 4 }, () => h.labels(alice)));

    assert.deepEqual(all, Array(4).fill([WELCOME_SESSION]));
    const leaves = await keyLeaves(alice);
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]!.name, "welcome");
    assert.equal((await h.store.sessionsOn(leaves[0]!.id)).length, 1);
    await until(
      async () => (await h.store.leaf(leaves[0]!.id))?.state === "stopped",
      300_000,
      () => "the welcome leaf was never made",
    );
    assert.equal(await startsOf(leaves[0]!.id), 0, "connecting boots nothing");
  });

  it("refuses a new session to a key that hasn't signed in", async () => {
    const r = await h.rex(["new", "--json"], { key: alice });

    assert.notEqual(r.code, 0);
    assert.ok(`${r.stdout}${r.stderr}`.includes(SIGN_IN_FIRST), r.stderr);
    assert.equal((await keyLeaves(alice)).length, 1);
  });

  it("opening the welcome session boots its leaf, which runs the welcome image's program", async () => {
    const [leaf] = await keyLeaves(alice);
    const image = await h.store.image(leaf!.imageId);
    assert.equal(image?.source, WELCOME_IMAGE);
    assert.deepEqual(image?.command, ["node", "/opt/glade-welcome/main.ts"]);

    await h.waitForScreen(alice, WELCOME_SESSION, "Username:", 60_000);
    assert.equal(await startsOf(leaf!.id), 1);
    assert.equal((await containerState(leaf!.id)).Status, "running");
  });

  it("signs in with a new username and a password that isn't shown, makes a first leaf, and the welcome leaf goes", async () => {
    const [welcome] = await keyLeaves(alice);
    await h.type(alice, WELCOME_SESSION, "alice\r");
    await h.waitForScreen(alice, WELCOME_SESSION, "Password:");
    await h.type(alice, WELCOME_SESSION, "wonderland-1865\r");
    const screen = await h.waitForScreen(alice, WELCOME_SESSION, "Account created for alice.", 30_000);
    assert.ok(!screen.includes("wonderland-1865"), "the password was shown");

    await h.waitForScreen(alice, WELCOME_SESSION, "Create your first leaf?");
    await h.type(alice, WELCOME_SESSION, "\r");
    await h.waitForScreen(alice, WELCOME_SESSION, "Leaf name");
    await h.type(alice, WELCOME_SESSION, "first\r");
    await h.waitForScreen(alice, WELCOME_SESSION, '"first" is ready', 120_000);
    await h.waitForScreen(alice, WELCOME_SESSION, "Press Enter to close this welcome session.");
    assert.deepEqual(await h.labels(alice), [WELCOME_SESSION, "first"]);

    await h.type(alice, WELCOME_SESSION, "\r");

    await until(
      async () => (await h.labels(alice)).join() === "first",
      20_000,
      () => "the welcome session didn't close",
    );
    await until(
      async () => containersOf(new Set([welcome!.id])).length === 0,
      30_000,
      () => "the welcome leaf's container was never removed",
    );
    const names = (await keyLeaves(alice)).map((l) => l.name);
    assert.deepEqual(names, ["first"]);

    await h.type(alice, "first", "echo marker-$((6*7))\r");
    await h.waitForScreen(alice, "first", /marker-42/);
  });

  it("a signed-in key opens new sessions, and connecting makes it no welcome leaf", async () => {
    await h.rexOk(["new", "second", "--json"], { key: alice, timeoutMs: 120_000 });
    assert.deepEqual(await h.labels(alice), ["first", "second"]);
  });

  it("a second key signs in to the same account with its password, after a wrong one, and has leaves of its own", async () => {
    assert.deepEqual(await h.labels(bob), [WELCOME_SESSION]);
    await h.waitForScreen(bob, WELCOME_SESSION, "Username:", 60_000);
    await h.type(bob, WELCOME_SESSION, "alice\r");
    await h.waitForScreen(bob, WELCOME_SESSION, "Password:");
    await h.type(bob, WELCOME_SESSION, "not-her-password\r");
    await h.waitForScreen(bob, WELCOME_SESSION, "this isn't its password", 30_000);

    await h.type(bob, WELCOME_SESSION, "alice\r");
    await h.type(bob, WELCOME_SESSION, "wonderland-1865\r");
    await h.waitForScreen(bob, WELCOME_SESSION, "Signed in as alice.", 30_000);
    await h.type(bob, WELCOME_SESSION, "n\r");
    await h.waitForScreen(bob, WELCOME_SESSION, "Press Enter to close this welcome session.");
    await h.type(bob, WELCOME_SESSION, "\r");

    await until(
      async () => (await h.labels(bob)).length === 0,
      30_000,
      () => "the welcome session didn't close",
    );
    assert.deepEqual(await h.labels(alice), ["first", "second"]);
  });
});
