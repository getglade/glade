import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrebuiltImage } from "@glade/config";
import { ServiceError, type ExtensionHost, type ImageRecord } from "@glade/core";
import type { Capabilities } from "@glade/providers";
import { Images } from "../../src/images/index.ts";
import { declareImages, ensurePrebuiltImages, type PrebuiltRecords } from "../../src/images/prebuilt.ts";
import { PREBUILT_SOURCE } from "../../src/images/service.ts";
import { parseBuildArgs, UsageError } from "../../src/images/prebuild.ts";
import type { Db } from "../../src/store/index.ts";

class FakeRecords implements PrebuiltRecords {
  rows: ImageRecord[] = [];
  inserts = 0;
  updates = 0;

  async find(name: string): Promise<ImageRecord | undefined> {
    const matching = this.rows.filter((r) => {
      return r.owner === null && r.source === PREBUILT_SOURCE && r.name === name;
    });
    return matching.at(-1);
  }

  async insert(image: PrebuiltImage): Promise<ImageRecord> {
    this.inserts += 1;
    const record: ImageRecord = {
      id: `img_${this.rows.length + 1}`,
      owner: null,
      name: image.name,
      source: PREBUILT_SOURCE,
      status: "ready",
      artifacts: structuredClone(image.artifacts),
      ...(image.command ? { command: [...image.command] } : {}),
      createdAt: new Date().toISOString(),
    };
    this.rows.push(record);
    return record;
  }

  async update(id: string, image: PrebuiltImage): Promise<ImageRecord> {
    this.updates += 1;
    const record = this.rows.find((r) => r.id === id);
    if (!record) {
      throw new Error(`no ${id}`);
    }
    record.status = "ready";
    record.artifacts = structuredClone(image.artifacts);
    delete record.command;
    delete record.error;
    if (image.command) {
      record.command = [...image.command];
    }
    return record;
  }
}

const ALPINE: PrebuiltImage = {
  name: "alpine",
  artifacts: [
    { kind: "oci", ref: "registry.test/glade/alpine@sha256:aa", arch: "amd64" },
    { kind: "oci", ref: "registry.test/glade/alpine@sha256:bb", arch: "arm64" },
  ],
};
const NODE: PrebuiltImage = {
  name: "node",
  artifacts: [{ kind: "oci", ref: "registry.test/glade/node@sha256:cc", arch: "arm64" }],
  command: ["node"],
};

function providersWith(caps: Capabilities[]) {
  return {
    list: () => caps.map((capabilities, i) => ({ name: `p${i}`, info: { capabilities } })),
  };
}

const ARM_OCI = { images: ["oci"], arch: ["arm64"] } as unknown as Capabilities;

test("startup records each declared image as a ready operator image, once", async () => {
  const records = new FakeRecords();
  const providers = providersWith([ARM_OCI]);

  const first = await ensurePrebuiltImages(records, providers, [ALPINE, NODE], "node");
  assert.equal(first.name, "node");
  assert.equal(first.owner, null);
  assert.equal(first.status, "ready");
  assert.deepEqual(first.command, ["node"]);
  assert.equal(records.inserts, 2);

  const again = await ensurePrebuiltImages(records, providers, [ALPINE, NODE], "node");
  assert.equal(again.id, first.id);
  assert.equal(records.inserts, 2, "a restart with the same config adds nothing");
  assert.equal(records.updates, 0, "and changes nothing");
});

test("changed artifacts or command update the record in place, keeping its ID", async () => {
  const records = new FakeRecords();
  const before = await declareImages(records, [ALPINE]);
  const id = before.get("alpine")!.id;

  const pushedAgain: PrebuiltImage = {
    name: "alpine",
    artifacts: [{ kind: "oci", ref: "registry.test/glade/alpine@sha256:dd", arch: "arm64" }],
    command: ["/bin/sh", "-l"],
  };
  const after = await declareImages(records, [pushedAgain]);
  const record = after.get("alpine")!;
  assert.equal(record.id, id);
  assert.deepEqual(record.artifacts, pushedAgain.artifacts);
  assert.deepEqual(record.command, ["/bin/sh", "-l"]);
  assert.equal(records.updates, 1);

  const withoutCommand = await declareImages(records, [{ ...pushedAgain, command: undefined }]);
  assert.equal(withoutCommand.get("alpine")!.command, undefined);
  assert.equal(records.updates, 2);
});

