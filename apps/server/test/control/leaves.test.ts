import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import {
  defineExtension,
  Denied,
  ServiceError,
  type ExtensionHost,
  type ImageRecord,
  type ImageService,
  type Principal,
} from "@glade/core";
import { createExtensionHost } from "../../src/extensions/host.ts";
import { Providers } from "@glade/providers";
import { Store } from "../../src/store/index.ts";
import { events } from "../../src/store/schema.ts";
import { createTestDb, waitFor, type TestDb } from "../extensions/helpers.ts";
import { Admin } from "../../src/control/admin.ts";
import { Leaves, type LeafTunnels } from "../../src/control/index.ts";

/** Tests make their own databases on this server; unset, the local Postgres, through its maintenance database. */
const ADMIN_URL = process.env.GLADE_TEST_DATABASE_URL ?? "postgres://glade:glade@127.0.0.1:5432/postgres";
const PROVIDER = fileURLToPath(new URL("./fixtures/recording-provider.mjs", import.meta.url));
const STATE_DIR = mkdtempSync(join(tmpdir(), "glade-leaves-test-"));
const CALLS = join(STATE_DIR, "calls.log");
const FAIL_START = join(STATE_DIR, "fail-start");

const IMAGE: ImageRecord = {
  id: "img_test",
  owner: null,
  name: "test",
  source: "docker.io/library/alpine:3.23",
  status: "ready",
  artifacts: [{ kind: "oci", ref: "registry.test/leaf@sha256:00", arch: "arm64" }],
  createdAt: "2026-12-05T00:00:00.000Z",
};

/** The references leaves named, in order. */
const referenced: string[] = [];

/** Builds the test finishes itself: image ID → how it ends. */
const builds = new Map<string, { image: ImageRecord; finish: (outcome: Partial<ImageRecord>) => void }>();

function building(source: string): ImageRecord {
  const image: ImageRecord = { ...IMAGE, id: `img_building_${builds.size + 1}`, name: source, source };
  image.status = "building";
  image.artifacts = [];
  let finish: (outcome: Partial<ImageRecord>) => void = () => {};
  const done = new Promise<ImageRecord>((resolve) => {
    finish = (outcome) => resolve({ ...IMAGE, id: image.id, name: source, source, ...outcome });
  });
  builds.set(image.id, { image, finish });
  built.set(image.id, done);
  return image;
}
const built = new Map<string, Promise<ImageRecord>>();

const images: ImageService = {
  register: async () => IMAGE,
  list: async () => [IMAGE],
  get: async () => IMAGE,
  forReference: async (source) => {
    referenced.push(source);
    if (source.startsWith("unbuilt/")) {
      return building(source);
    }
    return { ...IMAGE, id: `img_ref_${referenced.length}`, name: source, source };
  },
  whenReady: async (id) => built.get(id) ?? IMAGE,
  artifactFor: (image) => image.artifacts[0],
};

/**
 * What the provider was asked to do and what the middleware saw, in order: the provider executable
 * and the middleware below append to one file.
 */
function record(line: string): void {
  appendFileSync(CALLS, `${line}\n`);
}

function recorded(): string[] {
  const text = readFileSync(CALLS, "utf8");
  return text.split("\n").filter(Boolean);
}

function clearRecorded(): void {
  writeFileSync(CALLS, "");
}

function failStarts(message: string): void {
  writeFileSync(FAIL_START, message);
}

function startsWork(): void {
  rmSync(FAIL_START, { force: true });
}

let denyStart = false;

const extension = defineExtension("gate", (g) => {
  g.on("leaf.create", async (c) => {
    record(`create ${c.input.name} on ${c.input.provider} for ${c.input.owner}`);
    if (c.input.name === "denied") {
      throw new Denied("No more leaves on your plan.");
    }
    record("create after");
  });

  g.on("leaf.start", async (c) => {
    record(`start ${c.input.leaf.name} (${c.input.reason}), recorded ${c.input.leaf.state}`);
    if (denyStart) {
      throw new Denied("No hours left.");
    }
  });
});

