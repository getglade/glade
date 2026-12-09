import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { defineExtension, Denied, type CoreServices } from "@glade/core";
import { createExtensionHost } from "../apps/server/src/extensions/host.ts";
import { Harness, until, type TestKey } from "./harness.ts";

const REFUSED = "Error: server refused the connection: ";
/** More than the 123 bytes a WebSocket close frame's reason holds, in two-byte characters. */
const LONG_REFUSAL = "é".repeat(70);

describe("connecting with an SSH key", { concurrency: false }, () => {
  describe("with no extension acting on caller.connect", () => {
    let h: Harness;
    let stranger: TestKey;

    before(async () => {
      h = await Harness.start({ noAutostart: true });
      stranger = await h.key("stranger");
    });
    after(async () => {
      await h?.stop();
    });

    it("any key connects, as its own owner with nothing yet", async () => {
      const out = JSON.parse(await h.rexOk(["session", "list", "--json"], { key: stranger }));
      assert.deepEqual(out.sessions, []);
    });
  });

  describe("with an extension on caller.connect", () => {
    let h: Harness;
    let denied: TestKey;
    let wordy: TestKey;
    let broken: TestKey;
    let allowed: TestKey;
    const seen: string[] = [];

    before(async () => {
      const gate = defineExtension("gate", (g) => {
        g.on("caller.connect", async (c) => {
          const p = c.input.principal;
          seen.push(`${p.kind} ${p.owner}`);
          if (p.owner === denied.fingerprint) {
            throw new Denied("Invite only. Send the operator your key.");
          }
          if (p.owner === wordy.fingerprint) {
            throw new Denied(LONG_REFUSAL);
          }
          if (p.owner === broken.fingerprint) {
            throw new Error("the allow list is unreachable");
          }
        });
      });
      h = await Harness.start({
        noAutostart: true,
        extensions: ({ store, publicUrl }) => {
          return createExtensionHost({ db: store.db, extensions: [gate], publicUrl });
        },
      });
      denied = await h.key("denied");
      wordy = await h.key("wordy");
      broken = await h.key("broken");
      allowed = await h.key("allowed");
    });
    after(async () => {
      await h?.stop();
    });

    it("a Denied refuses the connection with its message", async () => {
      const r = await h.rex(["session", "list", "--json"], { key: denied });

      assert.notEqual(r.code, 0);
      assert.ok(`${r.stderr}`.includes(`${REFUSED}Invite only. Send the operator your key.`), r.stderr);
    });

    it("cuts a refusal too long for a close frame between characters", async () => {
      const r = await h.rex(["session", "list", "--json"], { key: wordy });

      assert.notEqual(r.code, 0);
      const shown = /server refused the connection: (é+)/.exec(r.stderr)?.[1];
      assert.equal(shown, "é".repeat(61), r.stderr);
    });

    it("an extension's failure lets the connection go ahead", async () => {
      const out = JSON.parse(await h.rexOk(["session", "list", "--json"], { key: broken }));
      assert.deepEqual(out.sessions, []);
    });

    it("letting a key in answers it with the key's sessions", async () => {
      const out = JSON.parse(await h.rexOk(["session", "list", "--json"], { key: allowed }));
      assert.deepEqual(out.sessions, []);
      assert.ok(seen.includes(`owner ${allowed.fingerprint}`));
    });
  });
});

