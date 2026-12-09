import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { defineExtension, Denied, ServiceError } from "@glade/core";
import { LEAF_OF_CALLER, startHarness, type Harness } from "./harness.ts";

let h: Harness;

const ran: string[] = [];
let creating: "allow" | "deny" | "code" | "break" = "allow";
const NEXT_STEP = "https://example.com/plans";

const gate = defineExtension("gate", (glade) => {
  glade.on("leaf.create", async () => {
    if (creating === "break") {
      throw new Error("the plan service is down");
    }
    if (creating === "deny") {
      throw new Denied("Your plan has no leaves left.\nAsk the operator.");
    }
    if (creating === "code") {
      throw new Denied("Pick a plan first.", { link: NEXT_STEP, userCode: "WDJB-MJHT" });
    }
  });

  glade.routes.use(async (_c, next) => {
    ran.push("default middleware");
    await next();
  });
  glade.routes.get("/mine", (c) => {
    ran.push("mine");
    return c.json({ principal: c.var.principal });
  });

  const open = glade.routesFor("public");
  open.get("/callback", (c) => {
    ran.push("callback");
    return c.json({ principal: c.var.principal ?? null });
  });

  const owners = glade.routesFor("owner");
  owners.use(async (_c, next) => {
    ran.push("owner middleware");
    await next();
  });
  owners.post("/start", (c) => {
    ran.push("start");
    return c.json({ owner: c.var.principal.owner });
  });

  glade.routesFor("operator").post("/settings", (c) => {
    ran.push("settings");
    return c.json({ kind: c.var.principal.kind });
  });
});

const plans = defineExtension("plans", (glade) => {
  glade.routes.get("/:id", (c) => {
    return c.json({ id: c.req.param("id"), query: c.req.query("q") ?? null, principal: c.var.principal });
  });
  glade.routes.post("/broke", () => {
    throw new ServiceError(402, "payment_required", "pay first");
  });
});

before(async () => {
  h = await startHarness({ extensions: () => [gate, plans] });
});

after(async () => {
  await h.close();
});

describe("extension routes", () => {
  test("the default routes serve owners and the operator, each as itself", async () => {
    const a = h.owner();

    const asOperator = await h.call("GET", "/v1/x/gate/mine");
    assert.deepEqual(asOperator.body, { principal: { kind: "operator" } });
    const callerLeaf = { kind: "leaf", owner: a.id, leafId: LEAF_OF_CALLER };
    const asOwner = await h.call("GET", "/v1/x/gate/mine", { as: a.id });
    assert.deepEqual(asOwner.body, { principal: callerLeaf });

    const leaf = { kind: "leaf", owner: a.id, leafId: "l1" } as const;
    const fromLeaf = await h.api.dispatch({ method: "GET", path: "/v1/x/gate/mine", headers: {} }, leaf);
    assert.deepEqual(fromLeaf.body, { principal: leaf });

    const plan = await h.call("GET", "/v1/x/plans/p%207?q=1", { as: a.id });
    assert.deepEqual(plan.body, { id: "p 7", query: "1", principal: callerLeaf });
  });

  test("routes for other callers run only for them, middleware included", async () => {
    const a = h.owner();

    ran.length = 0;
    const started = await h.call("POST", "/v1/x/gate/start", { as: a.id });
    assert.deepEqual(started.body, { owner: a.id });
    assert.deepEqual(ran, ["default middleware", "owner middleware", "start"]);

    ran.length = 0;
    const refused = await h.call("POST", "/v1/x/gate/start");
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, "owner_only");
    assert.ok(!ran.includes("owner middleware"), "the owners' middleware didn't run for the operator");
    assert.ok(!ran.includes("start"));

    const settings = await h.call("POST", "/v1/x/gate/settings");
    assert.deepEqual(settings.body, { kind: "operator" });
    const notOperator = await h.call("POST", "/v1/x/gate/settings", { as: a.id });
    assert.equal(notOperator.status, 403);
    assert.equal(notOperator.body.error.code, "operator_only");

    const open = await h.call("GET", "/v1/x/gate/callback");
    assert.equal(open.status, 200);
    const openToOwner = await h.call("GET", "/v1/x/gate/callback", { as: a.id });
    assert.equal(openToOwner.status, 200);
  });

  test("a wrong method is 405, an unknown extension 404, and a handler's ServiceError is its answer", async () => {
    const a = h.owner();

    const wrongMethod = await h.call("DELETE", "/v1/x/plans/broke", { as: a.id });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.body.error.code, "method_not_allowed");
    const noExtension = await h.call("GET", "/v1/x/nope/p1", { as: a.id });
    assert.equal(noExtension.status, 404);
    assert.equal(noExtension.body.error.code, "not_found");
    const broke = await h.call("POST", "/v1/x/plans/broke", { as: a.id });
    assert.equal(broke.status, 402);
    assert.deepEqual(broke.body, { error: { code: "payment_required", message: "pay first" } });
  });
});

describe("an action's denial", () => {
  test("is 403 denied with the extension's message, and nothing is made", async () => {
    const a = h.owner();
    creating = "deny";
    try {
      const denied = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } });
      assert.equal(denied.status, 403);
      assert.deepEqual(denied.body, {
        error: { code: "denied", message: "Your plan has no leaves left.\nAsk the operator." },
      });

      creating = "break";
      const broken = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } });
      assert.equal(broken.status, 403);
      assert.equal(broken.body.error.code, "denied");
    } finally {
      creating = "allow";
    }

    assert.deepEqual((await h.call("GET", "/v1/leaves", { as: a.id })).body, []);
    const created = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } });
    assert.equal(created.status, 201);
  });

  test("carries its link and the code to enter there", async () => {
    const a = h.owner();
    creating = "code";
    try {
      const denied = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } });
      assert.equal(denied.status, 403);
      assert.deepEqual(denied.body, {
        error: { code: "denied", message: "Pick a plan first.", link: NEXT_STEP, userCode: "WDJB-MJHT" },
      });
    } finally {
      creating = "allow";
    }
  });
});
