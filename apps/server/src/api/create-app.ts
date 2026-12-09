import type { OpenAPIHono } from "@hono/zod-openapi";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { TrieRouter } from "hono/router/trie-router";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { getLogger } from "@glade/log";
import { Denied, ServiceError, type ExtensionHost, type MountedRoutes } from "@glade/core";
import { createRouter, errorBody, errorJson, factory, forCallers, type AppEnv } from "./app.ts";
import { openingPrincipal, settledPrincipal } from "./identify.ts";
import { events } from "./routes/events.ts";
import { images } from "./routes/images.ts";
import { leaves } from "./routes/leaves.ts";
import { me } from "./routes/me.ts";
import { openapi } from "./routes/openapi.ts";
import { providers } from "./routes/providers.ts";
import type { Services } from "./services.ts";

const log = getLogger("api");

export interface AppOptions {
  extensions: Pick<ExtensionHost, "routes" | "middleware">;
}

/**
 * Where a Rex client's request runs the middleware: it has no route of its own in the API, so the
 * server sends it here to learn who the key is. Not served over HTTP.
 */
export const REX_CALLER_PATH = "/v1/rex/caller";

const MAX_BODY_BYTES = 1 << 20;

/**
 * Hono's own HTTP errors, in our shape. Checked in the installed sources: hono's validator
 * (validator/validator.js) throws 400 for malformed JSON; @hono/zod-openapi's media-type gate
 * throws 415 when a body route gets a body that isn't application/json.
 */
const HTTP_ERRORS: Record<number, { code: string; message: string }> = {
  400: { code: "invalid_request", message: "the body must be JSON" },
  415: { code: "unsupported_media_type", message: "send the body as application/json" },
};

function tooLarge(c: Context) {
  return errorJson(c, 413, "too_large", "request body too large");
}

/**
 * An extension's route app with each of its handlers, `use` middleware included, run only for the
 * app's callers. `route()` first, as hono 4.13.23's hono-base.js does when it mounts an app: that
 * wraps each handler in the app's own `onError`, if it set one.
 */
function gatedRoutes(mounted: MountedRoutes): Hono<AppEnv> {
  const staged = new Hono().route("/", mounted.app);
  const gated = new Hono<AppEnv>();
  for (const r of staged.routes) {
    gated.on(r.method, r.path, forCallers(mounted.callers, r.handler));
  }
  return gated;
}

export function createApp(services: Services, opts: AppOptions): OpenAPIHono<AppEnv> {
  const app = createRouter();

  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }));

  const provideServices = factory.createMiddleware(async (c, next) => {
    c.set("services", services);
    await next();
  });
  app.use(provideServices);

  const middleware = opts.extensions.middleware();
  app.use(openingPrincipal(middleware.length > 0));
  for (const handler of middleware) {
    app.use(handler as unknown as MiddlewareHandler<AppEnv>);
  }
  app.use(settledPrincipal);

  // @hono/zod-openapi 1.6.4's route() also copies each router's registry into this app's, under the prefix.
  app
    .route("/v1/openapi.json", openapi)
    .route("/v1/me", me)
    .route("/v1/leaves", leaves)
    .route("/v1/images", images)
    .route("/v1/providers", providers)
    .route("/v1/events", events);

  for (const mounted of opts.extensions.routes()) {
    app.route(`/v1/x/${mounted.extension}`, gatedRoutes(mounted));
  }

  // Hono answers no 405 of its own: a path that some route serves with another method gets one.
  const knownPaths = new TrieRouter<string>();
  for (const r of app.routes) {
    if (r.method !== "ALL") {
      knownPaths.add("ALL", r.path, r.path);
    }
  }

  // Added after the paths above were collected: over HTTP it is a path nobody serves.
  app.get(REX_CALLER_PATH, (c) => {
    if (c.env.evidence.via !== "ssh") {
      return c.notFound();
    }
    const principal = c.var.principal;
    if (principal === undefined) {
      return errorJson(c, 401, "unauthenticated", "This server doesn't know this key.");
    }
    return c.json(principal, 200);
  });

  app.notFound((c) => {
    const refusal = c.var.refusal;
    if (refusal) {
      return errorJson(c, refusal.status, refusal.code, refusal.message);
    }

    const pathname = new URL(c.req.url).pathname;
    const [matches] = knownPaths.match(c.req.method, c.req.path);
    if (matches.length > 0) {
      return errorJson(c, 405, "method_not_allowed", `${c.req.method} not allowed on ${pathname}`);
    }
    return errorJson(c, 404, "not_found", `no route ${pathname}`);
  });

  app.onError((error, c) => {
    if (error instanceof ServiceError) {
      const status = error.status as ContentfulStatusCode;
      const next = error instanceof Denied ? { link: error.link, userCode: error.userCode } : {};
      return c.json(errorBody(error.code, error.message, next), status);
    }

    if (error instanceof HTTPException) {
      const known = HTTP_ERRORS[error.status];
      const code = known?.code ?? "http_error";
      const message = known?.message ?? error.message;
      return errorJson(c, error.status, code, message);
    }

    log.error("{method} {path} failed: {error}", { method: c.req.method, path: c.req.path, error });
    return errorJson(c, 500, "internal", "internal error");
  });

  return app;
}

export function buildDocument(app: OpenAPIHono<AppEnv>, serverUrl: string): object {
  const registry = app.openAPIRegistry;

  const extensionParams = z.object({
    extension: z.string().meta({ description: "The extension's name" }),
    path: z.string().meta({ description: "The route path inside the extension" }),
  });
  const extensionMethods = ["get", "post", "put", "patch", "delete"] as const;
  for (const method of extensionMethods) {
    registry.registerPath({
      method,
      path: "/v1/x/{extension}/{path}",
      operationId: `extension${capitalized(method)}`,
      summary:
        "An extension's own route: its Hono app, mounted at /v1/x/{extension}; `path` may contain slashes",
      tags: ["extension"],
      request: { params: extensionParams },
      responses: { default: { description: "Whatever the handler returns" } },
    });
  }

  const description =
    "Glade's API. Errors are `{error:{code,message}}`. There is no sign-in: everyone who reaches this listener is the operator. Leaves call it through their agent, as their owner.";
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "Glade API", version: "1.0.0", description },
    servers: [{ url: serverUrl }],
  });
}

function capitalized(word: string): string {
  return word[0]!.toUpperCase() + word.slice(1);
}
