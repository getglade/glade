import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { createExtensionHost, type ExtensionSource } from "../../src/extensions/host.ts";
import {
  ACTION_TIMEOUT_MS,
  defineExtension,
  Denied,
  ServiceError,
  type ActionMap,
  type ActionName,
  type Extension,
  type ExtensionHost,
  type GladeExtensionApi,
  type Handler,
  type ActionHandler,
} from "@glade/core";
import { fakeTime, realTime, whileTimePasses } from "../../../../tests/fake-time.ts";
import { createTestDb, PUBLIC_URL, recordingCore, type TestDb } from "./helpers.ts";

let t: TestDb;
before(async () => {
  t = await createTestDb();
});
after(async () => {
  await t.drop();
});

const UNAVAILABLE = "This can't be checked right now. Try again in a few minutes.";
const leaf = {
  id: "l1",
  owner: "a1",
  name: "box",
  provider: "local",
  imageId: "img",
  size: { cpu: 1, memoryMb: 1024, diskGb: 10 },
  state: "stopped",
  rexSocket: "/run/glade/rex.sock",
  createdAt: "2026-12-05T00:00:00.000Z",
  updatedAt: "2026-12-05T00:00:00.000Z",
} as const;
const inputs: { [N in ActionName]: ActionMap[N] } = {
  "leaf.create": {
    owner: "a1",
    name: "box",
    provider: "local",
    size: { cpu: 1, memoryMb: 1024, diskGb: 10 },
    imageId: "img",
  },
  "leaf.start": { leaf: { ...leaf }, reason: "wake" },
  "image.register": { owner: "a1", source: "docker.io/library/alpine" },
  "caller.connect": { principal: { kind: "owner", owner: "SHA256:ada" } },
  "session.create": { principal: { kind: "owner", owner: "SHA256:ada" }, label: "dev" },
};
/** Actions that go ahead when a handler fails. */
const FAILS_OPEN = new Set<ActionName>(["leaf.start", "caller.connect"]);
const ACTIONS = Object.keys(inputs) as ActionName[];

/** Runs `action` with an action that records that it ran and returns "done". */
async function attempt(h: Pick<ExtensionHost, "run">, action: ActionName, log: string[] = []) {
  return h.run(action, inputs[action] as never, async () => {
    log.push("action");
    return "done";
  });
}

function deniedWith(message: string) {
  return (e: unknown) => {
    return e instanceof Denied && e.status === 403 && e.code === "denied" && e.message === message;
  };
}

function only<N extends ActionName>(name: string, action: N, handler: Handler<N>): Extension {
  return defineExtension(name, (g) => {
    g.on(action, handler);
  });
}

const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((h) => h.stop()));
});

async function host(extensions: ExtensionSource[], publicUrl = PUBLIC_URL) {
  const h = await createExtensionHost({ db: t.db, extensions, publicUrl });
  running.push(h);
  h.start(recordingCore());
  return h;
}

