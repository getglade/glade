import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Validator } from "@seriousme/openapi-schema-validator";
import { events } from "../../src/store/schema.ts";
import { defineExtension } from "@glade/core";
import { asOwner, startHarness, type Harness } from "./harness.ts";

const notes = defineExtension("notes", (g) => {
  g.routes.get("/hello", (c) => c.json({ hello: true }));
});

let h: Harness;
before(async () => {
  h = await startHarness({ extensions: () => [notes] });
});
after(async () => {
  await h.close();
});

async function stopReasons(leafId: string): Promise<unknown[]> {
  const rows = await h.db.select().from(events).where(eq(events.leafId, leafId));
  const stops = rows.filter((row) => row.type === "leaf.stopped");
  return stops.map((row) => (row.data as { reason?: string }).reason);
}

describe("openapi", () => {
  test("the document is public, validates as OpenAPI 3.1, and lists every route but an extension's", async () => {
    const r = await h.call("GET", "/v1/openapi.json");
    assert.equal(r.status, 200);
    const doc = r.body;
    assert.equal(doc.openapi, "3.1.0");
    const v = new Validator();
    const res = await v.validate(structuredClone(doc)); // resolveRefs() rewrites its copy in place
    assert.equal(res.valid, true, JSON.stringify(res.errors, null, 2));
    v.resolveRefs();
    const want = [
      "GET /v1/openapi.json",
      "GET /v1/me",
      "POST /v1/leaves",
      "GET /v1/leaves",
      "GET /v1/leaves/{id}",
      "PATCH /v1/leaves/{id}",
      "DELETE /v1/leaves/{id}",
      "POST /v1/leaves/{id}/start",
      "POST /v1/leaves/{id}/stop",
      "GET /v1/leaves/{id}/sessions",
      "POST /v1/images",
      "GET /v1/images",
      "GET /v1/images/{id}",
      "GET /v1/providers",
      "GET /v1/events",
      "GET /v1/x/{extension}/{path}",
      "POST /v1/x/{extension}/{path}",
    ];
    const got = Object.entries(doc.paths as Record<string, object>).flatMap(([p, ops]) => {
      return Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`);
    });
    for (const w of want) {
      assert.ok(got.includes(w), `missing ${w}`);
    }

    assert.ok(doc.components.schemas.Leaf && doc.components.schemas.Error && doc.components.schemas.Me);
    const errorFields = doc.components.schemas.Error.properties.error;
    assert.deepEqual(errorFields.required, ["code", "message"]);
    assert.equal(errorFields.properties.link.format, "uri");
    assert.equal(errorFields.properties.userCode.type, "string");
    const createLeafBody = doc.paths["/v1/leaves"].post.requestBody.content["application/json"];
    assert.equal(createLeafBody.schema.$ref, "#/components/schemas/CreateLeaf");

    const a = h.owner();
    const served = await h.call("GET", "/v1/x/notes/hello", { as: a.id });
    assert.deepEqual(served.body, { hello: true });
    assert.ok(!got.some((route) => route.includes("/v1/x/notes")));
  });
});

describe("callers", () => {
  test("everyone who reaches the HTTP API is the operator; a call from inside a leaf acts for its owner", async () => {
    const overHttp = await h.call("GET", "/v1/me");
    assert.equal(overHttp.status, 200);
    assert.deepEqual(overHttp.body, { kind: "operator" });
    const withToken = await h.call("GET", "/v1/me", { headers: { authorization: "Bearer glade_anything" } });
    assert.deepEqual(
      withToken.body,
      { kind: "operator" },
      "a credential changes nothing: there is no sign-in",
    );

    const a = h.owner();
    const leaf = { kind: "leaf", owner: a.id, leafId: "l1" } as const;
    const fromLeaf = await h.api.dispatch({ method: "GET", path: "/v1/me", headers: {} }, leaf);
    assert.deepEqual(fromLeaf.body, leaf);

    const create = await h.call("POST", "/v1/leaves", { body: { name: "y" } });
    assert.equal(create.status, 403);
    assert.equal(create.body.error.code, "owner_only");
    const eventsFromLeaf = await h.call("GET", "/v1/events", { as: a.id });
    assert.equal(eventsFromLeaf.status, 403);
    assert.equal(eventsFromLeaf.body.error.code, "operator_only");
  });
});

describe("leaves", () => {
  test("create, list, read, rename, start, stop, sessions, destroy; others' leaves are 404", async () => {
    const a = h.owner();
    const b = h.owner();
    const c = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } });
    assert.equal(c.status, 201);
    assert.equal(c.body.provider, "fake");
    const id = c.body.id;
    assert.equal((await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "dev" } })).status, 409);
    const badName = await h.call("POST", "/v1/leaves", { as: a.id, body: { name: "../bad" } });
    assert.equal(badName.status, 400);
    const noProvider = await h.call("POST", "/v1/leaves", {
      as: a.id,
      body: { name: "elsewhere", provider: "nowhere" },
    });
    assert.equal(noProvider.status, 400);
    assert.equal((await h.call("GET", "/v1/leaves", { as: a.id })).body.length, 1);
    assert.equal((await h.call("GET", `/v1/leaves/${id}`, { as: a.id })).body.name, "dev");
    assert.equal((await h.call("GET", `/v1/leaves/${id}`, { as: b.id })).status, 404);
    const renamed = await h.call("PATCH", `/v1/leaves/${id}`, { as: a.id, body: { name: "work" } });
    assert.equal(renamed.body.name, "work");

    assert.equal((await h.call("POST", `/v1/leaves/${id}/start`, { as: a.id })).body.state, "running");
    assert.equal((await h.call("POST", `/v1/leaves/${id}/start`, { as: b.id })).status, 404);
    const sessionsPath = `/v1/leaves/${id}/sessions`;
    const opened = await h.call("POST", sessionsPath, { as: a.id, body: { label: "main" } });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.label, "main");
    const sessions = await h.call("GET", sessionsPath, { as: a.id });
    assert.deepEqual(
      sessions.body.map((session: any) => [session.id, session.leafId]),
      [[opened.body.id, id]],
    );
    assert.equal((await h.call("GET", sessionsPath, { as: b.id })).status, 404);
    assert.equal((await h.call("POST", sessionsPath, { as: b.id })).status, 404);

    const stop = await h.call("POST", `/v1/leaves/${id}/stop`, {
      as: a.id,
      body: { reason: "operator" },
    });
    assert.equal(stop.body.state, "stopped");
    assert.deepEqual(await stopReasons(id), ["user"], "an owner can't pick its stop's reason");

    assert.equal((await h.call("DELETE", `/v1/leaves/${id}`, { as: b.id })).status, 404);
    assert.equal((await h.call("DELETE", `/v1/leaves/${id}`, { as: a.id })).status, 204);
    assert.equal((await h.call("GET", `/v1/leaves/${id}`, { as: a.id })).status, 404);
    assert.equal((await h.call("PUT", `/v1/leaves`, { as: a.id })).status, 405);
    assert.equal((await h.call("GET", `/v1/nothing`, { as: a.id })).status, 404);
  });

  test("the operator can stop any leaf, and the stop is recorded as the operator's; it can't create one", async () => {
    const a = h.owner();
    const leaf = await h.leaves.create(asOwner(a.id), { name: "x" });
    await h.leaves.start(asOwner(a.id), leaf.id);

    const r = await h.call("POST", `/v1/leaves/${leaf.id}/stop`);
    assert.equal(r.status, 200);
    assert.equal(r.body.state, "stopped");
    assert.deepEqual(await stopReasons(leaf.id), ["operator"]);
    assert.equal((await h.call("POST", `/v1/leaves/leaf_missing/stop`)).status, 404);
    assert.equal((await h.call("POST", "/v1/leaves", { body: { name: "y" } })).status, 403);
  });
});

describe("images", () => {
  test("register, list, read: an owner sees its own images and the operator's, nobody else's", async () => {
    const a = h.owner();
    const b = h.owner();
    const r = await h.call("POST", "/v1/images", {
      as: a.id,
      body: { name: "deb", source: "docker.io/library/debian:bookworm-slim" },
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.owner, a.id);

    const shared = await h.call("POST", "/v1/images", {
      body: { name: "base", source: "docker.io/library/alpine:3" },
    });
    assert.equal(shared.status, 201);
    assert.equal(shared.body.owner, null);
    assert.equal((await h.call("POST", "/v1/images", { as: a.id, body: { name: "deb" } })).status, 400);

    const mine = await h.call("GET", "/v1/images", { as: a.id });
    const mineIds = mine.body.map((image: any) => image.id);
    assert.ok(mineIds.includes(r.body.id));
    assert.ok(mineIds.includes(shared.body.id));
    const theirs = await h.call("GET", "/v1/images", { as: b.id });
    const theirIds = theirs.body.map((image: any) => image.id);
    assert.ok(!theirIds.includes(r.body.id));
    assert.ok(theirIds.includes(shared.body.id));

    assert.equal((await h.call("GET", `/v1/images/${r.body.id}`, { as: a.id })).status, 200);
    assert.equal((await h.call("GET", `/v1/images/${r.body.id}`, { as: b.id })).status, 404);
    assert.equal((await h.call("GET", `/v1/images/${shared.body.id}`, { as: b.id })).status, 200);

    // Their builds end here, so their image.built events don't land in a later test's stream.
    await h.images.whenBuilt(r.body.id);
    await h.images.whenBuilt(shared.body.id);
  });
});

describe("events", () => {
  test("SSE from a cursor, new events as they land, Last-Event-ID wins", async () => {
    const ins = (type: string) =>
      h.db
        .insert(events)
        .values({ type, leafId: "l1", owner: "a1", data: { leafId: "l1", owner: "a1" } })
        .returning({ seq: events.seq });
    const [first] = await ins("leaf.created");
    const [second] = await ins("leaf.started");

    const ctrl = new AbortController();
    const res = await fetch(`${h.url}/v1/events?after=${first!.seq}`, {
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const parseFrame = (f: string) => ({
      id: Number(/^id: (\d+)$/m.exec(f)![1]),
      event: /^event: (.+)$/m.exec(f)![1],
      data: JSON.parse(/^data: (.+)$/m.exec(f)![1]!),
    });
    const frames = () => {
      return buf
        .split("\n\n")
        .filter((f) => f.includes("data: "))
        .map(parseFrame);
    };
    const until = async (n: number) => {
      const deadline = Date.now() + 5000;
      while (frames().length < n) {
        if (Date.now() > deadline) {
          throw new Error(`timed out with ${buf}`);
        }
        const { value } = await reader.read();
        buf += dec.decode(value, { stream: true });
      }
    };
    await until(1);
    assert.deepEqual(
      frames().map((f) => f.id),
      [second!.seq],
      "only events after the cursor",
    );
    const [third] = await ins("leaf.stopped");
    await until(2);
    assert.deepEqual(frames()[1], {
      id: third!.seq,
      event: "leaf.stopped",
      data: {
        seq: third!.seq,
        type: "leaf.stopped",
        at: frames()[1]!.data.at,
        data: { leafId: "l1", owner: "a1" },
      },
    });
    ctrl.abort();

    const resumed = await fetch(`${h.url}/v1/events?after=0`, {
      headers: { "Last-Event-ID": String(second!.seq) },
    });
    const resumedReader = resumed.body!.getReader();
    let resumedText = "";
    while (!/^id: \d+$/m.test(resumedText)) {
      const chunk = await resumedReader.read();
      assert.equal(chunk.done, false, `the stream ended with ${resumedText}`);
      resumedText += new TextDecoder().decode(chunk.value);
    }
    await resumedReader.cancel();
    const firstId = /^id: (\d+)$/m.exec(resumedText)![1];
    assert.equal(Number(firstId), third!.seq, "resumes after Last-Event-ID, not after=0");
    assert.equal((await h.call("GET", "/v1/events?after=-1")).status, 400);
  });
});
