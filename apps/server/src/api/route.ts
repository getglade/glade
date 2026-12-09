import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Principal } from "@glade/core";
import * as S from "./schemas.ts";
import { callerGate, type AppEnv, type Caller } from "./app.ts";

export type RouteSpec = Omit<RouteConfig, "middleware"> & {
  operationId: string;
  callers: Caller[];
};

export function defineRoute<R extends RouteSpec>(spec: R) {
  const { callers, ...config } = spec;
  const middleware: MiddlewareHandler<AppEnv>[] = [callerGate(callers)];
  const responses = callers.includes("public") ? config.responses : { ...config.responses, 401: E401 };
  return createRoute({ ...config, responses, "x-glade-callers": callers, middleware });
}

export function json<T extends z.ZodType>(description: string, schema: T) {
  return { description, content: { "application/json": { schema } } };
}

function err(code: string, description: string) {
  return json(`${code}: ${description}`, S.ErrorBody);
}

export function jsonBody<T extends z.ZodType>(schema: T, required = true) {
  return { body: { required, content: { "application/json": { schema } } } };
}

export const E400 = err("invalid_request", "the request didn't match its schema");
const E401 = err("unauthenticated", "an extension decides who calls, and none knew this caller");
const CALLER_REFUSALS = "operator_only | owner_only";
export const E403 = err(CALLER_REFUSALS, "not allowed for this caller");
export const E403Denied = err(
  `${CALLER_REFUSALS} | denied`,
  "not allowed for this caller, or an extension refused the action (`denied`, maybe with a `link` and a `userCode`)",
);
export const E404 = err("not_found", "no such resource (or not yours)");
export const E409 = err("conflict", "conflicts with the current state");
const PREBUILT = "this server runs only the images in its config; it doesn't build";
export const E409Prebuilt = err("images_prebuilt", PREBUILT);
export const E409OrPrebuilt = err(
  "conflict | images_prebuilt",
  `conflicts with the current state, or (\`images_prebuilt\`) names an image by reference: ${PREBUILT}`,
);
export const E502 = err("provider_error", "the provider failed");

/** The caller of a route that isn't public: the route's gate has already refused a request with none. */
export function principalOf(c: Context<AppEnv>): Principal {
  const principal = c.var.principal;
  if (principal === undefined) {
    throw new Error("a route that needs a caller ran without one");
  }
  return principal;
}
