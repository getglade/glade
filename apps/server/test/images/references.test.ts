import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { defineExtension, Denied, ServiceError, type ExtensionHost } from "@glade/core";
import { createExtensionHost } from "../../src/extensions/host.ts";
import { createTestDb, type TestDb } from "../extensions/helpers.ts";
import { Images, type BuildOptions, type BuildResult, type ImageBuilder } from "../../src/images/index.ts";

/** A builder whose engine has the images in `ids` (reference → image ID), and that records its builds. */
class FakeBuilder {
  ids = new Map<string, string>();
  builds: { source: string; opts: BuildOptions }[] = [];
  failNext = false;
  buildMs = 50;

  async resolve(source: string): Promise<string> {
    const id = this.ids.get(source);
    if (!id) {
      throw new Error(`cannot pull ${source}`);
    }
    return id;
  }

  async build(source: string, opts: BuildOptions): Promise<BuildResult> {
    this.builds.push({ source, opts });
    await new Promise((r) => setTimeout(r, this.buildMs));
    if (this.failNext) {
      this.failNext = false;
      throw new Error("the Rex release list didn't answer");
    }
    return {
      source,
      rexVersion: "test",
      artifacts: [{ kind: "oci", ref: `sha256:built-${this.builds.length}`, arch: "arm64" }],
      command: ["node", "/opt/welcome/main.ts"],
      arches: [],
    };
  }
}

const registered: string[] = [];

const rules = defineExtension("rules", (g) => {
  g.on("image.register", async (c) => {
    registered.push(c.input.source);
    if (c.input.source.startsWith("forbidden/")) {
      throw new Denied("Not from there.");
    }
  });
});

let t: TestDb;
let host: ExtensionHost;
let builder: FakeBuilder;
let images: Images;

before(async () => {
  t = await createTestDb();
  host = await createExtensionHost({ db: t.db, extensions: [rules], publicUrl: "http://127.0.0.1:8722" });
});

beforeEach(() => {
  builder = new FakeBuilder();
  images = new Images({ db: t.db, host, builder: builder as unknown as ImageBuilder });
  registered.length = 0;
});

after(async () => {
  await host.stop();
  await t.drop();
});

async function built(source: string) {
  const image = await images.forReference(source);
  return images.whenReady(image.id);
}

test("registers a reference on first use without waiting for its build, the operator's, and reuses the build", async () => {
  builder.ids.set("glade-welcome:dev", "sha256:aaa");
  builder.buildMs = 300;

  const first = await images.forReference("glade-welcome:dev");
  assert.notEqual(first.status, "ready", "the build goes on after forReference returns");
  const ready = await images.whenReady(first.id);
  const again = await images.forReference("glade-welcome:dev");

  assert.equal(ready.status, "ready");
  assert.equal(ready.owner, null);
  assert.deepEqual(ready.command, ["node", "/opt/welcome/main.ts"]);
  assert.equal(again.id, first.id);
  assert.equal(again.status, "ready");
  assert.equal(builder.builds.length, 1);
  assert.deepEqual(registered, ["glade-welcome:dev"], "through image.register, once");
});

test("callers at once share one build", async () => {
  builder.ids.set("tool:1", "sha256:bbb");
  builder.buildMs = 300;

  const all = await Promise.all(Array.from({ length: 4 }, () => built("tool:1")));

  assert.equal(new Set(all.map((i) => i.id)).size, 1);
  assert.ok(all.every((i) => i.status === "ready"));
  assert.equal(builder.builds.length, 1);
});

test("builds again when the reference names another image", async () => {
  builder.ids.set("tool:2", "sha256:ccc");
  const before = await built("tool:2");

  builder.ids.set("tool:2", "sha256:ddd");
  const after = await built("tool:2");

  assert.notEqual(after.id, before.id);
  assert.equal(builder.builds.length, 2);
});

test("a build that failed says why, and is tried again on the next use", async () => {
  builder.ids.set("tool:3", "sha256:eee");
  builder.failNext = true;

  const failed = await built("tool:3");
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /the Rex release list didn't answer/);
  const retried = await built("tool:3");

  assert.equal(retried.status, "ready");
  assert.equal(builder.builds.length, 2);
});

test("an image the engine doesn't have and can't pull, a bad reference and a denial are refused", async () => {
  const conflict = (e: unknown) => e instanceof ServiceError && e.status === 409;
  await assert.rejects(images.forReference("nowhere:1"), conflict);
  await assert.rejects(images.forReference("Not A Reference"), (e: unknown) => {
    return e instanceof ServiceError && e.status === 400;
  });

  builder.ids.set("forbidden/tool:1", "sha256:fff");
  await assert.rejects(images.forReference("forbidden/tool:1"), Denied);
  assert.equal(builder.builds.length, 0);
});
