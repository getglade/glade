import { isAbsolute } from "node:path";
import { getLogger } from "@glade/log";
import {
  PROVIDER_PROTOCOL,
  ProviderFailure,
  VERB_TIMEOUT_MS,
  type ProviderInfo,
  type ProviderV1,
} from "./protocol.ts";
import { ExecutableProvider } from "./executable.ts";
import { loadProviderModule } from "./module.ts";

const log = getLogger("providers");

export type ProviderEntry = ModuleProviderEntry | ExecutableProviderEntry;

/** A trusted module that default-exports defineProvider(…), loaded into the process that uses it. */
export interface ModuleProviderEntry {
  name: string;
  /** The absolute path of a TypeScript or JavaScript module. */
  provider: string;
  executable?: never;
  /** Given to the module's setup and to every verb. Put the module's secrets here too. */
  config?: Record<string, unknown>;
  secrets?: never;
}

/** An executable that speaks the wire protocol (docs/provider-protocol.md), run once per verb. */
export interface ExecutableProviderEntry {
  name: string;
  /** The absolute path of the executable. */
  executable: string;
  provider?: never;
  /** Sent with every request. */
  config?: Record<string, unknown>;
  /** The executable's environment, besides PATH and HOME: nothing else of the process's reaches it. */
  secrets?: Record<string, string>;
}

export interface LoadedProvider {
  name: string;
  impl: ProviderV1;
  info: ProviderInfo;
  config: Record<string, unknown>;
}

/**
 * Which verbs a process may call. The server runs a leaf's lifecycle and never its channel, which
 * would carry session bytes; the gateway runs only the channel. Each loads its own copy of every
 * provider, with the same config, and its copy has only its own verbs.
 */
export type ProviderVerbs = "lifecycle" | "channel";

export interface LoadOptions {
  verbs: ProviderVerbs;
}

async function build(e: ProviderEntry, config: Record<string, unknown>): Promise<ProviderV1> {
  const name = e.name;
  const hasModule = e.provider !== undefined;
  const hasExecutable = e.executable !== undefined;
  if (hasModule === hasExecutable) {
    throw new Error(`provider "${name}" needs exactly one of provider (a module) and executable`);
  }

  if (e.provider !== undefined) {
    if (e.secrets !== undefined) {
      throw new Error(
        `provider "${name}": secrets are only for an executable; a module runs in this process, so put the values it needs in its config`,
      );
    }
    if (!isAbsolute(e.provider)) {
      throw new Error(`provider "${name}": ${e.provider} is not an absolute path to a module`);
    }
    return loadProviderModule(e.provider, { name, config });
  }

  if (!isAbsolute(e.executable)) {
    throw new Error(`provider "${name}": ${e.executable} is not an absolute path to an executable`);
  }
  const secrets = e.secrets ?? {};
  return new ExecutableProvider({
    name,
    path: e.executable,
    config,
    secrets: Object.keys(secrets),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...secrets },
  });
}

const major = (v: string) => v.split(".")[0];

export class Providers {
  private byName = new Map<string, LoadedProvider>();

  private constructor(list: LoadedProvider[]) {
    for (const p of list) {
      this.byName.set(p.name, p);
    }
  }

  static async load(entries: ProviderEntry[], opts: LoadOptions): Promise<Providers> {
    const loaded: LoadedProvider[] = [];
    for (const e of entries) {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(e.name)) {
        throw new Error(`provider name "${e.name}" must match [a-z][a-z0-9-]{0,31}`);
      }
      if (loaded.some((p) => p.name === e.name)) {
        throw new Error(`two providers are named "${e.name}"`);
      }

      const config = e.config ?? {};
      const impl = await build(e, config);
      loaded.push(await Providers.check(e.name, impl, config, opts.verbs));
    }
    return new Providers(loaded);
  }

  private static async check(
    name: string,
    raw: ProviderV1,
    config: Record<string, unknown>,
    verbs: ProviderVerbs,
  ): Promise<LoadedProvider> {
    const impl = onlyVerbs(withTimeouts(raw, name), verbs, name);
    const info = await impl.info();
    if (major(info.protocol) !== major(PROVIDER_PROTOCOL)) {
      const needed = major(PROVIDER_PROTOCOL);
      throw new Error(`provider "${name}" speaks protocol ${info.protocol}; this core needs ${needed}.x`);
    }
    if (info.capabilities.channel === "stdio" && !raw.channel) {
      throw new Error(`provider "${name}" declares the stdio channel but has no channel verb`);
    }

    log.info("Provider {name}: {provider} {version} (protocol {protocol}, channel {channel})", {
      name,
      provider: info.name,
      version: info.version,
      protocol: info.protocol,
      channel: info.capabilities.channel,
    });
    return { name, impl, info, config };
  }

  get(name: string): LoadedProvider | undefined {
    return this.byName.get(name);
  }

  list(): LoadedProvider[] {
    return [...this.byName.values()];
  }

  get default(): LoadedProvider | undefined {
    return this.byName.values().next().value;
  }
}

/** The provider with only the verbs this process may call: any other one fails, naming why. */
function onlyVerbs(p: ProviderV1, verbs: ProviderVerbs, name: string): ProviderV1 {
  if (verbs === "lifecycle") {
    const lifecycle: ProviderV1 = {
      info: () => p.info(),
      create: (r) => p.create(r),
      start: (r) => p.start(r),
      stop: (r) => p.stop(r),
      destroy: (r) => p.destroy(r),
      status: (r) => p.status(r),
    };
    return lifecycle;
  }

  const refuse = (verb: string) => {
    return async (): Promise<never> => {
      throw new Error(`the gateway doesn't run provider "${name}"'s ${verb}: the server does`);
    };
  };
  const channel: ProviderV1 = {
    info: () => p.info(),
    create: refuse("create"),
    start: refuse("start"),
    stop: refuse("stop"),
    destroy: refuse("destroy"),
    status: refuse("status"),
  };
  if (p.channel) {
    channel.channel = (r) => p.channel!(r);
  }
  return channel;
}

function withTimeouts(p: ProviderV1, name: string): ProviderV1 {
  const timed = <A extends unknown[], R>(
    verb: keyof typeof VERB_TIMEOUT_MS,
    fn: (...a: A) => Promise<R>,
    late?: (value: R) => void,
  ) => {
    return (...a: A): Promise<R> => {
      const ms = VERB_TIMEOUT_MS[verb];
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      const work = fn(...a);
      if (late) {
        const closeLate = (value: R) => {
          if (timedOut) {
            late(value);
          }
        };
        work.then(closeLate, () => {});
      }
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const failure = new ProviderFailure({
            code: "timeout",
            message: `provider "${name}" didn't answer ${verb} within ${ms / 1000}s`,
            retryable: true,
          });
          reject(failure);
        }, ms);
      });
      return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    };
  };

  const out: ProviderV1 = {
    info: timed("info", () => p.info()),
    create: timed("create", (r) => p.create(r)),
    start: timed("start", (r) => p.start(r)),
    stop: timed("stop", (r) => p.stop(r)),
    destroy: timed("destroy", (r) => p.destroy(r)),
    status: timed("status", (r) => p.status(r)),
  };
  if (p.channel) {
    out.channel = timed(
      "channel",
      (r) => p.channel!(r),
      (channel) => channel.close(),
    );
  }
  return out;
}
