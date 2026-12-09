import type { Hono, MiddlewareHandler } from "hono";
import type { Logger } from "@glade/log";
import type { ImageArtifact, Size } from "@glade/providers";
import type { EventMap, EventName, GladeEvent } from "./events.ts";
import {
  ServiceError,
  type AdminService,
  type Leaf,
  type Owner,
  type LeafService,
  type Principal,
} from "./services.ts";

/**
 * Extensions: trusted TypeScript modules, listed in the server's config, that add behaviour through
 * four fixed points: actions, events, routes and credentials for leaves. They register
 * through calls, never through keys of an object; every name is a typed literal, and the host
 * throws at load time on anything it doesn't know. Nothing is silently ignored. An extension runs
 * in the server process and can read anything the server can; its settings, secrets included, come
 * in `glade.config`.
 *
 *   export default defineExtension("billing", (glade) => {
 *     const settings = parseSettings(glade.config);       // its `config` from the server's config
 *     glade.on("leaf.create", checkPlan);                // (c), before the action; throw Denied to stop it
 *     glade.on("leaf.started", (e, core) => meter(e, core.leaves));
 *     glade.routes.post("/opt-in", optIn);                 // a Hono app, served at /v1/x/billing
 *     glade.routesFor("public").get("/callback", back);   // the same prefix, open to anyone
 *     glade.leaf.credentials("billing", (leaf) => mint(leaf, settings.apiToken));
 *   });
 *
 * Setup runs before the core's services exist, so handlers get the services as `core` when they
 * run, and setup never sees them.
 */

/** What each action is about, as its handlers see it. */
export interface ActionMap {
  "leaf.create": {
    owner: Owner;
    name: string;
    provider: string;
    size: Size;
    imageId: string;
  };
  "leaf.start": { leaf: Leaf; reason: "user" | "wake" };
  /** `owner` is null for an image the operator registers, the server's default image included. */
  "image.register": { owner: Owner | null; source: string };
  "caller.connect": ConnectInput;
  "session.create": SessionCreateInput;
}

export type OwnerPrincipal = Extract<Principal, { kind: "owner" }>;

/**
 * A Rex client connecting over SSH, before the gateway answers it. Throwing `Denied` refuses the
 * connection with its message; a failure or timeout lets it go ahead.
 */
export interface ConnectInput {
  principal: OwnerPrincipal;
}

/**
 * A Rex client asking for a new session, and the label it asked for, if any. Handlers prepare
 * first; the core then opens the session on a new leaf of the caller's. Throwing `Denied` refuses
 * it with the message, and so does a failure or timeout.
 */
export interface SessionCreateInput {
  principal: OwnerPrincipal;
  label?: string;
}

export type ActionName = keyof ActionMap;

type Frozen<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [K in keyof T]: Frozen<T[K]> }
    : T;

interface ActionContextBase<N extends ActionName> {
  readonly action: N;
  /** A frozen copy: a handler can't change what the core does. */
  readonly input: Frozen<ActionMap[N]>;
}

/**
 * image.register also runs while the server starts, for its default image, before any leaf service
 * exists, so its handlers get no `core`.
 */
export type ActionContext<N extends ActionName> = N extends "image.register"
  ? ActionContextBase<N>
  : ActionContextBase<N> & { readonly core: CoreServices };

/**
 * Runs before a core action wherever it's triggered: the API, an agent's call, an SSH wake, the
 * server registering its default image. Throw `Denied` to stop the action; return to let it go
 * ahead. What happened afterwards arrives as an event.
 */
export type ActionHandler<N extends ActionName> = (c: ActionContext<N>) => void | Promise<void>;

/** What `glade.on` takes for a name: an action's handler, or an event's. */
export type Handler<N extends ActionName | EventName> = [N] extends [ActionName]
  ? ActionHandler<N>
  : [N] extends [EventName]
    ? EventHandler<N>
    : never;

export interface DeniedOptions {
  /**
   * Where the person can take the next step, such as a page to link an account or pick a plan: an
   * absolute http(s) URL. The caller gets it as `error.link`, and the welcome session shows it on a
   * line of its own and waits while the person follows it.
   */
  link?: string;
  /**
   * A short code the person enters at `link`, such as the code GitHub's device flow asks for: 1 to
   * 64 characters, with no spaces or control characters. Needs `link`. The caller gets it as
   * `error.userCode`, and the welcome session shows it on a line of its own after the link.
   */
  userCode?: string;
}

const USER_CODE = /^[^\s\p{C}]{1,64}$/u;

