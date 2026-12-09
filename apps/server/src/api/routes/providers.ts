import { z } from "zod";
import { createRouter } from "../app.ts";
import { defineRoute, E403, json } from "../route.ts";
import * as S from "../schemas.ts";

export const providers = createRouter().openapi(
  defineRoute({
    method: "get",
    path: "/",
    operationId: "listProviders",
    summary:
      "Providers with their capabilities and sizes, in the server's order: the first is the default for new leaves",
    tags: ["providers"],
    callers: ["owner", "operator"],
    responses: { 200: json("Providers", z.array(S.Provider)), 403: E403 },
  }),
  (c) => {
    const summaries = c.var.services.providers().map((p) => ({
      name: p.name,
      version: p.version,
      capabilities: p.capabilities,
    }));
    return c.json(summaries, 200);
  },
);