function slug(action: ActionName): string {
  return action.replace(".", "-");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("actions", () => {
  test("runs in extension load order, then registration order, then the action", async () => {
    const log: string[] = [];
    const wrap = (name: string): ActionHandler<"leaf.create"> => {
      return async () => {
        log.push(name);
      };
    };
    const a = defineExtension("ext-a", (g) => {
      g.on("leaf.create", wrap("a1"));
      g.on("leaf.create", wrap("a2"));
    });
    const b = defineExtension("ext-b", (g) => {
      g.on("leaf.create", wrap("b1"));
    });
    const h = await host([a, b]);

    assert.equal(await attempt(h, "leaf.create", log), "done");
    const expected = ["a1", "a2", "b1", "action"];
    assert.deepEqual(log, expected);
    assert.equal(await attempt(h, "leaf.start"), "done");
  });

  test("a deny stops the chain: the action never runs, and the caller gets 403 denied", async () => {
    for (const action of ACTIONS) {
      const log: string[] = [];
      const no = only(`no-${slug(action)}`, action, async () => {
        throw new Denied("out of hours");
      });
      const later = only(`later-${slug(action)}`, action, async (_c) => {
        log.push("later");
      });
      const h = await host([no, later]);

      await assert.rejects(attempt(h, action, log), deniedWith("out of hours"), action);
      assert.deepEqual(log, [], action);
    }
  });

  test("Denied takes an absolute http(s) link, and with it a short printable code with no spaces", () => {
    const upgrade = new Denied("No hours left.", { link: "https://billing.example.com/plans?from=glade" });
    assert.equal(upgrade.message, "No hours left.");
    assert.equal(upgrade.link, "https://billing.example.com/plans?from=glade");
    assert.equal(new Denied("No.").link, undefined);

    const notHttpLinks = [
      "/v1/x/billing/plans",
      "billing.example.com",
      "javascript:alert(1)",
      "ftp://example.com/",
    ];
    for (const bad of notHttpLinks) {
      assert.throws(() => new Denied("No.", { link: bad }), /absolute http\(s\) URL/, bad);
    }

    const device = new Denied("Enter the code.", {
      link: "https://github.com/login/device",
      userCode: "WDJB-MJHT",
    });
    assert.equal(device.userCode, "WDJB-MJHT");
    assert.equal(new Denied("No.", { link: "https://example.com/" }).userCode, undefined);
    assert.equal(
      new Denied("No.", { link: "https://example.com/", userCode: "x".repeat(64) }).userCode?.length,
      64,
    );
    assert.equal(new Denied("No.", { link: "https://example.com/", userCode: "ÄÖ-12" }).userCode, "ÄÖ-12");

    const notCodes = ["", "x".repeat(65), "WDJB MJHT", "WDJB\tMJHT", "WDJB\nMJHT", "\x1b[2J", "a​b"];
    for (const bad of notCodes) {
      const make = () => new Denied("No.", { link: "https://example.com/", userCode: bad });
      assert.throws(make, /userCode must be 1 to 64 characters/, JSON.stringify(bad));
    }
    assert.throws(() => new Denied("No.", { userCode: "WDJB-MJHT" }), /userCode needs a link/);
  });

  test("a throw denies leaf.create, image.register and session.create, and lets leaf.start and caller.connect go ahead", async () => {
    for (const action of ACTIONS) {
      const log: string[] = [];
      const boom = only(`boom-${slug(action)}`, action, async () => {
        throw new Error("billing is down");
      });
      const later = only(`later-${slug(action)}`, action, async (_c) => {
        log.push("later");
      });
      const h = await host([boom, later]);

      if (FAILS_OPEN.has(action)) {
        assert.equal(await attempt(h, action, log), "done");
        assert.deepEqual(log, ["later", "action"]);
      } else {
        await assert.rejects(attempt(h, action, log), deniedWith(UNAVAILABLE), action);
        assert.deepEqual(log, [], action);
      }
    }
  });

  test("only Denied denies: another error, even a 403 ServiceError, is a failure", async () => {
    const lookalike = only("lookalike", "leaf.create", async () => {
      throw new ServiceError(403, "denied", "secret details");
    });
    const h = await host([lookalike]);
    await assert.rejects(attempt(h, "leaf.create"), deniedWith(UNAVAILABLE));
  });

  test("a handler past the action's budget follows the same rule, and the action's own time isn't counted", async () => {
    const slow = defineExtension("slow", (g) => {
      g.on("leaf.create", () => new Promise<void>(() => {}));
      g.on("leaf.start", () => new Promise<void>(() => {}));
    });
    const h = await host([slow]);
    fakeTime();

    try {
      const log: string[] = [];
      const refused = assert.rejects(attempt(h, "leaf.create", log), deniedWith(UNAVAILABLE));
      await whileTimePasses(refused, 60_000);
      assert.deepEqual(log, []);

      const ran = h.run("leaf.start", inputs["leaf.start"], async () => {
        await sleep(10 * ACTION_TIMEOUT_MS);
        return "slow but fine";
      });
      assert.equal(await whileTimePasses(ran, 600_000), "slow but fine");
    } finally {
      realTime();
    }
  });

  test("the context is a frozen copy: a handler can't change what the core does", async () => {
    const checks: string[] = [];
    const meddler = only("meddler", "leaf.create", async (c) => {
      assert.equal(c.action, "leaf.create");
      assert.ok(Object.isFrozen(c));
      assert.ok(Object.isFrozen(c.input));
      assert.ok(Object.isFrozen(c.input.size));
      assert.throws(() => {
        (c.input as { name: string }).name = "renamed";
      }, TypeError);
      assert.throws(() => {
        (c.input.size as { cpu: number }).cpu = 64;
      }, TypeError);
      checks.push("checked");
    });
    const h = await host([meddler]);

    const input = structuredClone(inputs["leaf.create"]);
    const result = await h.run("leaf.create", input, async () => `${input.name} ${input.size.cpu}`);
    assert.equal(result, "box 1");
    assert.deepEqual(checks, ["checked"]);
    assert.ok(
      !Object.isFrozen(input) && !Object.isFrozen(input.size),
      "the caller's own object isn't frozen",
    );
  });
});

describe("loading", () => {
  test("registration after setup throws; a route added after setup is refused when mounted", async () => {
    let saved: GladeExtensionApi | undefined;
    const ext = defineExtension("late", (g) => {
      saved = g;
    });
    const h = await host([ext]);
    assert.throws(() => saved!.on("leaf.create", () => {}), /during setup/);
    assert.throws(() => saved!.on("leaf.started", () => {}), /during setup/);
    assert.throws(() => saved!.leaf.credentials("x", () => 1), /during setup/);
    assert.throws(() => saved!.routesFor("public"), /routesFor must be called during setup/);
    assert.throws(() => saved!.onStop(() => {}), /onStop must be called during setup/);
    assert.equal(h.routes().length, 1);
    saved!.routes.get("/x", (c) => c.text("late"));
    assert.throws(() => h.routes(), /extension "late": routes must be added during setup/);
  });

  test("registration in an async setup counts until it resolves", async () => {
    const ext = defineExtension("async", async (g) => {
      await new Promise((r) => setTimeout(r, 10));
      g.on("leaf.create", async () => {
        throw new Denied("async");
      });
    });
    const h = await host([ext]);
    await assert.rejects(attempt(h, "leaf.create"), deniedWith("async"));
  });

  test("unknown names and wrong values throw at load", async () => {
    type Loose = (...args: unknown[]) => unknown;
    const cases: [string, (g: GladeExtensionApi) => void, RegExp][] = [
      [
        "action",
        (g) => g.on("leaf.resize" as never, (() => {}) as never),
        /unknown action or event "leaf.resize"/,
      ],
      ["handler", (g) => g.on("leaf.create", "next" as never), /must be a function/],
      [
        "event",
        (g) => g.on("leaf.exploded" as never, (() => {}) as never),
        /unknown action or event "leaf.exploded"/,
      ],
      ["public-mixed", (g) => (g.routesFor as Loose)("public", "owner"), /"public" stands alone/],
      [
        "unknown-caller",
        (g) => (g.routesFor as Loose)("leaf"),
        /unknown caller "leaf" \(known: owner, operator, public\)/,
      ],
      ["no-caller", (g) => (g.routesFor as Loose)(), /routesFor needs at least one caller/],
      ["stop-handler", (g) => (g.onStop as Loose)("close"), /the onStop handler must be a function/],
    ];
    for (const [what, setup, re] of cases) {
      await assert.rejects(host([defineExtension(`bad-${what}`, setup)]), re, what);
    }
  });

  test("a bad name, a duplicate extension or a non-extension module throws", async () => {
    await assert.rejects(host([{ name: "Bad_Name", setup: () => {} } as Extension]), /must match/);
    const e = defineExtension("twice", () => {});
    await assert.rejects(host([e, e]), /listed twice/);
    await assert.rejects(host([{ name: "x" } as unknown as Extension]), /not an extension/);
  });
});

describe("routes", () => {
  test("routesFor gives the same app for the same callers in any order; publicUrl has no trailing slash", async () => {
    const seen: Record<string, unknown> = {};
    const ext = defineExtension("callers", (g) => {
      const open = g.routesFor("public");
      seen.samePublic = g.routesFor("public") === open;
      seen.sameDefault = g.routesFor("operator", "owner") === (g.routes as unknown);
      seen.sameOwner = g.routesFor("owner") === g.routesFor("owner");
      seen.publicUrl = g.publicUrl;
    });
    const h = await host([ext], "https://glade.example.com/");

    assert.deepEqual(seen, {
      samePublic: true,
      sameDefault: true,
      sameOwner: true,
      publicUrl: "https://glade.example.com",
    });
    const mounted = h.routes().map((m) => m.callers.join("+"));
    assert.deepEqual(mounted, ["owner+operator", "public", "owner"]);
  });
});

describe("credentials", () => {
  const leaf = { id: "l1", owner: "a1" };

  test("a handler's failure never reaches the leaf, and a value that isn't JSON is refused", async () => {
    const ext = defineExtension("creds", (g) => {
      g.leaf.credentials("broken", () => {
        throw new Error("secret detail");
      });
      g.leaf.credentials("not-json", () => undefined);
    });
    const h = await host([ext]);

    const unavailable = (name: string) => ({ ok: false, error: `credentials "${name}" are unavailable` });
    assert.deepEqual(await h.credentials("broken", leaf), unavailable("broken"));
    assert.deepEqual(await h.credentials("not-json", leaf), unavailable("not-json"));
  });

  test("a handler that never answers is given up on: the leaf is told the credentials are unavailable", async () => {
    const ext = defineExtension("slow-creds", (g) => {
      g.leaf.credentials("slow", () => new Promise(() => {}));
    });
    const h = await host([ext]);
    fakeTime();

    try {
      const answer = await whileTimePasses(h.credentials("slow", leaf), 120_000);
      assert.deepEqual(answer, { ok: false, error: 'credentials "slow" are unavailable' });
    } finally {
      realTime();
    }
  });

  test("a name registered by two extensions throws at load", async () => {
    const a = defineExtension("cred-a", (g) => g.leaf.credentials("home", () => 1));
    const b = defineExtension("cred-b", (g) => g.leaf.credentials("home", () => 2));
    await assert.rejects(host([a, b]), /credentials "home" are already registered by "cred-a"/);
  });
});

describe("leaf hooks", () => {
  test("the API has no leaf.hook: an image owns its hooks", async () => {
    let leafApi: object | undefined;
    await host([
      defineExtension("looks", (g) => {
        leafApi = g.leaf;
      }),
    ]);
    assert.deepEqual(Object.keys(leafApi ?? {}), ["credentials"]);
  });
});

describe("stopping", () => {
  test("onStop handlers run when the host stops, last loaded first, each once, whatever one of them throws", async () => {
    const stopped: string[] = [];
    const first = defineExtension("first", (g) => {
      g.onStop(() => {
        stopped.push("first");
      });
    });
    const broken = defineExtension("broken", (g) => {
      g.onStop(() => {
        throw new Error("the socket was already closed");
      });
    });
    const last = defineExtension("last", (g) => {
      g.onStop(async () => {
        await sleep(5);
        stopped.push("last");
      });
    });
    const h = await host([first, broken, last]);
    assert.deepEqual(stopped, []);

    await h.stop();
    assert.deepEqual(stopped, ["last", "first"]);
    await h.stop();
    assert.deepEqual(stopped, ["last", "first"], "each runs once");
  });

  test("an onStop handler that never returns is given up on, and the others still run", async () => {
    const stopped: string[] = [];
    const fine = defineExtension("fine", (g) => {
      g.onStop(() => {
        stopped.push("fine");
      });
    });
    const hangs = defineExtension("hangs", (g) => {
      g.onStop(() => new Promise<void>(() => {}));
    });
    const h = await host([fine, hangs]);
    fakeTime();

    try {
      await whileTimePasses(h.stop(), 120_000);
      assert.deepEqual(stopped, ["fine"]);
    } finally {
      realTime();
    }
  });
});
