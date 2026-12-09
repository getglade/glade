import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { defineExtension, Denied, ServiceError, type Evidence, type Principal } from "@glade/core";
import { LEAF_OF_CALLER, startHarness, type Harness } from "./harness.ts";

const key = (name: string) => ({ fingerprint: `SHA256:${name}`, algo: "ssh-ed25519" });
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

describe("with no API middleware", () => {
  let h: Harness;

  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  test("the core says who calls: the operator over HTTP, and a key's own owner for Rex", async () => {
    const me = await h.call("GET", "/v1/me");
    assert.deepEqual(me.body, { kind: "operator" });

    const ada = key("ada");
    assert.deepEqual(await h.api.rexCaller(ada), { kind: "owner", owner: ada.fingerprint });
  });

  test("the path Rex requests run on isn't served over HTTP", async () => {
    const r = await h.call("GET", "/v1/rex/caller");
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "not_found");
  });
});

describe("with API middleware", () => {
  let h: Harness;
  const seen: Evidence[] = [];
  const ran: string[] = [];
  /** What the next request's middleware sets, in place of what it would work out. */
  let force: Principal | undefined;

  const accounts = defineExtension("accounts", (glade) => {
    const tokens: Record<string, Principal> = {
      "ada-token": { kind: "owner", owner: "account:ada" },
      "root-token": { kind: "operator" },
    };
    const keys: Record<string, string> = {
      "SHA256:laptop": "account:ada",
      "SHA256:desktop": "account:ada",
    };

    glade.api.use(async (c, next) => {
      ran.push("accounts");
      const evidence = c.var.evidence;
      seen.push(evidence);
      assert.equal(typeof c.var.core.leaves.list, "function");

      if (force !== undefined) {
        c.set("principal", force);
        force = undefined;
        return next();
      }

      if (evidence.via === "ssh") {
        if (evidence.key.fingerprint === "SHA256:banned") {
          throw new Denied("This key is banned.");
        }
        if (evidence.key.fingerprint === "SHA256:redirected") {
          return c.redirect("https://example.com/sign-in");
        }
        const owner = keys[evidence.key.fingerprint];
        if (owner !== undefined) {
          c.set("principal", { kind: "owner", owner });
        }
        return next();
      }

      if (evidence.via === "leaf") {
        if (evidence.owner === "account:suspended") {
          return c.json({ error: { code: "suspended", message: "This account is suspended." } }, 403);
        }
        c.set("principal", { kind: "operator" });
        return next();
      }

      const token = c.req.header("authorization")?.replace(/^Bearer /, "");
      if (token === "expired-token") {
        c.header("www-authenticate", "Bearer");
        return c.json({ error: { code: "expired", message: "That token expired." } }, 401);
      }
      const principal = token === undefined ? undefined : tokens[token];
      if (principal !== undefined) {
        c.set("principal", principal);
        c.header("x-signed-in", "yes");
      }
      await next();
    });

    glade.routesFor("public").get("/sign-in", (c) => {
      return c.json({ principal: c.var.principal ?? null });
    });
  });

  const second = defineExtension("second", (glade) => {
    glade.api.use(async (c, next) => {
      ran.push(`second saw ${c.var.principal?.kind ?? "nobody"}`);
      await next();
    });
    glade.routes.get("/who", (c) => c.json({ principal: c.var.principal }));
  });

  before(async () => {
    h = await startHarness({ extensions: () => [accounts, second] });
  });
  after(async () => {
    await h.close();
  });

  test("a request nobody vouched for is refused with 401, and still reaches public routes", async () => {
    const leaves = await h.call("GET", "/v1/leaves");
    assert.equal(leaves.status, 401);
    assert.equal(leaves.body.error.code, "unauthenticated");
    const theirs = await h.call("GET", "/v1/x/second/who");
    assert.equal(theirs.status, 401);

    assert.equal((await h.call("GET", "/v1/openapi.json")).status, 200);
    const signIn = await h.call("GET", "/v1/x/accounts/sign-in");
    assert.deepEqual(signIn.body, { principal: null });
  });

  test("the middleware says who calls over HTTP: an owner, who has leaves there, or the operator", async () => {
    const me = await h.call("GET", "/v1/me", bearer("ada-token"));
    assert.deepEqual(me.body, { kind: "owner", owner: "account:ada" });
    assert.equal(me.headers.get("x-signed-in"), "yes");

    const made = await h.call("POST", "/v1/leaves", { ...bearer("ada-token"), body: { name: "over-http" } });
    assert.equal(made.status, 201);
    const listed = await h.call("GET", "/v1/leaves", bearer("ada-token"));
    assert.deepEqual(
      listed.body.map((l: { name: string }) => l.name),
      ["over-http"],
    );

    const operator = await h.call("GET", "/v1/me", bearer("root-token"));
    assert.deepEqual(operator.body, { kind: "operator" });
    const events = await h.call("GET", "/v1/events", bearer("ada-token"));
    assert.equal(events.status, 403);
    assert.equal(events.body.error.code, "operator_only");
  });

  test("it runs in front of other extensions' routes, in load order", async () => {
    ran.length = 0;
    const who = await h.call("GET", "/v1/x/second/who", bearer("ada-token"));

    assert.deepEqual(who.body, { principal: { kind: "owner", owner: "account:ada" } });
    assert.deepEqual(ran, ["accounts", "second saw owner"]);
  });

  test("answering without next() is the answer, headers included", async () => {
    const r = await h.call("GET", "/v1/me", bearer("expired-token"));

    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, "expired");
    assert.equal(r.headers.get("www-authenticate"), "Bearer");
  });

  test("a leaf stays the leaf the core says it is, whatever the middleware sets, and can be refused", async () => {
    const me = await h.call("GET", "/v1/me", { as: "account:ada" });
    assert.deepEqual(me.body, { kind: "leaf", owner: "account:ada", leafId: LEAF_OF_CALLER });
    assert.deepEqual(seen.at(-1), { via: "leaf", owner: "account:ada", leafId: LEAF_OF_CALLER });

    const suspended = await h.call("GET", "/v1/leaves", { as: "account:suspended" });
    assert.equal(suspended.status, 403);
    assert.equal(suspended.body.error.code, "suspended");
  });

  test("a Rex client's key goes through it: two keys can be one owner", async () => {
    const laptop = await h.api.rexCaller(key("laptop"));
    const desktop = await h.api.rexCaller(key("desktop"));

    assert.deepEqual(laptop, { kind: "owner", owner: "account:ada" });
    assert.deepEqual(desktop, laptop);
    assert.deepEqual(seen.at(-1), { via: "ssh", key: key("desktop") });
  });

  test("a key it refuses, or says nothing about, is refused with a message", async () => {
    const refusal = (name: string) => {
      return h.api.rexCaller(key(name)).then(
        () => assert.fail(`${name} was let in`),
        (error: ServiceError) => ({ status: error.status, code: error.code, message: error.message }),
      );
    };

    assert.deepEqual(await refusal("banned"), {
      status: 403,
      code: "denied",
      message: "This key is banned.",
    });
    assert.deepEqual(await refusal("stranger"), {
      status: 401,
      code: "unauthenticated",
      message: "This server doesn't know this key.",
    });
    assert.deepEqual(await refusal("redirected"), {
      status: 503,
      code: "refused",
      message: "This server refused the connection.",
    });
  });

  test("a principal the caller can't be fails the request", async () => {
    force = { kind: "operator" };
    await assert.rejects(h.api.rexCaller(key("laptop")), { status: 503 });

    force = { kind: "owner", owner: "" };
    const empty = await fetch(`${h.url}/v1/me`);
    assert.equal(empty.status, 500);

    force = { kind: "leaf", owner: "account:ada", leafId: "made-up" };
    const leaf = await fetch(`${h.url}/v1/me`);
    assert.equal(leaf.status, 500);
  });
});
