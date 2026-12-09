import { z } from "zod";
import { createRouter } from "../app.ts";
import { defineRoute, json } from "../route.ts";

export const openapi = createRouter().openapi(
  defineRoute({
    method: "get",
    path: "/",
    operationId: "getOpenApi",
    summary: "This OpenAPI 3.1 document",
    tags: ["meta"],
    callers: ["public"],
    responses: { 200: json("The document", z.record(z.string(), z.unknown())) },
  }),
  (c) => {
    const document = c.var.services.openapi() as Record<string, unknown>;
    return c.json(document, 200);
  },
);
