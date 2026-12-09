import { pathToFileURL } from "node:url";
import type { ProviderV1 } from "./protocol.ts";
import type { ProviderContext } from "./types.ts";

/**
 * A provider module: a trusted TypeScript or JavaScript module, named by absolute path in Glade's
 * config, that default-exports defineProvider(setup). Each process (the server, the gateway) calls
 * setup once with the entry's name and config, and keeps the provider it returns for its whole
 * life, so SDK clients and connections persist between verbs.
 *
 *   export default defineProvider(({ name, config }) => {
 *     const client = new CloudClient(parseConfig(config));
 *     return {
 *       info: async () => ({ … }),
 *       create: async (req) => { … },
 *       …
 *     };
 *   });
 */
export interface ProviderDefinition {
  readonly setup: (ctx: ProviderContext) => ProviderV1 | Promise<ProviderV1>;
}

export function defineProvider(
  setup: (ctx: ProviderContext) => ProviderV1 | Promise<ProviderV1>,
): ProviderDefinition {
  return { setup };
}

const VERBS = ["info", "create", "start", "stop", "destroy", "status"] as const;

export async function loadProviderModule(path: string, ctx: ProviderContext): Promise<ProviderV1> {
  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(path).href)) as { default?: unknown };
  } catch (error) {
    throw new Error(`provider "${ctx.name}": module ${path} failed to import: ${messageOf(error)}`, {
      cause: error,
    });
  }

  const definition = mod.default as Partial<ProviderDefinition> | null | undefined;
  if (!definition || typeof definition.setup !== "function") {
    throw new Error(
      `provider "${ctx.name}": module ${path} is not a provider (default-export defineProvider(setup))`,
    );
  }

  let provider: unknown;
  try {
    provider = await definition.setup(ctx);
  } catch (error) {
    throw new Error(`provider "${ctx.name}": setup in ${path} failed: ${messageOf(error)}`, { cause: error });
  }
  return checkProvider(provider, `provider "${ctx.name}": setup in ${path}`);
}

function checkProvider(value: unknown, what: string): ProviderV1 {
  if (!value || typeof value !== "object") {
    throw new Error(`${what} must return a provider object`);
  }

  const provider = value as Record<string, unknown>;
  for (const verb of VERBS) {
    if (typeof provider[verb] !== "function") {
      throw new Error(`${what} returned a provider with no ${verb} verb`);
    }
  }
  const channel = provider.channel;
  if (channel !== undefined && typeof channel !== "function") {
    throw new Error(`${what} returned a provider whose channel is not a function`);
  }
  return value as ProviderV1;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
