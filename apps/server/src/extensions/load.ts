import { createExtensionHost, type ExtensionEntry, type RunningExtensionHost } from "./host.ts";
import type { Store } from "../store/index.ts";
import { ConfigError } from "../config.ts";

export async function loadExtensions(
  entries: ExtensionEntry[],
  deps: { store: Store; publicUrl: string },
): Promise<RunningExtensionHost> {
  try {
    return await createExtensionHost({ db: deps.store.db, extensions: entries, publicUrl: deps.publicUrl });
  } catch (e) {
    throw new ConfigError(`Couldn't load the extensions: ${(e as Error).message}`);
  }
}