describe("connecting with an SSH key, with an extension's API middleware", { concurrency: false }, () => {
  let h: Harness;
  let laptop: TestKey;
  let desktop: TestKey;
  let banned: TestKey;
  let stranger: TestKey;
  const ACCOUNT = "account:ada";
  const owners = new Map<string, string>();
  const ran: string[] = [];
  const connected: string[] = [];
  let core: CoreServices | undefined;

  before(async () => {
    const accounts = defineExtension("accounts", (g) => {
      g.api.use(async (c, next) => {
        const evidence = c.var.evidence;
        if (evidence.via !== "ssh") {
          c.set("principal", { kind: "operator" });
          return next();
        }

        core = c.var.core;
        const fingerprint = evidence.key.fingerprint;
        ran.push(fingerprint);
        if (fingerprint === banned.fingerprint) {
          throw new Denied("This key is banned.");
        }
        const owner = owners.get(fingerprint);
        if (owner !== undefined) {
          c.set("principal", { kind: "owner", owner });
        }
        await next();
      });
      g.on("caller.connect", async (c) => {
        connected.push(c.input.principal.owner);
      });
    });
    h = await Harness.start({
      noAutostart: true,
      extensions: ({ store, publicUrl }) => {
        return createExtensionHost({ db: store.db, extensions: [accounts], publicUrl });
      },
    });
    laptop = await h.key("laptop");
    desktop = await h.key("desktop");
    banned = await h.key("banned");
    stranger = await h.key("stranger");
    owners.set(laptop.fingerprint, ACCOUNT);
    owners.set(desktop.fingerprint, ACCOUNT);
  });
  after(async () => {
    await h?.stop();
  });

  it("the middleware says who each key is, on every request a command makes", async () => {
    ran.length = 0;
    await h.rexOk(["session", "list", "--json"], { key: laptop });
    await h.rexOk(["session", "list", "--json"], { key: desktop });

    assert.deepEqual(connected, [ACCOUNT, ACCOUNT]);
    const forLaptop = ran.filter((fingerprint) => fingerprint === laptop.fingerprint);
    assert.ok(forLaptop.length >= 2, `it ran ${forLaptop.length} time(s) for one command`);
  });

  it("a key it refuses is refused with its message", async () => {
    const r = await h.rex(["session", "list", "--json"], { key: banned });

    assert.notEqual(r.code, 0);
    assert.ok(`${r.stderr}`.includes(`${REFUSED}This key is banned.`), r.stderr);
  });

  it("a key it says nothing about is refused", async () => {
    const r = await h.rex(["session", "list", "--json"], { key: stranger });

    assert.notEqual(r.code, 0);
    assert.ok(`${r.stderr}`.includes(`${REFUSED}This server doesn't know this key.`), r.stderr);
  });

  it("a key that becomes another owner takes its open connections along", async () => {
    const moved: string[] = [];
    const told: string[] = [];
    const caller = { fingerprint: laptop.fingerprint, algo: "ssh-ed25519" };
    const open = {
      clientId: "client:open",
      fingerprint: laptop.fingerprint,
      owner: () => moved.at(-1) ?? ACCOUNT,
      ownerIs: (owner: string) => {
        moved.push(owner);
      },
      recheck: () => {
        void h.gateway.link.call("sessions.list", { caller: { ...caller, owner: open.owner() } });
      },
      sessionCreated: (session: { session_id: string }) => {
        told.push(session.session_id);
      },
      sessionDestroyed: () => {},
      disconnect: () => {},
    };
    h.gateway.clients.add(open);
    owners.set(laptop.fingerprint, "account:grace");

    await h.gateway.link.call("sessions.list", { caller: { ...caller, owner: ACCOUNT } });
    await until(
      async () => moved.length > 0,
      5_000,
      () => "the gateway never heard of the new owner",
    );
    assert.deepEqual(moved, ["account:grace"]);

    h.gateway.clients.sessionCreated("account:grace", { session_id: "session:new", label: "new" }, "leaf-1");
    h.gateway.clients.sessionCreated(ACCOUNT, { session_id: "session:old", label: "old" }, "leaf-2");
    assert.deepEqual(told, ["session:new"]);

    owners.set(laptop.fingerprint, "account:hopper");
    core!.keys.changed(laptop.fingerprint);
    await until(
      async () => moved.length > 1,
      5_000,
      () => "saying the key changed didn't move its connection",
    );
    assert.deepEqual(moved, ["account:grace", "account:hopper"]);
    h.gateway.clients.remove(open);
  });
});

describe("opening a new session from Rex", { concurrency: false }, () => {
  let h: Harness;
  let member: TestKey;
  let broken: TestKey;
  const seen: { caller: string; label?: string }[] = [];
  const sessionsOf = async (key: TestKey) => {
    return JSON.parse(await h.rexOk(["session", "list", "--json"], { key })).sessions;
  };

  before(async () => {
    const sessions = defineExtension("sessions", (g) => {
      g.on("caller.connect", async (_c) => {});
      g.on("session.create", async (c) => {
        const p = c.input.principal;
        seen.push({ caller: p.owner, ...(c.input.label === undefined ? {} : { label: c.input.label }) });
        if (c.input.label === "denied") {
          throw new Denied("No new sessions on this plan.");
        }
        if (p.owner === broken.fingerprint) {
          throw new Error("the plan service is down");
        }
      });
    });
    h = await Harness.start({
      noAutostart: true,
      extensions: ({ store, publicUrl }) => {
        return createExtensionHost({ db: store.db, extensions: [sessions], publicUrl });
      },
    });
    member = await h.key("member");
    broken = await h.key("broken");
  });
  after(async () => {
    await h?.stop();
  });

  it("runs session.create with the caller and the label it asked for; a Denied refuses with its message", async () => {
    const r = await h.rex(["new", "denied", "--json"], { key: member });

    assert.notEqual(r.code, 0);
    assert.ok(`${r.stdout}${r.stderr}`.includes("No new sessions on this plan."), r.stderr);
    assert.deepEqual(seen.at(-1), { caller: member.fingerprint, label: "denied" });
    assert.deepEqual(await sessionsOf(member), []);
  });

  it("fails closed: an extension's failure refuses the session, and nothing is made", async () => {
    const r = await h.rex(["new", "--json"], { key: broken });

    assert.notEqual(r.code, 0);
    assert.deepEqual(await sessionsOf(broken), []);
    assert.deepEqual(await h.store.leavesOf(broken.fingerprint), []);
  });
});
