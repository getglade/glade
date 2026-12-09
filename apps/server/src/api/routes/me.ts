import { createRouter } from "../app.ts";
import { defineRoute, json, principalOf } from "../route.ts";
import * as S from "../schemas.ts";

export const me = createRouter().openapi(
  defineRoute({
    method: "get",
    path: "/",
    operationId: "getMe",
    summary: "Who the caller is: the operator, an owner, or a leaf (with its name) and its owner",
    tags: ["me"],
    callers: ["owner", "operator"],
    responses: { 200: json("The caller", S.Me) },
  }),
  async (c) => {
    const caller = principalOf(c);
    if (caller.kind !== "leaf") {
      return c.json(caller, 200);
    }

    const leaves = await c.var.services.leaves.list(caller);
    const leaf = leaves.find((l) => l.id === caller.leafId);
    if (!leaf) {
      return c.json(caller, 200);
    }
    return c.json({ ...caller, leafName: leaf.name }, 200);
  },
);
