/**
 * `handler` is @hono/node-server's getRequestListener (checked in 2.1.11's listener: it calls the
 * fetch callback with `(request, { incoming, outgoing })`, and we hand the app our own `OverHttp`
 * env instead).
 */
import type http from "node:http";
import { getRequestListener } from "@hono/node-server";
import type {
  ApiDispatch,
  ApiRequest,
  ApiResponse,
  AdminService,
  ExtensionHost,
  ImageService,
  LeafPrincipal,
  LeafService,
  OwnerPrincipal,
  ProviderSummary,
} from "@glade/core";
import { ServiceError } from "@glade/core";
import type { Transport } from "./app.ts";
import { buildDocument, createApp, REX_CALLER_PATH } from "./create-app.ts";
import type { Db } from "./db.ts";
import type { EventStreams } from "./events.ts";
import type { Services } from "./services.ts";

export interface ApiOptions {
  db: Db;
  leaves: LeafService;
  admin: AdminService;
  images: ImageService;
  providers: () => ProviderSummary[];
  extensions: Pick<ExtensionHost, "routes" | "middleware">;
  /** Where clients reach the API, for the OpenAPI document. */
  publicUrl: string;
}

export interface Api extends ApiDispatch {
  handler(req: http.IncomingMessage, res: http.ServerResponse): void;
  /**
   * Who a Rex client is, for one of its requests: the key its SSH connection proved goes through
   * the API's middleware. Throws the refusal, a ServiceError, when a middleware refuses the key or
   * none says who it is.
   */
  rexCaller(key: { fingerprint: string; algo: string }): Promise<OwnerPrincipal>;
  close(): void;
}

const DISPATCH_ORIGIN = "http://dispatch.invalid";

export function createApi(opts: ApiOptions): Api {
  const { db } = opts;
  const streams: EventStreams = { open: new Set() };

  let document: object = {};
  const services: Services = {
    db,
    leaves: opts.leaves,
    admin: opts.admin,
    images: opts.images,
    providers: opts.providers,
    events: streams,
    openapi: () => document,
  };

  const app = createApp(services, { extensions: opts.extensions });
  document = buildDocument(app, opts.publicUrl);

  async function dispatch(req: ApiRequest, leaf: LeafPrincipal): Promise<ApiResponse> {
    const method = req.method.toUpperCase();
    const headers = new Headers(req.headers);
    const url = new URL(req.path, DISPATCH_ORIGIN);

    const canHaveBody = method !== "GET" && method !== "HEAD";
    let body: string | undefined;
    if (canHaveBody && req.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(req.body);
    }

    const request = new Request(url, { method, headers, body });
    const fromLeaf: Transport = { evidence: { via: "leaf", leafId: leaf.leafId, owner: leaf.owner } };
    const response = await app.fetch(request, fromLeaf);
    return fromResponse(response);
  }

  async function rexCaller(key: { fingerprint: string; algo: string }): Promise<OwnerPrincipal> {
    const request = new Request(new URL(REX_CALLER_PATH, DISPATCH_ORIGIN));
    const overSsh: Transport = {
      evidence: { via: "ssh", key: { fingerprint: key.fingerprint, algo: key.algo } },
    };
    const response = await app.fetch(request, overSsh);
    const answer = await fromResponse(response);
    if (answer.status === 200) {
      return answer.body as OwnerPrincipal;
    }
    throw refusalOf(answer);
  }

  // Keeps the default overrideGlobalObjects: getRequestListener swaps globalThis.Request and Response
  // for @hono/node-server's subclasses. Without it, `new Request(c.req.raw, …)` (hono's bodyLimit
  // does that for a body with no Content-Length) can't read the adapter's requests.
  const listener = getRequestListener((request) => {
    const overHttp: Transport = { evidence: { via: "http" } };
    return app.fetch(request, overHttp);
  });

  return {
    handler(req, res) {
      void listener(req, res);
    },
    dispatch,
    rexCaller,
    close() {
      for (const stop of [...streams.open]) {
        stop();
      }
    },
  };
}

/**
 * What a middleware answered a Rex client with, in place of letting it through. A Rex client is
 * shown only a message, so an answer that isn't the API's error shape is refused in general words.
 */
function refusalOf(answer: ApiResponse): ServiceError {
  const error = (answer.body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : "refused";
  const message = typeof error?.message === "string" ? error.message : "This server refused the connection.";
  const refused = answer.status === 401 || answer.status === 403;
  return new ServiceError(refused ? answer.status : 503, code, message);
}

async function fromResponse(response: Response): Promise<ApiResponse> {
  const status = response.status;
  const headers = Object.fromEntries(response.headers);
  const text = await response.text();
  if (!text) {
    return { status, headers };
  }

  const contentType = response.headers.get("content-type") ?? "";
  const body = contentType.includes("json") ? JSON.parse(text) : text;
  return { status, headers, body };
}
