import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import type pg from "pg";
import type { Db } from "../store/index.ts";
import { getLogger } from "@glade/log";
import {
  type ApiMiddleware,
  ACTION_TIMEOUT_MS,
  checkExtensionName,
  FAIL_CLOSED,
  type ActionMap,
  type ActionName,
  type CoreServices,
  type CredentialsHandler,
  type EventName,
  type Extension,
  type ExtensionHost,
  type ExtensionRoutes,
  type GladeEvent,
  type GladeExtensionApi,
  type MountedRoutes,
  type RouteCaller,
} from "@glade/core";
import { EventDelivery } from "./delivery.ts";
import type { HostLogger } from "./log.ts";
import { runAction, type ActionEntry } from "./actions.ts";
import { ACTION_NAMES, EVENT_NAMES, isActionName, isEventName } from "./names.ts";
import { errorMessage, withTimeout } from "./timeout.ts";

const CREDENTIALS_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;

/** An extension itself, or the absolute path of the module that default-exports it. */
type ExtensionModule = Extension | string;

/** One entry of the server config's `extensions`: the module and its own settings. */
export interface ExtensionEntry {
  module: ExtensionModule;
  config?: unknown;
}

export type ExtensionSource = ExtensionModule | ExtensionEntry;

export interface ExtensionHostOptions {
  db: Db;
  extensions: readonly ExtensionSource[];
  /** The server's public URL (`glade.publicUrl`): where people and agents reach the API. */
  publicUrl: string;
}

export type RunningExtensionHost = ExtensionHost;

const CREDENTIALS_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ROUTE_CALLERS: readonly RouteCaller[] = ["owner", "operator", "public"];
const DEFAULT_CALLERS: readonly RouteCaller[] = ["owner", "operator"];

type AnyRoutes = ExtensionRoutes<RouteCaller>;

interface Mounted extends MountedRoutes {
  routeCount: number;
}

export async function createExtensionHost(opts: ExtensionHostOptions): Promise<RunningExtensionHost> {
  const log: HostLogger = getLogger("core", "extensions");
  const publicUrl = publicUrlOf(opts.publicUrl);
  const pool = poolOf(opts.db);
  const chains = new Map<ActionName, ActionEntry[]>();
  const mounted: Mounted[] = [];
  const middleware: ApiMiddleware[] = [];
  const credentials = new Map<string, { extension: string; handler: CredentialsHandler }>();
  const delivery = new EventDelivery(pool, log);
  const names: string[] = [];
  const stopHandlers: { extension: string; handler: () => void | Promise<void> }[] = [];

  let started: CoreServices | undefined;
  const core = (): CoreServices => {
    if (!started) {
      throw new Error("the extension host hasn't been started with the core's services");
    }
    return started;
  };

  for (const source of opts.extensions) {
    const entry = entryOf(source);
    const ext = await loadExtension(entry.module);
    checkExtensionName(ext.name);
    if (names.includes(ext.name)) {
      throw new Error(`extension "${ext.name}" is listed twice`);
    }
    names.push(ext.name);

    const name = ext.name;
    let open = true;
    const during = (what: string) => {
      if (!open) {
        throw new Error(`extension "${name}": ${what} must be called during setup`);
      }
    };
    const eventCounts = new Map<EventName, number>();

    const apps = new Map<string, Mounted>();
    const appFor = (callers: readonly RouteCaller[]): AnyRoutes => {
      const key = callers.join(",");
      const known = apps.get(key);
      if (known) {
        return known.app;
      }

      const app: AnyRoutes = new Hono();
      app.use(async (c, next) => {
        c.set("core", core());
        await next();
      });
      apps.set(key, { extension: name, callers, app, routeCount: 0 });
      return app;
    };
    const routes = appFor(DEFAULT_CALLERS) as unknown as ExtensionRoutes;

    const api: GladeExtensionApi = {
      name,
      config: entry.config ?? {},
      on(event, handler) {
        during("on");
        if (typeof handler !== "function") {
          throw new Error(`extension "${name}": the handler for ${String(event)} must be a function`);
        }

        if (isActionName(event)) {
          const list = chains.get(event) ?? [];
          list.push({ extension: name, handler: handler as ActionEntry["handler"] });
          chains.set(event, list);
          return;
        }

        if (isEventName(event)) {
          const index = eventCounts.get(event) ?? 0;
          eventCounts.set(event, index + 1);
          const handle = handler as (
            e: GladeEvent,
            core: CoreServices,
            signal: AbortSignal,
          ) => void | Promise<void>;
          delivery.add(name, event, index, (e, signal) => handle(e, core(), signal));
          return;
        }

        const known = [...ACTION_NAMES, ...EVENT_NAMES].join(", ");
        throw new Error(`extension "${name}": unknown action or event "${String(event)}" (known: ${known})`);
      },
      publicUrl,
      routes,
      routesFor(...callers: RouteCaller[]) {
        during("routesFor");
        return appFor(routeCallers(name, callers)) as never;
      },
      api: {
        use(...handlers) {
          during("api.use");
          for (const handler of handlers) {
            if (typeof handler !== "function") {
              throw new Error(`extension "${name}": API middleware must be a function`);
            }
            middleware.push(async (c, next) => {
              c.set("core", core());
              return handler(c, next);
            });
          }
        },
      },
      leaf: {
        credentials(credName, handler) {
          during("leaf.credentials");
          if (typeof credName !== "string" || !CREDENTIALS_NAME.test(credName)) {
            throw new Error(
              `extension "${name}": credentials name "${String(credName)}" must match ${CREDENTIALS_NAME}`,
            );
          }
          if (typeof handler !== "function") {
            throw new Error(`extension "${name}": credentials ${credName} handler must be a function`);
          }
          const taken = credentials.get(credName);
          if (taken) {
            throw new Error(
              `extension "${name}": credentials "${credName}" are already registered by "${taken.extension}"`,
            );
          }
          credentials.set(credName, { extension: name, handler });
        },
      },
      log: getLogger("ext", name),
      onStop(handler) {
        during("onStop");
        if (typeof handler !== "function") {
          throw new Error(`extension "${name}": the onStop handler must be a function`);
        }
        stopHandlers.push({ extension: name, handler });
      },
    };

    try {
      await ext.setup(api);
    } catch (error) {
      throw new Error(`extension "${name}" failed to load: ${errorMessage(error)}`, { cause: error });
    } finally {
      open = false;
    }
    for (const m of apps.values()) {
      mounted.push({ ...m, routeCount: m.app.routes.length });
    }
  }

  await delivery.init();
  if (names.length > 0) {
    log.info("Loaded extensions {extensions}", { extensions: names });
  }

  return {
    async run<N extends ActionName, T>(
      action: N,
      input: ActionMap[N],
      perform: () => Promise<T>,
    ): Promise<T> {
      if (!isActionName(action)) {
        throw new Error(`unknown action "${String(action)}"`);
      }

      const entries = chains.get(action) ?? [];
      if (entries.length === 0) {
        return perform();
      }

      const frozen = deepFreeze(structuredClone(input));
      const context = () => {
        if (action === "image.register") {
          return Object.freeze({ action, input: frozen });
        }
        return Object.freeze({ action, input: frozen, core: core() });
      };
      const options = { action, failClosed: FAIL_CLOSED[action], timeoutMs: ACTION_TIMEOUT_MS, log, context };
      return runAction(entries, options, perform);
    },

    handles(action) {
      return (chains.get(action)?.length ?? 0) > 0;
    },

    middleware() {
      return [...middleware];
    },
    routes() {
      for (const m of mounted) {
        if (m.app.routes.length !== m.routeCount) {
          throw new Error(`extension "${m.extension}": routes must be added during setup`);
        }
      }
      return mounted.map((m) => ({ extension: m.extension, callers: m.callers, app: m.app }));
    },

    async credentials(credName, leaf) {
      const entry = credentials.get(credName);
      if (!entry) {
        return { ok: false, error: "no such credentials" };
      }

      try {
        const mint = () => entry.handler(leaf, core());
        const value = await withTimeout(mint, CREDENTIALS_TIMEOUT_MS, `credentials ${credName}`);
        if (JSON.stringify(value) === undefined) {
          throw new Error("returned a value that isn't JSON");
        }
        return { ok: true, value };
      } catch (error) {
        log.error("Extension {extension}: credentials {credentials} for leaf {leafId} failed: {error}", {
          extension: entry.extension,
          credentials: credName,
          leafId: leaf.id,
          owner: leaf.owner,
          error: errorMessage(error),
        });
        return { ok: false, error: `credentials "${credName}" are unavailable` };
      }
    },

    start(services) {
      started = services;
      delivery.start();
    },
    async stop() {
      await delivery.stop();

      const handlers = stopHandlers.splice(0).toReversed();
      for (const { extension, handler } of handlers) {
        try {
          await withTimeout(handler, STOP_TIMEOUT_MS, `extension ${extension} stopping`);
        } catch (error) {
          log.error("Extension {extension} failed to stop: {error}", {
            extension,
            error: errorMessage(error),
          });
        }
      }
    },
  };
}

