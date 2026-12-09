import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { createExtensionHost } from "../../src/extensions/host.ts";
import { defineExtension, type Extension, type GladeEvent } from "@glade/core";
import { writeEvent } from "../../src/store/index.ts";
import { fakeTime, passTime, realTime } from "../../../../tests/fake-time.ts";
import { createTestDb, PUBLIC_URL, recordingCore, type TestDb } from "./helpers.ts";

let t: TestDb;
before(async () => {
  t = await createTestDb();
});
after(async () => {
  await t.drop();
});

const running: { stop(): Promise<void> }[] = [];

async function stopHosts(): Promise<void> {
  await Promise.all(running.splice(0).map((h) => h.stop()));
}

afterEach(stopHosts);

/** Runs a case on the fake clock, with its hosts stopped before the real clock comes back. */
async function onFakeClock(run: () => Promise<void>): Promise<void> {
  fakeTime();
  try {
    await run();
  } finally {
    await stopHosts();
    realTime();
  }
}

/** Longer than the host waits between reads of the outbox, so "nothing came" means something. */
const SEVERAL_POLLS_MS = 1_500;

async function start(extensions: Extension[]) {
  const h = await createExtensionHost({ db: t.db, extensions, publicUrl: PUBLIC_URL });
  running.push(h);
  h.start(recordingCore());
  return h;
}

const size = { cpu: 1, memoryMb: 1024, diskGb: 10 };
const leafEvent = (leafId: string, n: number) => ({
  owner: "a1",
  leafId,
  provider: "local",
  size,
  n,
});

function write(type: string, data: Record<string, unknown> & { leafId?: string; owner?: string }) {
  return writeEvent(t.db, type, data);
}

function recorder(name: string, ...types: ("leaf.started" | "leaf.stopped" | "leaf.created")[]) {
  const got: GladeEvent[] = [];
  const ext = defineExtension(name, (g) => {
    for (const type of types) {
      g.on(type, (e) => void got.push(e));
    }
  });
  return { ext, got };
}
const nOf = (e: GladeEvent) => (e.data as unknown as { n: number }).n;
const ns = (events: GladeEvent[]) => events.map(nOf);

test("delivers each event once, in order per leaf, with seq, type, time and data", async () => {
  const r = recorder("rec-order", "leaf.started", "leaf.stopped");
  await onFakeClock(async () => {
    await start([r.ext]);
    for (let n = 1; n <= 10; n++) {
      const type = n % 2 ? "leaf.started" : "leaf.stopped";
      const leaf = n % 3 ? "leaf-a" : "leaf-b";
      await write(type, leafEvent(leaf, n));
      await write("image.built", { imageId: "img", ok: true });
    }
    const delivered = await passTime(5_000, { until: () => r.got.length === 10 });
    assert.ok(delivered, "10 events");
  });

  for (const type of ["leaf.started", "leaf.stopped"]) {
    const mine = r.got.filter((e) => e.type === type);
    const expected = type === "leaf.started" ? [1, 3, 5, 7, 9] : [2, 4, 6, 8, 10];
    assert.deepEqual(ns(mine), expected, type);
    for (const leaf of ["leaf-a", "leaf-b"]) {
      const forLeaf = mine.filter((e) => (e.data as unknown as { leafId: string }).leafId === leaf);
      const seqs = forLeaf.map((e) => e.seq);
      assert.deepEqual(
        seqs,
        [...seqs].sort((a, b) => a - b),
        `${type} in order for ${leaf}`,
      );
    }
  }

  const first = r.got.find((e) => nOf(e) === 1)!;
  assert.equal(first.type, "leaf.started");
  assert.ok(!Number.isNaN(Date.parse(first.at)));
  assert.deepEqual(first.data, leafEvent("leaf-a", 1) as never);
});

test("a new consumer starts at the end of the outbox, not the beginning", async () => {
  await write("leaf.created", leafEvent("old", 1));
  const r = recorder("rec-new", "leaf.created");
  await onFakeClock(async () => {
    await start([r.ext]);
    await write("leaf.created", leafEvent("new", 2));
    const delivered = await passTime(5_000, { until: () => r.got.length === 1 });
    assert.ok(delivered, "the new event");
    await passTime(SEVERAL_POLLS_MS);
  });
  assert.deepEqual(ns(r.got), [2]);
});

test("at least once across a restart: the cursor resumes where the last host stopped", async () => {
  const got: number[] = [];
  const ext = defineExtension("rec-restart", (g) => {
    g.on("leaf.started", (e) => void got.push(nOf(e)));
  });
  await onFakeClock(async () => {
    const h1 = await start([ext]);
    await write("leaf.started", leafEvent("r", 1));
    await write("leaf.started", leafEvent("r", 2));
    const firstTwo = await passTime(5_000, { until: () => got.length === 2 });
    assert.ok(firstTwo, "the first host delivered two");
    await h1.stop();

    await write("leaf.started", leafEvent("r", 3));
    await write("leaf.started", leafEvent("r", 4));
    await passTime(SEVERAL_POLLS_MS);
    assert.deepEqual(got, [1, 2]);

    await start([ext]);
    const caughtUp = await passTime(5_000, { until: () => got.length === 4 });
    assert.ok(caughtUp, "the next host caught up");
    await write("leaf.started", leafEvent("r", 5));
    const fifth = await passTime(5_000, { until: () => got.length === 5 });
    assert.ok(fifth, "the next host carried on");
  });
  assert.deepEqual(got, [1, 2, 3, 4, 5]);
});