/** What the leaf.destroyed handlers below saw, in order: "<handler> <leafId> <owner>". */
const destroyedSeen: string[] = [];
/** Leaves whose leaf.destroyed the "failing" handler throws on, the first time it sees each. */
const failOnce = new Set<string>();
/** Releases the "slow" handler, which holds each leaf.destroyed until the test lets it go. */
let releaseSlow: () => void = () => {};
const slowReleased = new Promise<void>((resolve) => {
  releaseSlow = resolve;
});

const cleanup = defineExtension("cleanup", (g) => {
  g.on("leaf.destroyed", async (e) => {
    destroyedSeen.push(`failing ${e.data.leafId} ${e.data.owner}`);
    if (failOnce.delete(e.data.leafId)) {
      throw new Error("the cleanup service is down");
    }
  });

  g.on("leaf.destroyed", async (e) => {
    await slowReleased;
    destroyedSeen.push(`slow ${e.data.leafId} ${e.data.owner}`);
  });
});

let t: TestDb;
let store: Store;
let host: ExtensionHost;
let leaves: Leaves;
const ADA = "SHA256:ada";
let admin: Admin;
let ada: Principal;
/** A gateway with no tunnels: no agent ever connects in this test. */
const tunnels: LeafTunnels = {
  linked: async () => false,
  reconnect: async () => false,
  dial: () => {},
  prepareStop: async () => true,
  drop: () => {},
};

