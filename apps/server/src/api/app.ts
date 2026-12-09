/**
 * Route-level middleware runs before @hono/zod-openapi's validators (checked in
 * @hono/zod-openapi 1.6.4's `openapi()`: `this.on(method, path, ...middleware, ...validators,
 * handler)`), so a caller who may not use a route hears 401/403 before any 400.
 */
import type { Context, MiddlewareHandler } from "hono";
import { createFactory } from "hono/factory";
import type { H } from "hono/types";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { OpenAPIHono, type Hook } from "@hono/zod-openapi";
import { z } from "zod";
import type { Evidence, Principal, RouteCaller } from "@glade/core";
import type { Services } from "./services.ts";

export type Caller = RouteCaller;

/** How a request arrived, and what it brought to say who sent it. */
export interface Transport {
  evidence: Evidence;
}

export interface AppEnv {
  Bindings: Transport;
  Variables: {
    services: Services;
    evidence: Evidence;
    /** Unset while nothing has said who calls: such a request reaches only public routes. */
    principal: Principal | undefined;
    /** The owner the caller acts for; empty for the operator. */
    owner: string;
    /** Why an extension handler that matched was skipped for this caller: the answer if none responds. */
    refusal: Refusal | undefined;
  };
}

export const factory = createFactory<AppEnv>();

/** A denial's next step: where to go, and the code to enter there. */
interface NextStep {
  link?: string;
  userCode?: string;
}

export function errorBody(code: string, message: string, next: NextStep = {}) {
  const error: { code: string; message: string } & NextStep = { code, message };
  if (next.link !== undefined) {
    error.link = next.link;
  }
  if (next.userCode !== undefined) {
    error.userCode = next.userCode;
  }
  return { error };
}

export function errorJson<S extends ContentfulStatusCode>(
  c: Context,
  status: S,
  code: string,
  message: string,
) {
  return c.json(errorBody(code, message), status);
}

function zodMessage(e: z.ZodError): string {
  const lines = e.issues.map((issue) => {
    if (issue.path.length === 0) {
      return issue.message;
    }
    return `${issue.path.join(".")}: ${issue.message}`;
  });
  return lines.join("; ");
}

const TARGET_NAMES: Record<string, string> = { json: "body", param: "params", query: "query" };

const invalidRequest: Hook<unknown, AppEnv, string, Response | undefined> = (result, c) => {
  if (result.success) {
    return undefined;
  }

  const where = TARGET_NAMES[result.target] ?? result.target;
  const message = `${where}: ${zodMessage(result.error)}`;
  return errorJson(c, 400, "invalid_request", message);
};

/**
 * Not `factory.createApp()`: in hono 4.13.23 (helper/factory/index.js) it constructs a plain `Hono`,
 * and the routes need @hono/zod-openapi's `OpenAPIHono` for `.openapi()` and its registry. Each
 * router carries the hook itself: a resource router is one module-level instance mounted into every
 * `createApp`, and @hono/zod-openapi 1.6.4's `route()` links it only to its first parent
 * (`app.#parentApp ??= this`) for hook lookup.
 */
export function createRouter() {
  return new OpenAPIHono<AppEnv>({ defaultHook: invalidRequest });
}

type Refusal = { status: 401 | 403; code: string; message: string };
type GateResult = { owner: string } | Refusal;

function gateCaller(c: Context<AppEnv>, callers: readonly Caller[]): GateResult {
  const principal = c.var.principal;
  if (principal === undefined) {
    if (callers.includes("public")) {
      return { owner: "" };
    }
    return { status: 401, code: "unauthenticated", message: "this server doesn't know who you are" };
  }

  if (principal.kind === "operator") {
    if (callers.includes("operator") || callers.includes("public")) {
      return { owner: "" };
    }
    const message = "this route acts for a leaf's owner: call it from inside a leaf";
    return { status: 403, code: "owner_only", message };
  }

  if (callers.includes("owner") || callers.includes("public")) {
    return { owner: principal.owner };
  }
  return { status: 403, code: "operator_only", message: "only the operator can do this" };
}

export function callerGate(callers: Caller[]) {
  return factory.createMiddleware(async (c, next) => {
    const gate = gateCaller(c, callers);
    if ("code" in gate) {
      return errorJson(c, gate.status, gate.code, gate.message);
    }

    c.set("owner", gate.owner);
    await next();
  });
}

/**
 * Wraps one of an extension's handlers, a route's or a `use` middleware's, so that it runs only for
 * `callers`. For anyone else it is skipped: the request goes on to the next handler that matches,
 * and if none answers, the not-found handler answers with the refusal.
 */
export function forCallers(callers: readonly Caller[], handler: H): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const gate = gateCaller(c, callers);
    if ("code" in gate) {
      if (!c.var.refusal) {
        c.set("refusal", gate);
      }
      await next();
      return;
    }
    return handler(c, next);
  };
}