test("a record that isn't ready is made ready; another operator image of that name is left alone", async () => {
  const records = new FakeRecords();
  records.rows.push({
    id: "img_built",
    owner: null,
    name: "alpine",
    source: "alpine:3.23",
    status: "ready",
    artifacts: [],
    createdAt: new Date().toISOString(),
  });
  const declared = await declareImages(records, [ALPINE]);
  assert.notEqual(declared.get("alpine")!.id, "img_built");
  assert.equal(records.inserts, 1);

  const record = records.rows.find((r) => r.id === declared.get("alpine")!.id)!;
  record.status = "failed";
  record.error = "a build was queued";
  await declareImages(records, [ALPINE]);
  assert.equal(record.status, "ready");
  assert.equal(record.error, undefined);
  assert.equal(records.updates, 1);
});

test("the default image must be one of the declared images", async () => {
  const records = new FakeRecords();
  await assert.rejects(
    ensurePrebuiltImages(records, providersWith([ARM_OCI]), [ALPINE], "ubuntu"),
    /the default image ubuntu isn't among the configured images/,
  );
});

function lookupDb(rows: unknown[]): Db {
  const query = {
    from: () => query,
    where: () => query,
    limit: async () => rows,
  };
  return { select: () => query } as unknown as Db;
}

test("without a builder, a reference that names a prebuilt image gets it", async () => {
  const row = {
    id: "img_harness",
    owner: null,
    name: "harness",
    source: PREBUILT_SOURCE,
    digest: null,
    status: "ready",
    artifacts: [{ kind: "oci", ref: "registry.test/harness@sha256:" + "a".repeat(64), arch: "amd64" }],
    command: null,
    error: null,
    createdAt: new Date("2026-12-08T00:00:00Z"),
  };
  const images = new Images({ db: lookupDb([row]), host: {} as ExtensionHost });

  const image = await images.forReference("harness");
  assert.equal(image.id, "img_harness");
  assert.equal(image.status, "ready");
});

test("without a builder, registering by source and building for a reference are refused", async () => {
  const images = new Images({ db: lookupDb([]), host: {} as ExtensionHost });

  const refused = (e: unknown) => {
    assert.ok(e instanceof ServiceError);
    assert.equal(e.status, 409);
    assert.equal(e.code, "images_prebuilt");
    assert.match(e.message, /runs only the images in its config; it doesn't build/);
    return true;
  };
  await assert.rejects(images.register(null, { name: "alpine", source: "alpine:3.23" }), refused);
  await assert.rejects(images.forReference("alpine:3.23"), refused);
});

test("image:build reads its arguments", () => {
  const args = parseBuildArgs(["alpine:3.23", "--arch", "arm64,amd64", "--registry", "registry.test/glade"]);
  assert.deepEqual(args, {
    source: "alpine:3.23",
    name: "alpine-3.23",
    arches: ["arm64", "amd64"],
    registry: "registry.test/glade",
    local: false,
    welcome: true,
  });

  const local = parseBuildArgs(["alpine:3.23", "--name", "base", "--local", "--no-welcome"]);
  assert.equal(local.name, "base");
  assert.equal(local.local, true);
  assert.equal(local.registry, undefined);
  assert.equal(local.welcome, false);
  assert.equal(local.arches.length, 1);

  const bad: Array<[string[], RegExp]> = [
    [["--local"], /Name one source image/],
    [["alpine:3.23"], /--registry host\/path, or --local/],
    [["alpine:3.23", "--local", "--registry", "r.test/g"], /not both/],
    [["alpine:3.23", "--local", "--arch", "riscv64"], /not "riscv64"/],
    [["alpine:3.23", "--local", "--name", "Base Image"], /--name "Base Image" must be/],
    [["alpine:3.23", "--local", "--push"], /Unknown option/],
    [["alpine:3.23", "--local", "--no-extensions"], /Unknown option/],
  ];
  for (const [argv, message] of bad) {
    assert.throws(
      () => parseBuildArgs(argv),
      (e: unknown) => {
        return e instanceof UsageError && message.test(e.message);
      },
    );
  }
});
