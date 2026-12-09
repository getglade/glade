import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { defineExtension, Denied, ServiceError, type ActionMap, type ExtensionHost } from "@glade/core";
import type { Capabilities } from "@glade/providers";
import { createExtensionHost } from "../../src/extensions/host.ts";
import { schema } from "../../src/store/index.ts";
import { createTestDb, type TestDb } from "../extensions/helpers.ts";
import { Images, type BuildResult, type ImageBuilder } from "../../src/images/index.ts";

const UNAVAILABLE = "This can't be checked right now. Try again in a few minutes.";

const seen: { withCore: boolean; input: ActionMap["image.register"] }[] = [];

const registry = defineExtension("registry-rules", (g) => {
  g.on("image.register", async (c) => {
    seen.push({ withCore: "core" in c, input: c.input as ActionMap["image.register"] });
    if (c.input.source.startsWith("forbidden.example.com/")) {
      throw new Denied("Images from forbidden.example.com are not allowed.");
    }
    if (c.input.source.startsWith("flaky.example.com/")) {
      throw new Error("the allowlist service is down");
    }
  });
});

/** Stands in for the Docker engine and registry: every source builds, except one under broken.example.com. */
const builder = {
  build: async (source: string): Promise<BuildResult> => {
    if (source.startsWith("broken.example.com/")) {
      throw new Error("rex version failed in the image");
    }
    return {
      source,
      rexVersion: "test",
      artifacts: [{ kind: "oci", ref: "registry.test/leaf@sha256:00", arch: "arm64" }],
      arches: [],
    };
  },
} as unknown as ImageBuilder;

let t: TestDb;
let host: ExtensionHost;
let images: Images;

before(async () => {
  t = await createTestDb();
  host = await createExtensionHost({ db: t.db, extensions: [registry], publicUrl: "http://127.0.0.1:8722" });
  images = new Images({ db: t.db, host, builder });
});

after(async () => {
  await host.stop();
  await t.drop();
});

async function imageCount(): Promise<number> {
  const rows = await t.db.select().from(schema.images);
  return rows.length;
}

async function lastBuiltEvent(): Promise<unknown> {
  const { rows } = await t.pool.query(
    "SELECT data FROM events WHERE type = 'image.built' ORDER BY seq DESC LIMIT 1",
  );
  return rows[0]?.data;
}

function caps(arch: Capabilities["arch"]): Capabilities {
  return { images: ["oci"], arch, channel: "stdio", sizes: [] };
}

test("the server's default image, registered before the host starts, runs image.register without core", async () => {
  const rec = await images.register(null, { name: "alpine", source: "alpine:3.23" });

  assert.equal(rec.status, "pending");
  assert.deepEqual(seen.at(-1), {
    withCore: false,
    input: { owner: null, source: "alpine:3.23" },
  });
  const done = await images.whenBuilt(rec.id);
  assert.equal(done.status, "ready");
});

test("an owner's image builds in the background, is its own, and is offered by architecture", async () => {
  const rec = await images.register("acct1", { name: "alpine", source: "alpine:3.23" });
  assert.equal(rec.status, "pending");
  assert.deepEqual(seen.at(-1)!.input, {
    owner: "acct1",
    source: "alpine:3.23",
  });

  const done = await images.whenBuilt(rec.id);
  assert.equal(done.status, "ready");
  assert.deepEqual(await lastBuiltEvent(), { imageId: rec.id, owner: "acct1", ok: true });

  assert.equal(images.artifactFor(done, caps(["arm64"]))?.kind, "oci");
  assert.equal(images.artifactFor(done, caps(["amd64"])), undefined);

  const own = await images.get("acct1", rec.id);
  assert.equal(own.status, "ready");
  await assert.rejects(images.get("acct2", rec.id), /no such image/);
  const others = await images.list("acct2");
  assert.ok(!others.some((image) => image.id === rec.id));
});

test("a failed build is recorded with its error, and a failed operator image stays visible", async () => {
  const rec = await images.register(null, { name: "broken", source: "broken.example.com/x:1" });
  const done = await images.whenBuilt(rec.id);

  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /rex version failed in the image/);
  assert.equal(images.artifactFor(done, caps(["arm64"])), undefined);
  assert.deepEqual(await lastBuiltEvent(), { imageId: rec.id, owner: null, ok: false });
  const seenByOther = await images.get("acct2", rec.id);
  assert.equal(seenByOther.status, "failed");
});

test("a deny or a source that isn't an image reference stores nothing", async () => {
  const before = await imageCount();
  const forbidden = images.register(null, { name: "x", source: "forbidden.example.com/x:1" });

  await assert.rejects(forbidden, (e: unknown) => {
    return e instanceof Denied && e.status === 403 && /not allowed/.test(e.message);
  });
  const notARef = images.register("acct1", { name: "x", source: "https://not a ref" });
  await assert.rejects(notARef, /not an OCI image reference/);
  assert.equal(await imageCount(), before);
});

test("a failing middleware fails closed and stores nothing", async () => {
  const before = await imageCount();
  const flaky = images.register(null, { name: "x", source: "flaky.example.com/x:1" });

  await assert.rejects(flaky, (e: unknown) => {
    return e instanceof ServiceError && e.code === "denied" && e.message === UNAVAILABLE;
  });
  assert.equal(await imageCount(), before);
});

test("without a builder, a build queued before the restart fails when the queue resumes", async () => {
  const [row] = await t.db
    .insert(schema.images)
    .values({
      id: "img_queued",
      owner: null,
      name: "queued",
      source: "alpine:3.23",
      status: "pending",
      artifacts: [],
    })
    .returning();
  const prebuiltOnly = new Images({ db: t.db, host });

  assert.equal(await prebuiltOnly.resume(), 1);
  const done = await prebuiltOnly.whenBuilt(row!.id);

  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /runs only the images in its config; it doesn't build/);
  assert.deepEqual(await lastBuiltEvent(), { imageId: row!.id, owner: null, ok: false });
});
