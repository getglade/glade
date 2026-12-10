import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionHost, ImageRecord } from "@glade/core";
import type { Providers } from "@glade/providers";
import { ImageBuilder, Images } from "./index.ts";
import { getLogger } from "@glade/log";
import type { Arch } from "@glade/providers";
import type { Store } from "../store/index.ts";
import { ConfigError } from "../config.ts";

const log = getLogger("server", "images");
const AGENT_DIR = resolve(import.meta.dirname, "../../../../agent");
/** `registry: local`: OCI images stay in this machine's Docker engine, named by their image IDs. */
const LOCAL_REGISTRY = "local";

export function setupImages(opts: {
  store: Store;
  host: ExtensionHost;
  providers: Providers;
  prebuilt: boolean;
  registry?: string;
  dataDir: string;
  welcomeScreen: boolean;
}): Images {
  if (opts.prebuilt) {
    return new Images({ db: opts.store.db, host: opts.host });
  }

  const caps = opts.providers.list().map((p) => ({ name: p.name, ...p.info.capabilities }));
  const arches = [...new Set(caps.flatMap((c) => c.arch))] as Arch[];
  const oci = caps.filter((c) => c.images.includes("oci"));
  if (oci.length && !opts.registry) {
    const names = oci.map((c) => `"${c.name}"`).join(", ");
    throw new ConfigError(
      `Provider ${names} runs OCI images, so the image builder needs a registry to push them to: set \`registry\` (e.g. localhost:5000/glade) in the config, or \`registry: local\` to keep them in this machine's Docker engine for a provider that uses the same engine`,
    );
  }

  const keepLocal = opts.registry === LOCAL_REGISTRY;
  const agent = buildAgent(arches);
  const builder = new ImageBuilder({
    registry: oci.length && !keepLocal ? opts.registry : undefined,
    keepLocal: oci.length > 0 && keepLocal,
    agent: agent.binaries,
    agentVersion: agent.version,
    arches,
    workDir: join(opts.dataDir, "images"),
    welcome: opts.welcomeScreen,
  });
  return new Images({ db: opts.store.db, host: opts.host, builder });
}

export interface BuiltAgent {
  binaries: Partial<Record<Arch, string>>;
  version: string;
}

export function buildAgent(arches: Arch[], prebuiltDir = process.env.GLADE_AGENT_DIST): BuiltAgent {
  let dist: string;
  let source: string;
  if (prebuiltDir) {
    dist = prebuiltDir;
    source = `GLADE_AGENT_DIST (${prebuiltDir})`;
    log.info("Using the glade-agent built ahead of time in {dir}", { dir: dist });
  } else {
    dist = join(AGENT_DIR, "dist");
    source = "agent/build.sh";
    log.info("Building glade-agent from {dir} with agent/build.sh", { dir: AGENT_DIR });
    try {
      execFileSync("sh", [join(AGENT_DIR, "build.sh")], { stdio: ["ignore", "ignore", "pipe"] });
    } catch (e) {
      throw new ConfigError(
        `Couldn't build glade-agent (agent/build.sh needs Go 1.27): ${(e as Error).message}`,
      );
    }
  }

  const binaries: Partial<Record<Arch, string>> = {};
  for (const arch of arches) {
    const path = join(dist, `glade-agent-linux-${arch}`);
    if (!existsSync(path)) {
      throw new ConfigError(`${source} has no ${path}`);
    }
    binaries[arch] = path;
  }
  const versionFile = join(dist, "VERSION");
  if (!existsSync(versionFile)) {
    throw new ConfigError(`${source} has no ${versionFile}`);
  }
  const version = readFileSync(versionFile, "utf8").trim();
  return { binaries, version };
}

export async function ensureDefaultImage(
  images: Images,
  providers: Providers,
  source: string,
): Promise<ImageRecord> {
  const runsEverywhere = (img: ImageRecord) => {
    return providers.list().every((p) => images.artifactFor(img, p.info.capabilities));
  };
  const operatorImages = await images.bySource(null, source);
  const ready = operatorImages.find((i) => i.status === "ready" && runsEverywhere(i));
  const inProgress = operatorImages.find((i) => i.status === "pending" || i.status === "building");
  let image = ready ?? inProgress;
  if (!image) {
    log.info("Registering the default image {source}", { source });
    image = await images.register(null, { name: source, source });
  }
  if (image.status !== "ready") {
    const t0 = performance.now();
    log.info("Building the default image {source} ({id}); the first build fetches Rex and probes the image", {
      source,
      id: image.id,
    });
    image = await images.whenBuilt(image.id);
    if (image.status !== "ready") {
      throw new Error(`the default image ${source} didn't build: ${image.error ?? image.status}`);
    }

    const ms = Math.round(performance.now() - t0);
    log.info("Default image {source} ({id}) built in {ms}ms", { source, id: image.id, ms });
  }
  return image;
}