test("an event whose handler failed when the host stopped is delivered again by the next host", async () => {
  const attempts: number[] = [];
  const got: number[] = [];
  const ext = defineExtension("rec-crash", (g) => {
    g.on("leaf.started", (e) => {
      attempts.push(nOf(e));
      if (attempts.length === 1) {
        throw new Error("the host goes down mid-way");
      }
      got.push(nOf(e));
    });
  });
  await onFakeClock(async () => {
    const h1 = await start([ext]);
    await write("leaf.started", leafEvent("c", 1));
    const tried = await passTime(5_000, { stepMs: 50, until: () => attempts.length === 1 });
    assert.ok(tried, "the first host tried it");
    await h1.stop();
    assert.deepEqual(got, []);

    await start([ext]);
    const delivered = await passTime(5_000, { until: () => got.length === 1 });
    assert.ok(delivered, "the next host delivered it");
  });
  assert.deepEqual(attempts, [1, 1]);
});

test("a throwing handler is retried, in order, without holding back the same extension's other handler", async () => {
  const flakyGot: { n: number; at: number }[] = [];
  const steadyGot: { n: number; at: number }[] = [];
  let failures = 0;
  const ext = defineExtension("flaky", (g) => {
    g.on("leaf.stopped", (e) => {
      const n = nOf(e);
      if (n === 1 && failures < 2) {
        failures++;
        throw new Error(`meter down (${failures})`);
      }
      flakyGot.push({ n, at: Date.now() });
    });
    g.on("leaf.stopped", (e) => void steadyGot.push({ n: nOf(e), at: Date.now() }));
  });

  await onFakeClock(async () => {
    await start([ext]);
    for (let n = 1; n <= 3; n++) {
      await write("leaf.stopped", { ...leafEvent("f", n), reason: "user" });
    }

    const steady = await passTime(5_000, { until: () => steadyGot.length === 3 });
    assert.ok(steady, "the steady handler got every event");
    const flaky = await passTime(60_000, { until: () => flakyGot.length === 3 });
    assert.ok(flaky, "the failing handler got every event in the end");
  });

  assert.deepEqual(
    steadyGot.map((x) => x.n),
    [1, 2, 3],
  );
  assert.deepEqual(
    flakyGot.map((x) => x.n),
    [1, 2, 3],
    "order kept for the failing handler",
  );
  assert.equal(failures, 2);
  assert.ok(steadyGot[2]!.at < flakyGot[0]!.at, "steady finished before flaky's first success");
});

test("a handler that never returns is given up on, and the event is delivered to it again", async () => {
  let calls = 0;
  const got: number[] = [];
  const ext = defineExtension("hangs", (g) => {
    g.on("leaf.created", async (e) => {
      calls++;
      if (calls === 1) {
        await new Promise(() => {});
      }
      got.push(nOf(e));
    });
  });

  await onFakeClock(async () => {
    await start([ext]);
    await write("leaf.created", leafEvent("h", 1));

    const delivered = await passTime(10 * 60_000, { stepMs: 500, until: () => got.length === 1 });
    assert.ok(delivered, "the event came again after the first try hung");
  });

  assert.equal(calls, 2);
});

test("an event whose transaction commits late is still delivered, in seq order", async () => {
  const r = recorder("rec-late", "leaf.started");
  await onFakeClock(async () => {
    await start([r.ext]);
    const slow = await t.pool.connect();
    try {
      await slow.query("BEGIN");
      await slow.query(
        "INSERT INTO events (type, leaf_id, owner, data) VALUES ('leaf.started', 'late', 'a1', $1)",
        [JSON.stringify(leafEvent("late", 1))],
      );
      await write("leaf.started", leafEvent("late", 2));
      await passTime(SEVERAL_POLLS_MS);
      assert.deepEqual(ns(r.got), [], "waits for the gap");
      await slow.query("COMMIT");
    } finally {
      slow.release();
    }
    const delivered = await passTime(5_000, { until: () => r.got.length === 2 });
    assert.ok(delivered, "both events after the commit");
  });
  assert.deepEqual(ns(r.got), [1, 2]);
});

test("a gap left by a rolled-back transaction is waited for, then skipped", async () => {
  const r = recorder("rec-gap", "leaf.started");

  await onFakeClock(async () => {
    await start([r.ext]);
    const c = await t.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO events (type, data) VALUES ('leaf.started', '{}')");
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }

    await write("leaf.started", leafEvent("g", 1));
    await passTime(SEVERAL_POLLS_MS);
    assert.deepEqual(ns(r.got), [], "waits for the gap first");

    const delivered = await passTime(5 * 60_000, { until: () => r.got.length === 1 });
    assert.ok(delivered, "the event after the gap");
  });
});

test("nothing is delivered until start(core) hands the host the core's services", async () => {
  const got: number[] = [];
  const ext = defineExtension("rec-unstarted", (g) => {
    g.on("leaf.started", (e) => void got.push(nOf(e)));
  });
  await onFakeClock(async () => {
    const h = await createExtensionHost({ db: t.db, extensions: [ext], publicUrl: PUBLIC_URL });
    running.push(h);
    await write("leaf.started", leafEvent("waiting", 1));
    await passTime(SEVERAL_POLLS_MS);
    assert.deepEqual(got, []);

    h.start(recordingCore());
    const delivered = await passTime(5_000, { until: () => got.length === 1 });
    assert.ok(delivered, "delivery after start");
  });
  assert.deepEqual(got, [1]);
});
