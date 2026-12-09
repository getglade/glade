import { mkdirSync } from "node:fs";
import { publicListeners, type Listener } from "@glade/config";
import { createApi } from "./api/index.ts";
import { Control } from "./control/index.ts";
import type { ImageRecord } from "@glade/core";
import type { Images } from "./images/index.ts";
import { getLogger, setupLogging } from "@glade/log";
import { Providers } from "@glade/providers";
import { Store } from "./store/index.ts";
import { ConfigError, loadConfig, type ServerConfig } from "./config.ts";
import { loadExtensions } from "./extensions/load.ts";
import { ensurePrebuiltImages, prebuiltRecords } from "./images/prebuilt.ts";
import { ensureDefaultImage, setupImages } from "./images/setup.ts";

setupLogging();
const log = getLogger("server");

/** A database URL without its password, for logs. */
function redact(url: string): string {
  return url.replace(/\/\/([^:@/]+):[^@/]*@/, "//$1:***@");
}

function fatal(msg: string): never {
  log.fatal("{message}", { message: msg });
  process.exit(1);
}

function fail(what: string) {
  return (e: Error) => {
    const message = e instanceof ConfigError ? e.message : `${what}: ${e.message}`;
    return fatal(message);
  };
}

async function loadConfigOrExit(): Promise<ServerConfig> {
  try {
    return await loadConfig();
  } catch (e) {
    const message =
      e instanceof ConfigError ? e.message : `Couldn't load the config: ${(e as Error).message}`;
    return fatal(message);
  }
}

const config = await loadConfigOrExit();
log.info("Config from {file}", { file: config.file });

mkdirSync(config.dataDir, { recursive: true });

function databaseFailed(error: Error): never {
  const where = redact(config.databaseUrl);
  return fatal(
    `Couldn't open the database at ${where}: ${error.message}. Locally, start it with:  pnpm db:up`,
  );
}

const store = await Store.open(config.databaseUrl, { migrate: config.migrateOnStart }).catch(databaseFailed);

const extensions = await loadExtensions(config.extensions, { store, publicUrl: config.publicUrl }).catch(
  fail("Couldn't load the extensions"),
);

const providers = await Providers.load(config.providers, {
  verbs: "lifecycle",
}).catch(fail("Couldn't load the providers"));

function setupImagesOrExit(): Images {
  try {
    return setupImages({
      store,
      host: extensions,
      providers,
      prebuilt: config.images !== undefined,
      registry: config.registry,
      dataDir: config.dataDir,
      welcomeScreen: config.welcomeScreen,
    });
  } catch (e) {
    return fail("Couldn't set up the image builder")(e as Error);
  }
}

async function defaultImageOrExit(): Promise<ImageRecord> {
  if (config.images) {
    const records = prebuiltRecords(store.db);
    return ensurePrebuiltImages(records, providers, config.images, config.defaultImage).catch(
      fail("Couldn't record the prebuilt images"),
    );
  }
  return ensureDefaultImage(images, providers, config.defaultImage).catch(
    fail("Couldn't build the default image"),
  );
}

const images = setupImagesOrExit();
await images.resume().catch(fail("Couldn't read the queued image builds"));
const defaultImage = await defaultImageOrExit();

const providerSummaries = () => {
  return providers.list().map((p) => {
    return { name: p.name, version: p.info.version, capabilities: p.info.capabilities };
  });
};

const control = new Control({
  store,
  providers,
  extensions,
  images,
  defaultImage: defaultImage.id,
  agentUrl: config.agentUrl,
  listen: config.listen,
  internalToken: config.internalToken,
  api: ({ leaves, admin }) => {
    return createApi({
      db: store.db,
      leaves,
      admin,
      images,
      providers: providerSummaries,
      extensions,
      publicUrl: config.publicUrl,
    });
  },
});
await control.start().catch(fail("Couldn't start the server"));
warnIfPublic(config.listen);
const providerSummary = providers
  .list()
  .map((p) => `${p.name} (${p.info.name})`)
  .join(", ");
log.info("Ready: the API is at {api}; the gateway connects to {internal}", {
  api: `${config.publicUrl}/v1`,
  internal: `${config.listen.internal.host}:${config.listen.internal.port}`,
  agentUrl: config.agentUrl,
  providers: providerSummary,
  defaultImage: `${config.defaultImage} (${defaultImage.id})`,
});

// Last resort. A rejection nobody handled is a bug to log, not a reason to drop every connection;
// an uncaught exception may have left state half-changed, so the process logs it and exits.
process.on("unhandledRejection", (error) => {
  log.error("A promise failed and nothing handled it: {error}", { error });
});
process.on("uncaughtException", (error) => {
  log.fatal("Exiting after an uncaught exception: {error}", { error });
  process.exit(1);
});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) {
      return process.exit(1);
    }
    stopping = true;
    log.info("Stopping ({signal}); leaves keep running", { signal });
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();

    try {
      await control.close();
      await store.close();
    } catch (error) {
      log.error("Stopping failed: {error}", { error });
    }
    process.exit(0);
  });
}

/** The API makes every caller the operator by default, so a public address is worth a loud line. */
function warnIfPublic(listen: Record<string, Listener>): void {
  for (const { name, host, port } of publicListeners(listen)) {
    log.warn(
      "listen.{name} is on a public address ({host}:{port}). Glade has no sign-in by default; keep it on a private network",
      { name, host, port },
    );
  }
}