/** The callers in a fixed order, so the same set gives the same app; throws on a set that can't be. */
function routeCallers(extension: string, callers: readonly unknown[]): RouteCaller[] {
  if (callers.length === 0) {
    throw new Error(`extension "${extension}": routesFor needs at least one caller`);
  }
  for (const caller of callers) {
    if (!ROUTE_CALLERS.includes(caller as RouteCaller)) {
      const known = ROUTE_CALLERS.join(", ");
      throw new Error(`extension "${extension}": unknown caller "${String(caller)}" (known: ${known})`);
    }
  }
  if (callers.includes("public") && callers.length > 1) {
    throw new Error(`extension "${extension}": "public" routes are open to anyone, so "public" stands alone`);
  }
  return ROUTE_CALLERS.filter((caller) => callers.includes(caller));
}

function publicUrlOf(url: string): string {
  if (typeof url !== "string" || !/^https?:\/\/[^/]/.test(url)) {
    throw new Error(`the extension host needs the server's public http(s) URL, not ${String(url)}`);
  }
  return url.replace(/\/+$/, "");
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

function entryOf(source: ExtensionSource): ExtensionEntry {
  const isEntry = typeof source === "object" && "module" in source;
  if (isEntry) {
    return source;
  }
  return { module: source };
}

async function loadExtension(source: ExtensionModule): Promise<Extension> {
  if (typeof source === "object") {
    return checkExtension(source, "an extension object");
  }

  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(source).href)) as { default?: unknown };
  } catch (error) {
    throw new Error(`extension module ${source} failed to import: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  return checkExtension(mod.default, `module ${source}`);
}

function checkExtension(value: unknown, what: string): Extension {
  const ext = value as Partial<Extension> | null | undefined;
  if (!ext || typeof ext.name !== "string" || typeof ext.setup !== "function") {
    throw new Error(`${what} is not an extension (default-export defineExtension(name, setup))`);
  }
  return ext as Extension;
}

function poolOf(db: Db): pg.Pool {
  const client = (db as Db & { $client?: unknown }).$client as Partial<pg.Pool> | undefined;
  if (!client || typeof client.connect !== "function" || typeof client.totalCount !== "number") {
    throw new Error("createExtensionHost needs a drizzle database backed by a pg.Pool");
  }
  return client as pg.Pool;
}