before(async () => {
  t = await createTestDb();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${t.name}`;
  store = await Store.open(url.href);

  host = await createExtensionHost({
    db: store.db,
    extensions: [extension, cleanup],
    publicUrl: "http://127.0.0.1:8722",
  });
  clearRecorded();
  const providers = await Providers.load(
    [{ name: "fake", executable: PROVIDER, config: { stateDir: STATE_DIR } }],
    { verbs: "lifecycle" },
  );
  leaves = new Leaves({
    store,
    providers,
    extensions: host,
    tunnels,
    agentUrl: "http://127.0.0.1:9",
    defaultImage: IMAGE.id,
    images,
    sessions: {
      create: async (leaf, label) => {
        return {
          sessionId: "s-open",
          leafId: leaf.id,
          label: label ?? "",
          waiting: false,
          createdAt: leaf.createdAt,
        };
      },
      recordWaiting: async (leaf, label) => {
        return {
          sessionId: "s-waiting",
          leafId: leaf.id,
          label: label ?? "",
          waiting: true,
          createdAt: leaf.createdAt,
        };
      },
      makeMissing: async () => {},
      gone: () => {},
    },
    gatewayId: () => "gw_test",
  });
  admin = new Admin({ store, leaves });
  host.start({ leaves, admin, keys: { changed: () => {} } });

  ada = { kind: "owner", owner: ADA };
});

after(async () => {
  leaves.close();
  await host.stop();
  await store.close();
  await t.drop();
  rmSync(STATE_DIR, { recursive: true, force: true });
});

/** Waits until a leaf just asked for is made or has failed: its recorded state leaves "creating". */
async function created(leafId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await store.leaf(leafId))?.state === "creating") {
    assert.ok(Date.now() < deadline, `leaf ${leafId} is still being created`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function stateOf(leafId: string): Promise<string> {
  const leaf = await leaves.get(ada, leafId);
  return leaf.state;
}

describe("leaf.create handlers", () => {
  test("wraps recording the leaf; the provider's create follows it", async () => {
    clearRecorded();
    const leaf = await leaves.create(ada, { name: "box" });

    assert.equal(leaf.state, "creating");
    await created(leaf.id);
    assert.equal(await stateOf(leaf.id), "stopped");
    const log = recorded();
    assert.equal(log[0], `create box on fake for ${ADA}`);
    assert.deepEqual([...log].sort(), ["create after", `create box on fake for ${ADA}`, "provider create"]);
  });

  test("a deny creates nothing, and the caller gets 403 denied", async () => {
    clearRecorded();
    const denied = leaves.create(ada, { name: "denied" });

    await assert.rejects(denied, (e: unknown) => {
      return e instanceof ServiceError && e.status === 403 && e.code === "denied";
    });
    assert.deepEqual(recorded(), [`create denied on fake for ${ADA}`]);
    const names = (await leaves.list(ada)).map((l) => l.name);
    assert.ok(!names.includes("denied"));
  });
});

describe("leaf.start handlers", () => {
  test("an SSH wake (ensureAwake) runs it with reason wake; a deny leaves the leaf stopped", async () => {
    const leaf = await leaves.create(ada, { name: "sleepy" });
    await created(leaf.id);
    clearRecorded();
    denyStart = true;

    try {
      await assert.rejects(leaves.ensureAwake(leaf.id, false), (e: unknown) => {
        return e instanceof Denied && e.message === "No hours left.";
      });
    } finally {
      denyStart = false;
    }
    assert.deepEqual(recorded(), ["start sleepy (wake), recorded stopped"]);
    assert.equal(await stateOf(leaf.id), "stopped");
  });

  test("a failed start's error reaches the caller, on a wake and on a user's start", async () => {
    const leaf = await leaves.create(ada, { name: "broken" });
    await created(leaf.id);
    clearRecorded();
    failStarts("no capacity");

    try {
      const isStartFailure = (e: unknown) => {
        return e instanceof ServiceError && e.status === 502 && /no capacity/.test(e.message);
      };
      await assert.rejects(leaves.ensureAwake(leaf.id, false), isStartFailure);
      await assert.rejects(leaves.start(ada, leaf.id), isStartFailure);
    } finally {
      startsWork();
    }

    const log = recorded();
    const starts = log.filter((l) => l.startsWith("start "));
    assert.deepEqual(starts, [
      "start broken (wake), recorded stopped",
      "start broken (user), recorded stopped",
    ]);
    assert.equal(log.filter((l) => l === "provider start").length, 2);
    assert.equal(await stateOf(leaf.id), "stopped");
  });
});

describe("who a caller acts for", () => {
  const key = (owner: string): Principal => ({ kind: "owner", owner });

  test("an owner and its leaves act on the owner's leaves, and on nobody else's", async () => {
    clearRecorded();
    const mine = await leaves.create(ada, { name: "shared-name" });
    const fromLeaf: Principal = { kind: "leaf", owner: ADA, leafId: mine.id };
    assert.deepEqual(await leaves.get(fromLeaf, mine.id), mine);

    const theirs = await leaves.create(key("SHA256:owner-a"), { name: "shared-name" });
    assert.equal(theirs.owner, "SHA256:owner-a");
    await created(mine.id);
    await created(theirs.id);
    const createsSeen = recorded().filter((line) => line.startsWith("create shared-name"));
    assert.deepEqual(createsSeen, [
      `create shared-name on fake for ${ADA}`,
      "create shared-name on fake for SHA256:owner-a",
    ]);

    const keyNames = (await leaves.list(key("SHA256:owner-a"))).map((l) => l.name);
    assert.deepEqual(keyNames, ["shared-name"]);
    assert.ok(!(await leaves.list(ada)).some((l) => l.id === theirs.id));
    await assert.rejects(leaves.get(ada, theirs.id), notFound);
    await assert.rejects(leaves.get(key("SHA256:owner-a"), mine.id), notFound);
    await assert.rejects(leaves.destroy(key("SHA256:owner-b"), theirs.id), notFound);
  });

  test("names are unique per owner", async () => {
    const first = await leaves.create(key("SHA256:unique-a"), { name: "welcome" });
    await assert.rejects(leaves.create(key("SHA256:unique-a"), { name: "welcome" }), conflict);
    const other = await leaves.create(key("SHA256:unique-b"), { name: "welcome" });
    for (const leaf of [first, other]) {
      await created(leaf.id);
    }
  });

  test("the operator owns no leaves, and sees everyone's through the admin service", async () => {
    const operator: Principal = { kind: "operator" };
    await assert.rejects(leaves.list(operator), (e: unknown) => {
      return e instanceof ServiceError && e.status === 403 && e.code === "owner_only";
    });
    await assert.rejects(leaves.create(operator, { name: "x" }), ServiceError);

    const leaf = await leaves.create(key("SHA256:seen-by-admin"), { name: "seen" });
    await created(leaf.id);
    const all = await admin.leaves();
    assert.ok(all.some((l) => l.id === leaf.id && l.owner === "SHA256:seen-by-admin"));
    assert.ok(all.some((l) => l.owner === ADA));
  });
});

describe("create with an image reference", () => {
  test("naming an image both ways is refused, and nothing is built", async () => {
    referenced.length = 0;

    const both = leaves.create(ada, { name: "both", image: "tool:dev", imageId: IMAGE.id });

    await assert.rejects(both, (e: unknown) => e instanceof ServiceError && e.status === 400);
    assert.deepEqual(referenced, []);
  });

  test("with an image still building, returns the leaf at once; sessions wait, and the provider's create follows the build", async () => {
    clearRecorded();

    const leaf = await leaves.create(ada, { name: "unbuilt", image: "unbuilt/tool:1" });
    const session = await leaves.createSession(ada, leaf.id, { label: "first" });

    assert.equal(leaf.state, "creating");
    assert.equal(session.waiting, true);
    assert.ok(!recorded().includes("provider create"), "the provider isn't asked before the image is built");

    builds.get(leaf.imageId)!.finish({ status: "ready" });
    await created(leaf.id);

    assert.equal(await stateOf(leaf.id), "stopped");
    assert.ok(recorded().includes("provider create"));
  });

  test("a start asked for while the image builds waits for the build, then starts the leaf", async () => {
    const leaf = await leaves.create(ada, { name: "unbuilt-start", image: "unbuilt/tool:2" });
    clearRecorded();
    failStarts("no compute in this test");

    try {
      let settled = false;
      const start = leaves.start(ada, leaf.id).finally(() => {
        settled = true;
      });
      start.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(settled, false, "the start waits for the build");
      assert.ok(!recorded().some((l) => l.startsWith("start ")));

      builds.get(leaf.imageId)!.finish({ status: "ready" });

      await assert.rejects(start, /no compute in this test/);
      assert.deepEqual(recorded(), [
        "provider create",
        "start unbuilt-start (user), recorded stopped",
        "provider start",
        "provider stop",
      ]);
    } finally {
      startsWork();
    }
  });

  test("a failed build leaves the leaf in error with why; starting it and opening sessions say so; it can be destroyed", async () => {
    clearRecorded();
    const leaf = await leaves.create(ada, { name: "unbuildable", image: "unbuilt/broken:1" });

    builds.get(leaf.imageId)!.finish({ status: "failed", error: "no glibc in the image" });
    await created(leaf.id);

    const failed = await leaves.get(ada, leaf.id);
    assert.equal(failed.state, "error");
    assert.match(failed.error ?? "", /no glibc in the image/);
    assert.ok(!recorded().includes("provider create"));

    const saysWhy = (e: unknown) => {
      return e instanceof ServiceError && e.status === 409 && /no glibc in the image/.test(e.message);
    };
    await assert.rejects(leaves.start(ada, leaf.id), saysWhy);
    await assert.rejects(leaves.createSession(ada, leaf.id, {}), saysWhy);

    await leaves.destroy(ada, leaf.id);
    await assert.rejects(leaves.get(ada, leaf.id), notFound);
  });
});

function notFound(e: unknown): boolean {
  return e instanceof ServiceError && e.status === 404;
}

function conflict(e: unknown): boolean {
  return e instanceof ServiceError && e.status === 409;
}

/** Records the leaf as running, as a start whose agent said it was ready does. */
async function markRunning(leafId: string): Promise<void> {
  await store.leafStarting(leafId, "token-hash", "gw_test");
  await store.leafRunning(leafId);
}

async function stopReasons(leafId: string): Promise<string[]> {
  const rows = await store.db.select().from(events).where(eq(events.leafId, leafId));
  const stops = rows.filter((row) => row.type === "leaf.stopped");
  return stops.map((row) => (row.data as { reason: string }).reason);
}

describe("a leaf's last session ending (stopIfEmpty)", () => {
  test("stops the leaf with the reason idle, and keeps its record; it is never destroyed", async () => {
    const leaf = await leaves.create(ada, { name: "closed-tab" });
    await created(leaf.id);
    await markRunning(leaf.id);
    clearRecorded();

    await leaves.stopIfEmpty(leaf.id);

    assert.equal(await stateOf(leaf.id), "stopped");
    assert.deepEqual(await stopReasons(leaf.id), ["idle"]);
    assert.deepEqual(recorded(), ["provider stop"]);
    const rows = await store.db.select().from(events).where(eq(events.leafId, leaf.id));
    assert.ok(!rows.some((row) => row.type === "leaf.destroyed"));
  });

  test("leaves a leaf with a session on it running", async () => {
    const leaf = await leaves.create(ada, { name: "still-open" });
    await created(leaf.id);
    await markRunning(leaf.id);
    const session = {
      sessionId: "s-still-open",
      rexSessionId: "s-still-open",
      leafId: leaf.id,
      owner: ADA,
      label: "a",
    };
    await store.putSession(session);
    clearRecorded();

    await leaves.stopIfEmpty(leaf.id);

    assert.equal(await stateOf(leaf.id), "running");
    assert.deepEqual(recorded(), []);

    await store.removeSession(session.sessionId);
    await leaves.stopIfEmpty(leaf.id);
    assert.equal(await stateOf(leaf.id), "stopped");
  });

  test("does nothing to a leaf already stopped, as by the gateway's idle stop just before", async () => {
    const leaf = await leaves.create(ada, { name: "idled" });
    await created(leaf.id);
    await markRunning(leaf.id);
    clearRecorded();

    await Promise.all([leaves.stopLeaf(leaf.id, "idle"), leaves.stopIfEmpty(leaf.id)]);

    assert.equal(await stateOf(leaf.id), "stopped");
    assert.deepEqual(await stopReasons(leaf.id), ["idle"]);
    assert.deepEqual(recorded(), ["provider stop"]);
  });

  test("on a leaf that no longer exists, neither throws nor makes anything", async () => {
    clearRecorded();

    await leaves.stopIfEmpty("leaf_gone");

    assert.deepEqual(recorded(), []);
  });
});

describe("leaf.destroyed handlers", () => {
  test("hear of a destroy with the leaf's ID and owner, after the provider's destroy; a failing or slow one can't hold it up", async () => {
    const leaf = await leaves.create(ada, { name: "doomed" });
    await created(leaf.id);
    failOnce.add(leaf.id);
    clearRecorded();

    await leaves.destroy(ada, leaf.id);

    assert.deepEqual(recorded(), ["provider destroy"]);
    await assert.rejects(leaves.get(ada, leaf.id), notFound);

    const failing = `failing ${leaf.id} ${ADA}`;
    await waitFor(
      () => destroyedSeen.filter((line) => line === failing).length === 2,
      10_000,
      "the failing handler to be retried",
    );
    assert.ok(!destroyedSeen.includes(`slow ${leaf.id} ${ADA}`), "the slow handler finished early");

    releaseSlow();
    await waitFor(() => destroyedSeen.includes(`slow ${leaf.id} ${ADA}`), 10_000, "the slow handler");
  });
});