/** Thrown by an action's handler: the action doesn't run, and the caller gets 403 `denied`. */
export class Denied extends ServiceError {
  readonly link: string | undefined;
  readonly userCode: string | undefined;

  constructor(message: string, opts: DeniedOptions = {}) {
    super(403, "denied", message || "Not allowed.");
    this.name = "Denied";
    this.link = opts.link === undefined ? undefined : httpLink(opts.link);
    this.userCode = opts.userCode === undefined ? undefined : checkUserCode(opts.userCode, this.link);
  }
}

function checkUserCode(code: string, link: string | undefined): string {
  if (typeof code !== "string" || !USER_CODE.test(code)) {
    const shown = JSON.stringify(code);
    throw new TypeError(
      `Denied: userCode must be 1 to 64 characters with no spaces or control characters, not ${shown}`,
    );
  }
  if (link === undefined) {
    throw new TypeError("Denied: userCode needs a link to enter it at");
  }
  return code;
}

function httpLink(link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new TypeError(`Denied: link must be an absolute http(s) URL, not ${JSON.stringify(link)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`Denied: link must be an absolute http(s) URL, not ${JSON.stringify(link)}`);
  }
  return url.href;
}

/** `signal` aborts when the handler's time is up; pass it to anything the handler waits on. */
export type EventHandler<N extends EventName> = (
  e: GladeEvent<N>,
  core: CoreServices,
  signal: AbortSignal,
) => void | Promise<void>;

/**
 * Each action handler has 2 s. A throw (other than `Denied`) or a timeout denies new things
 * (leaf.create, image.register, session.create) and lets the others go ahead
 * (leaf.start, caller.connect).
 */
export const ACTION_TIMEOUT_MS = 2_000;
export const FAIL_CLOSED: Record<ActionName, boolean> = {
  "leaf.create": true,
  "image.register": true,
  "leaf.start": false,
  "caller.connect": false,
  "session.create": true,
};

/**
 * The core's services, as handlers get them. `leaves` acts for the caller each method is given;
 * `admin` acts as the operator.
 */
export interface CoreServices {
  readonly leaves: LeafService;
  readonly admin: AdminService;
  readonly keys: KeyService;
}

export interface KeyService {
  /**
   * Says that who an SSH key is has changed: an extension's middleware would now answer otherwise
   * for it. Rex clients connected with the key are asked about again at once, without waiting for
   * their next request: they move to the key's new owner and are told of its sessions, or are
   * disconnected if the key is now refused.
   */
  changed(fingerprint: string): void;
}

/**
 * Who may reach an extension route. `owner` takes a leaf's owner, calling from inside one of its
 * leaves; `operator` anyone who reaches the HTTP API; `public` is everyone, and stands alone.
 */
export type RouteCaller = "owner" | "operator" | "public";

/** What `glade.routes` serves: owners and the operator. */
export type DefaultCaller = "owner" | "operator";

/** The principal a handler on routes for `C` sees: `public` handlers may see none. */
export type CallerPrincipal<C extends RouteCaller> = C extends "owner"
  ? Extract<Principal, { kind: "owner" | "leaf" }>
  : C extends "operator"
    ? Extract<Principal, { kind: "operator" }>
    : Principal | undefined;

/** Who reaches `glade.routes`. */
export type ExtensionCaller = CallerPrincipal<DefaultCaller>;

export interface ExtensionEnv<C extends RouteCaller = DefaultCaller> {
  Variables: {
    principal: CallerPrincipal<C>;
    core: CoreServices;
  };
}

export type ExtensionRoutes<C extends RouteCaller = DefaultCaller> = Hono<ExtensionEnv<C>>;

/** One of an extension's route apps, as the API mounts it: every handler in it is for `callers`. */
export interface MountedRoutes {
  extension: string;
  callers: readonly RouteCaller[];
  app: ExtensionRoutes<RouteCaller>;
}

/**
 * What a request brought to say who sent it, by how it arrived. Over HTTP it is the request itself.
 * A Rex client brings the SSH key its connection proved. A call from inside a leaf is vouched for
 * by the core, which made the leaf's token.
 */
export type Evidence =
  | { via: "http" }
  | { via: "ssh"; key: { fingerprint: string; algo: string } }
  | { via: "leaf"; leafId: string; owner: Owner };

export interface ApiEnv {
  Variables: {
    evidence: Evidence;
    /** Who the caller is, once a middleware has said so. */
    principal: Principal | undefined;
    core: CoreServices;
  };
}

/**
 * Middleware in front of the whole API. It runs for every request to the server, however it
 * arrived: an HTTP request, a call from a leaf, and each request of a Rex client, which has no
 * path, headers or body worth reading, only `c.var.evidence`.
 */
export type ApiMiddleware = MiddlewareHandler<ApiEnv>;

/** The leaf a credentials request came from. The reply is JSON the core never reads. */
export type CredentialsHandler = (
  leaf: { id: string; owner: Owner },
  core: CoreServices,
) => unknown | Promise<unknown>;

export interface GladeExtensionApi {
  readonly name: string;
  /** Its `config` from the server's config, secrets included ({} when none). Validate it before use. */
  readonly config: unknown;
  /**
   * Handles an action or an event. An action's handlers (`leaf.create`) get `(c)` before it, one
   * after another in extension load order, then registration order; any of them can throw `Denied`
   * to stop it. An event's handlers (`leaf.created`) get `(e, core)` after it happened.
   */
  on<N extends ActionName | EventName>(name: N, handler: Handler<N>): void;
  /** The server's public URL, with no trailing slash: where people and agents reach the API. */
  readonly publicUrl: string;
  /**
   * Served at /v1/x/<name>, over HTTP and to leaves' agents, to owners and the operator. `c.var.principal` is the caller and `c.var.core` the core's services. A route added
   * after setup is refused when the API mounts them.
   */
  readonly routes: ExtensionRoutes;
  /**
   * Another Hono app served at the same /v1/x/<name>, for other callers: `routesFor("public")`,
   * `routesFor("owner")`, `routesFor("owner", "operator")`. Each handler in it, `use` middleware
   * included, runs only for those callers, and sees `c.var.principal` typed for them. The same
   * callers give the same app.
   */
  routesFor(caller: "public"): ExtensionRoutes<"public">;
  routesFor<C extends Exclude<RouteCaller, "public">>(...callers: [C, ...C[]]): ExtensionRoutes<C>;
  api: {
    /**
     * Adds middleware in front of every route of the API: the core's, this extension's and other
     * extensions'. It says who calls with `c.set("principal", …)`: an owner, or over HTTP the
     * operator. Answering without calling `next()`, or throwing `Denied`, refuses the request.
     *
     * Once any extension has added one, the core no longer says who a caller is: a request that
     * no middleware gave a principal reaches only `public` routes. A leaf's principal is the
     * core's, and middleware can refuse it but not change it. Middleware runs in extension load
     * order, then the order it was added in.
     */
    use(...middleware: ApiMiddleware[]): void;
  };
  leaf: {
    /**
     * Answers `glade-agent credentials <name>`, run by root in a leaf (one of its image's hooks,
     * say), with what the handler returns, as JSON. Names are unique across extensions.
     */
    credentials(name: string, handler: CredentialsHandler): void;
  };
  /** LogTape, category ["glade", "ext", <name>]. */
  readonly log: Logger;
  /**
   * Runs when the host stops, after event delivery has: for timers and connections the extension
   * started. Handlers run once, in reverse load order, each with 5 s (`STOP_TIMEOUT_MS` in the
   * host); a failure or timeout is logged and the next one runs.
   */
  onStop(handler: () => void | Promise<void>): void;
}

export interface Extension {
  readonly name: string;
  readonly setup: (glade: GladeExtensionApi) => void | Promise<void>;
}

export const EXTENSION_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export function checkExtensionName(name: string): void {
  if (!EXTENSION_NAME.test(name)) {
    throw new Error(`extension name "${name}" must match ${EXTENSION_NAME.source}`);
  }
}

export function defineExtension(
  name: string,
  setup: (glade: GladeExtensionApi) => void | Promise<void>,
): Extension {
  checkExtensionName(name);
  return { name, setup };
}

export interface ExtensionHost {
  /** Runs the action's handlers, then `perform`, the action itself, and settles as it does. */
  run<N extends ActionName, T>(action: N, input: ActionMap[N], perform: () => Promise<T>): Promise<T>;
  /** Whether any extension handles the action. */
  handles(action: ActionName): boolean;
  /**
   * Each extension's route apps, for the API to mount at /v1/x/<extension>: its `routes` first, then
   * each `routesFor` app in the order it was first asked for.
   */
  routes(): MountedRoutes[];
  /** Every extension's API middleware, in the order it runs. */
  middleware(): ApiMiddleware[];
  credentials(
    name: string,
    leaf: { id: string; owner: Owner },
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
  /**
   * Hands handlers the core's services and starts delivering events. The server's Control calls it as soon
   * as its leaves exist, before it builds the API or reconciles leaves, and again after a restart.
   */
  start(core: CoreServices): void;
  stop(): Promise<void>;
}

export type { ImageArtifact, EventMap };
