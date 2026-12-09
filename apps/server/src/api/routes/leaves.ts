import { z } from "zod";
import { createRouter } from "../app.ts";
import {
  defineRoute,
  E400,
  E403,
  E403Denied,
  E404,
  E409,
  E409OrPrebuilt,
  E502,
  json,
  jsonBody,
  principalOf,
} from "../route.ts";
import * as S from "../schemas.ts";

export const leaves = createRouter()
  .openapi(
    defineRoute({
      method: "post",
      path: "/",
      operationId: "createLeaf",
      summary: "Create a leaf (runs leaf.create handlers)",
      tags: ["leaves"],
      callers: ["owner"],
      request: jsonBody(S.CreateLeaf),
      responses: {
        201: json("The leaf", S.Leaf),
        400: E400,
        403: E403Denied,
        409: E409OrPrebuilt,
        502: E502,
      },
    }),
    async (c) => {
      const leaf = await c.var.services.leaves.create(principalOf(c), c.req.valid("json"));
      return c.json(leaf, 201);
    },
  )
  .openapi(
    defineRoute({
      method: "get",
      path: "/",
      operationId: "listLeaves",
      summary: "The caller's leaves; for the operator, every owner's",
      tags: ["leaves"],
      callers: ["owner", "operator"],
      responses: { 200: json("Leaves", z.array(S.Leaf)), 403: E403 },
    }),
    async (c) => {
      const { admin, leaves: service } = c.var.services;
      const caller = principalOf(c);
      if (caller.kind === "operator") {
        return c.json(await admin.leaves(), 200);
      }
      return c.json(await service.list(caller), 200);
    },
  )
  .openapi(
    defineRoute({
      method: "get",
      path: "/{id}",
      operationId: "getLeaf",
      summary: "One leaf",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam },
      responses: { 200: json("The leaf", S.Leaf), 403: E403, 404: E404 },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const leaf = await c.var.services.leaves.get(principalOf(c), id);
      return c.json(leaf, 200);
    },
  )
  .openapi(
    defineRoute({
      method: "patch",
      path: "/{id}",
      operationId: "renameLeaf",
      summary: "Rename a leaf",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam, ...jsonBody(S.RenameLeaf) },
      responses: {
        200: json("The leaf", S.Leaf),
        400: E400,
        403: E403,
        404: E404,
        409: E409,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { name } = c.req.valid("json");
      const leaf = await c.var.services.leaves.rename(principalOf(c), id, name);
      return c.json(leaf, 200);
    },
  )
  .openapi(
    defineRoute({
      method: "delete",
      path: "/{id}",
      operationId: "destroyLeaf",
      summary: "Destroy a leaf and its disk",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam },
      responses: {
        204: { description: "Destroyed" },
        403: E403,
        404: E404,
        409: E409,
        502: E502,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      await c.var.services.leaves.destroy(principalOf(c), id);
      return c.body(null, 204);
    },
  )
  .openapi(
    defineRoute({
      method: "post",
      path: "/{id}/start",
      operationId: "startLeaf",
      summary: "Start (wake) a leaf; answers when its agent says ready (runs leaf.start handlers)",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam },
      responses: {
        200: json("The leaf", S.Leaf),
        403: E403Denied,
        404: E404,
        409: E409,
        502: E502,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const leaf = await c.var.services.leaves.start(principalOf(c), id);
      return c.json(leaf, 200);
    },
  )
  .openapi(
    defineRoute({
      method: "post",
      path: "/{id}/stop",
      operationId: "stopLeaf",
      summary: "Stop a leaf. The operator may stop any leaf.",
      tags: ["leaves"],
      callers: ["owner", "operator"],
      request: { params: S.IdParam },
      responses: {
        200: json("The leaf", S.Leaf),
        400: E400,
        403: E403,
        404: E404,
        502: E502,
      },
    }),
    async (c) => {
      const { admin, leaves: service } = c.var.services;
      const { id } = c.req.valid("param");

      const caller = principalOf(c);
      if (caller.kind === "operator") {
        return c.json(await admin.stopLeaf(id), 200);
      }
      return c.json(await service.stop(caller, id), 200);
    },
  )
  .openapi(
    defineRoute({
      method: "get",
      path: "/{id}/sessions",
      operationId: "listLeafSessions",
      summary: "The Rex sessions on a leaf",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam },
      responses: { 200: json("Sessions", z.array(S.Session)), 403: E403, 404: E404 },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const sessions = await c.var.services.leaves.sessions(principalOf(c), id);
      return c.json(sessions, 200);
    },
  )
  .openapi(
    defineRoute({
      method: "post",
      path: "/{id}/sessions",
      operationId: "createLeafSession",
      summary:
        "Open a new shell session on a leaf. On a leaf that is asleep, the session waits: it is made when the leaf next wakes. With no label, the leaf's Rex picks one.",
      tags: ["leaves"],
      callers: ["owner"],
      request: { params: S.IdParam, ...jsonBody(S.CreateSession, false) },
      responses: {
        201: json("The session", S.Session),
        400: E400,
        403: E403,
        404: E404,
        409: E409,
        502: E502,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { label } = c.req.valid("json");
      const session = await c.var.services.leaves.createSession(principalOf(c), id, { label });
      return c.json(session, 201);
    },
  );
