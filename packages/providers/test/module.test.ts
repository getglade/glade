import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Providers, type ProviderEntry } from "../src/loaded.ts";
import { fakeTime, passTime, realTime, whileTimePasses } from "../../../tests/fake-time.ts";
import { closedChannelCount, setupCount } from "./fixtures/fake-module.ts";
import { assertProviderError } from "./contract.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-module.ts", import.meta.url));
const NOT_A_PROVIDER = fileURLToPath(new URL("./fixtures/not-a-provider.ts", import.meta.url));

const handle = { leafId: "l" };

function entry(config: Record<string, unknown> = {}): ProviderEntry {
  return { name: "fake", provider: FAKE, config };
}

describe("module providers", () => {
  it("sets the module up once per load, and keeps that instance between verbs", async () => {
    const before = setupCount();
    const providers = await Providers.load([entry()], { verbs: "lifecycle" });
    assert.equal(setupCount(), before + 1);

    const fake = providers.get("fake");
    assert.ok(fake);
    assert.equal(fake.info.name, "fake-module");
    assert.deepEqual(fake.config, {});
    const config = fake.config;
    assert.deepEqual(await fake.impl.status({ handle, config }), {
      status: "running",
      message: "fake status call 1",
    });
    assert.deepEqual(await fake.impl.status({ handle, config }), {
      status: "running",
      message: "fake status call 2",
    });
    assert.equal(setupCount(), before + 1);
  });

  it("gives the server the lifecycle verbs and the gateway only the channel", async () => {
    const stdio = [entry({ channel: "stdio" })];

    const server = await Providers.load(stdio, { verbs: "lifecycle" });
    const lifecycle = server.get("fake")!.impl;
    assert.equal(lifecycle.channel, undefined);
    assert.equal((await lifecycle.status({ handle, config: {} })).status, "running");

    const gateway = await Providers.load(stdio, { verbs: "channel" });
    const channelOnly = gateway.get("fake")!.impl;
    await assert.rejects(
      channelOnly.status({ handle, config: {} }),
      /the gateway doesn't run provider "fake"'s status/,
    );
    await assert.rejects(channelOnly.create({} as never), /the gateway doesn't run provider "fake"'s create/);
    const channel = await channelOnly.channel!({ handle, config: {} });
    channel.close();
  });

  it("times a verb out that doesn't answer", async () => {
    const providers = await Providers.load([entry({ hang: true })], { verbs: "lifecycle" });
    const fake = providers.get("fake")!;

    fakeTime();
    try {
      const refused = fake.impl.status({ handle, config: fake.config }).then(
        () => assert.fail("status should time out"),
        (e: unknown) => e,
      );
      const e = await whileTimePasses(refused, 60_000, 1_000);
      assertProviderError(e, "timeout");
      assert.match((e as Error).message, /provider "fake" didn't answer status within 10s/);
    } finally {
      realTime();
    }
  });

  it("closes a channel that opens after its timeout", async () => {
    const providers = await Providers.load([entry({ channel: "stdio", channelDelayMs: 45_000 })], {
      verbs: "channel",
    });
    const fake = providers.get("fake")!;
    const closedBefore = closedChannelCount();

    fakeTime();
    try {
      const refused = fake.impl.channel!({ handle, config: fake.config }).then(
        () => assert.fail("channel should time out"),
        (e: unknown) => e,
      );
      assertProviderError(await whileTimePasses(refused, 60_000, 1_000), "timeout");
      const closed = await passTime(30_000, {
        stepMs: 1_000,
        until: () => closedChannelCount() > closedBefore,
      });
      assert.ok(closed, "the late channel was closed");
    } finally {
      realTime();
    }
  });

  it("refuses a module that isn't a provider, naming the entry", async () => {
    const cases: [ProviderEntry, RegExp][] = [
      [
        { name: "nope", provider: NOT_A_PROVIDER },
        /provider "nope": module .*not-a-provider\.ts is not a provider \(default-export defineProvider\(setup\)\)/,
      ],
      [
        { name: "gone", provider: "/no/such/provider.ts" },
        /provider "gone": module \/no\/such\/provider\.ts failed to import/,
      ],
      [
        entry({ broken: true }),
        /provider "fake": setup in .*fake-module\.ts returned a provider with no info verb/,
      ],
      [entry({ protocol: "2.0" }), /provider "fake" speaks protocol 2\.0; this core needs 1\.x/],
      [
        entry({ channel: "stdio", noChannel: true }),
        /provider "fake" declares the stdio channel but has no channel verb/,
      ],
    ];
    for (const [given, error] of cases) {
      await assert.rejects(Providers.load([given], { verbs: "lifecycle" }), error, given.name);
    }
  });

  it("refuses an entry without exactly one of a module and an executable, or with secrets on a module", async () => {
    const cases: [unknown, RegExp][] = [
      [{ name: "x" }, /provider "x" needs exactly one of provider \(a module\) and executable/],
      [{ name: "x", provider: FAKE, executable: "/bin/true" }, /provider "x" needs exactly one of/],
      [
        { name: "x", provider: "fake-module.ts" },
        /provider "x": fake-module\.ts is not an absolute path to a module/,
      ],
      [{ name: "x", executable: "bin/p" }, /provider "x": bin\/p is not an absolute path to an executable/],
      [
        { name: "x", provider: FAKE, secrets: { KEY: "v" } },
        /provider "x": secrets are only for an executable/,
      ],
    ];
    for (const [given, error] of cases) {
      await assert.rejects(Providers.load([given as ProviderEntry], { verbs: "lifecycle" }), error);
    }
  });
});
