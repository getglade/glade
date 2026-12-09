import { z } from "zod";
import { createRouter } from "../app.ts";
import {
  defineRoute,
  E400,
  E403,
  E403Denied,
  E404,
  E409Prebuilt,
  json,
  jsonBody,
  principalOf,
} from "../route.ts";
import * as S from "../schemas.ts";

export const images = createRouter()
  .openapi(
    defineRoute({
      method: "post",
      path: "/",
      operationId: "registerImage",
      summary:
        "Register an OCI image to build (runs image.register handlers). An operator's image is offered to everyone.",
      tags: ["images"],
      callers: ["owner", "operator"],
      request: jsonBody(S.RegisterImage),
      responses: {
        201: json("The image, pending", S.Image),
        400: E400,
        403: E403Denied,
        409: E409Prebuilt,
      },
    }),
    async (c) => {
      const isOperator = principalOf(c).kind === "operator";
      const owner = isOperator ? null : c.var.owner;
      const image = await c.var.services.images.register(owner, c.req.valid("json"));
      return c.json(image, 201);
    },
  )
  .openapi(
    defineRoute({
      method: "get",
      path: "/",
      operationId: "listImages",
      summary: "Images the caller can use (its own and the operator's)",
      tags: ["images"],
      callers: ["owner"],
      responses: { 200: json("Images", z.array(S.Image)), 403: E403 },
    }),
    async (c) => {
      const list = await c.var.services.images.list(c.var.owner);
      return c.json(list, 200);
    },
  )
  .openapi(
    defineRoute({
      method: "get",
      path: "/{id}",
      operationId: "getImage",
      summary: "One image and its build status",
      tags: ["images"],
      callers: ["owner"],
      request: { params: S.IdParam },
      responses: { 200: json("The image", S.Image), 403: E403, 404: E404 },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const image = await c.var.services.images.get(c.var.owner, id);
      return c.json(image, 200);
    },
  );
