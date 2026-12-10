import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ImageArtifact, ProviderEntry } from "@glade/providers";

export type { ProviderEntry } from "@glade/providers";

const root = resolve(import.meta.dirname, "../../..");

/** The config file at the repository root, unless GLADE_CONFIG names another. */
export const CONFIG_FILE = "glade.config.ts";

const DEFAULT_IMAGE = "alpine:3.23";

export const IMAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const ARCHES = ["amd64", "arm64"];

const DOCKER_EXAMPLE = join(root, "examples/provider-docker/index.ts");

const DEFAULT_LISTEN = {
  ssh: { host: "127.0.0.1", port: 2222 },
  agent: { host: "127.0.0.1", port: 8722 },
  api: { host: "127.0.0.1", port: 8723 },
  internal: { host: "127.0.0.1", port: 8724 },
};

/**
 * Glade's settings: one TypeScript module, glade.config.ts, that both processes import. Its default
 * export is defineConfig({ server, gateway }). The server calls only server() and the gateway only
 * gateway(), so fetch each process's secrets inside its own function. Code at the top of the file
 * runs in both processes. Extensions and providers are named by module path and never imported
 * here, so the gateway loads no extension code.
 *
 *   import { defineConfig } from "@glade/config";
 *
 *   export default defineConfig({
 *     server: async () => ({
 *       internalToken: process.env.GLADE_INTERNAL_TOKEN,
 *       databaseUrl: "postgres://glade:glade@127.0.0.1:5432/glade",
 *       providers,
 *     }),
 *     gateway: async () => ({
 *       internalToken: process.env.GLADE_INTERNAL_TOKEN,
 *       providers,
 *     }),
 *   });
 *
 * GLADE_CONFIG names another file. Each key is documented on ServerSettings and GatewaySettings.
 */
export interface GladeConfig {
  server: () => ServerSettings | Promise<ServerSettings>;
  gateway: () => GatewaySettings | Promise<GatewaySettings>;
}

export function defineConfig(config: GladeConfig): GladeConfig {
  return config;
}

export interface Listener {
  host: string;
  port: number;
}

/**
 * The listeners that face a public network: a wildcard host (0.0.0.0 or ::) or a public IP. Loopback,
 * private ranges (10/8, 172.16/12, 192.168/16, fc00::/7), link-local and 100.64/10, where tailnets
 * give addresses, are not public. A host name is not judged: it is the operator's to know.
 */
export function publicListeners(listen: Record<string, Listener>): Array<Listener & { name: string }> {
  const found: Array<Listener & { name: string }> = [];
  for (const [name, listener] of Object.entries(listen)) {
    if (isPublicHost(listener.host)) {
      found.push({ name, ...listener });
    }
  }
  return found;
}

function isPublicHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const version = isIP(bare);
  if (version === 4) {
    return isPublicIPv4(bare);
  }
  if (version === 6) {
    return isPublicIPv6(bare);
  }
  return false;
}

function isPublicIPv4(address: string): boolean {
  const [a = 0, b = 0] = address.split(".").map(Number);
  const local =
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127);
  return !local;
}

function isPublicIPv6(address: string): boolean {
  if (address === "::1") {
    return false;
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (mapped?.[1]) {
    return isPublicIPv4(mapped[1]);
  }
  const first = parseInt(address.split(":")[0] || "0", 16);
  const local = (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  return !local;
}

/** An extension module and its own settings (`glade.config`); a bare path has none. */
export interface ExtensionEntry {
  module: string;
  config?: Record<string, unknown>;
}

/**
 * An image built ahead of time with `pnpm image:build`, which prints this entry. The server runs it
 * as it is and never builds it.
 */
export interface PrebuiltImage {
  /** How the config and the API name it: 1 to 64 of a-z, 0-9, ".", "_" and "-". */
  name: string;
  /** One OCI artifact per architecture, each by a ref the providers can pull. */
  artifacts: ImageArtifact[];
  /** The source's ENTRYPOINT then CMD, which sessions on the image run; absent for a shell. */
  command?: string[];
}

export interface ServerSettings {
  listen?: {
    /** The public API (/v1). Default 127.0.0.1:8723. */
    api?: Partial<Listener>;
    /** The internal API the gateway calls. Default 127.0.0.1:8724. */
    internal?: Partial<Listener>;
  };
  /**
   * Where API clients and browsers reach listen.api; extensions build links from it
   * (glade.publicUrl). Default http://<listen.api>.
   */
  publicUrl?: string;
  /**
   * GLADE_URL: where dial-home agents reach the gateway's agent listener. Default
   * http://127.0.0.1:8722, the gateway's default listener.
   */
  agentUrl?: string;
  /** What the gateway must send. At least 32 characters, the same as the gateway's. */
  internalToken: string | undefined;
  /** Postgres. The schema is migrated on start unless migrateOnStart is false. */
  databaseUrl: string;
  /** False where the server's role can't change the schema: run `pnpm db:migrate` first. Default true. */
  migrateOnStart?: boolean;
  /** Image builds. Default .data at the repository root. */
  dataDir?: string;
  /**
   * Providers (docs/provider-protocol.md): each a module by absolute path (`provider`), or an
   * executable by absolute path (`executable`). The first is the default for new leaves. The server
   * runs their lifecycle verbs.
   */
  providers: ProviderEntry[];
  /** Trusted modules that default-export defineExtension(…), by absolute path, loaded in order. */
  extensions?: (string | ExtensionEntry)[];
  /**
   * Images built ahead of time (`pnpm image:build`). When set, the server builds nothing: it runs
   * only these, needs no Docker, agent binary or registry, and refuses to register images by source.
   */
  images?: PrebuiltImage[];
  /**
   * The image new leaves run. Without `images`, an OCI reference, built at first start; default
   * alpine:3.23. With `images`, the name of one of them; default the first.
   */
  defaultImage?: string;
  /**
   * Where the image builder pushes OCI images, needed only when a provider takes them. `local`
   * keeps them in this machine's Docker engine, for a provider on that engine. Unused with `images`.
   */
  registry?: string;
  /**
   * Build images with the welcome screen (`glade welcome` in a person's first shell). Default true.
   * Unused with `images`: `pnpm image:build --no-welcome` leaves it out of a prebuilt image.
   */
  welcomeScreen?: boolean;
}

export interface GatewaySettings {
  listen?: {
    /** Rex clients. Default 127.0.0.1:2222. */
    ssh?: Partial<Listener>;
    /** Dial-home agents (/agent/v1). Default 127.0.0.1:8722. */
    agent?: Partial<Listener>;
  };
  /** The SSH address shown to people. Default the SSH listener's host. */
  publicHost?: string;
  /** The SSH port shown to people, where it differs from the listener's (behind a published port). Default the SSH listener's port. */
  publicPort?: number;
  /** Where the gateway reaches the server's internal API. Default http://127.0.0.1:8724. */
  internalUrl?: string;
  /** What the server expects. At least 32 characters, the same as the server's. */
  internalToken: string | undefined;
  /** The host key, host-id and recordings. Default .data at the repository root. */
  dataDir?: string;
  /** The same providers as the server's; the gateway runs only their channel. */
  providers: ProviderEntry[];
  idle?: {
    /** Stop a leaf this long after its last connection closes; 0 never stops. Default 300. */
    stopSeconds?: number;
    /** Stop a connected leaf once nobody has typed for this long… (0 turns it off). Default 1200. */
    inputSeconds?: number;
    /** …and its agent hasn't reported it busy for this long. Default 300. */
    busySeconds?: number;
  };
  agent?: {
    activityIntervalSeconds?: number;
  };
  /** Write every control message to <dataDir>/recordings. Default false. */
  record?: boolean;
}

export interface ServerConfig {
  file: string;
  listen: { api: Listener; internal: Listener };
  publicUrl: string;
  agentUrl: string;
  internalToken: string;
  dataDir: string;
  databaseUrl: string;
  migrateOnStart: boolean;
  providers: ProviderEntry[];
  extensions: ExtensionEntry[];
  images: PrebuiltImage[] | undefined;
  defaultImage: string;
  registry: string | undefined;
  welcomeScreen: boolean;
}

export interface GatewayConfig {
  file: string;
  listen: { ssh: Listener; agent: Listener };
  publicHost: string | undefined;
  publicPort: number;
  internal: { url: string; token: string };
  dataDir: string;
  providers: ProviderEntry[];
  idle: { stopSeconds: number; inputSeconds: number; busySeconds: number };
  agent: { activityIntervalSeconds: number };
  record: boolean;
}

export class ConfigError extends Error {}

export function configFile(): string {
  const named = process.env.GLADE_CONFIG;
  if (named) {
    return resolve(named);
  }
  return join(root, CONFIG_FILE);
}

/** The server's settings: imports the config file and calls only its server(). */
export async function loadServerConfig(): Promise<ServerConfig> {
  const file = configFile();
  const config = await importConfig(file);
  const check = new Checker(file, "server()");
  const raw = await settingsOf(config, "server", check);
  const listen = raw.listen ?? {};

  const api = listener(listen.api, DEFAULT_LISTEN.api, "listen.api", check);
  const internal = listener(listen.internal, DEFAULT_LISTEN.internal, "listen.internal", check);
  distinctPorts({ api, internal }, check);

  const databaseUrl = check.str(raw.databaseUrl, "databaseUrl");
  if (!databaseUrl) {
    throw new ConfigError(
      `${check.where("databaseUrl")} is required: the Postgres the server keeps its records in`,
    );
  }

  const images = prebuiltImages(raw.images, check);
  const defaultImage = defaultImageOf(check.str(raw.defaultImage, "defaultImage"), images, check);

  return {
    file,
    listen: { api, internal },
    publicUrl: url(check.str(raw.publicUrl, "publicUrl"), api, "publicUrl", check),
    agentUrl: url(check.str(raw.agentUrl, "agentUrl"), DEFAULT_LISTEN.agent, "agentUrl", check),
    internalToken: secret(raw.internalToken, "internalToken", check),
    dataDir: dataDir(raw, check),
    databaseUrl,
    migrateOnStart: check.bool(raw.migrateOnStart, "migrateOnStart") ?? true,
    providers: providerEntries(raw.providers, check),
    extensions: extensionEntries(raw.extensions, check),
    images,
    defaultImage,
    registry: check.str(raw.registry, "registry"),
    welcomeScreen: check.bool(raw.welcomeScreen, "welcomeScreen") ?? true,
  };
}

/** The gateway's settings: imports the config file and calls only its gateway(). */
export async function loadGatewayConfig(): Promise<GatewayConfig> {
  const file = configFile();
  const config = await importConfig(file);
  const check = new Checker(file, "gateway()");
  const raw = await settingsOf(config, "gateway", check);
  const listen = raw.listen ?? {};

  const ssh = listener(listen.ssh, DEFAULT_LISTEN.ssh, "listen.ssh", check);
  const agent = listener(listen.agent, DEFAULT_LISTEN.agent, "listen.agent", check);
  distinctPorts({ ssh, agent }, check);

  const idle = raw.idle ?? {};
  const agentSettings = raw.agent ?? {};

  return {
    file,
    listen: { ssh, agent },
    publicHost: check.str(raw.publicHost, "publicHost"),
    publicPort: check.num(raw.publicPort, "publicPort", ssh.port),
    internal: {
      url: url(check.str(raw.internalUrl, "internalUrl"), DEFAULT_LISTEN.internal, "internalUrl", check),
      token: secret(raw.internalToken, "internalToken", check),
    },
    dataDir: dataDir(raw, check),
    providers: providerEntries(raw.providers, check),
    idle: {
      stopSeconds: check.num(idle.stopSeconds, "idle.stopSeconds", 300),
      inputSeconds: check.num(idle.inputSeconds, "idle.inputSeconds", 1200),
      busySeconds: check.num(idle.busySeconds, "idle.busySeconds", 300),
    },
    agent: {
      activityIntervalSeconds: check.num(
        agentSettings.activityIntervalSeconds,
        "agent.activityIntervalSeconds",
        15,
      ),
    },
    record: check.bool(raw.record, "record") ?? false,
  };
}

async function importConfig(file: string): Promise<GladeConfig> {
  if (!existsSync(file)) {
    throw new ConfigError(
      `No config file at ${file}: copy glade.config.example.ts to ${CONFIG_FILE} at the repository root, or name one with GLADE_CONFIG`,
    );
  }

  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (e) {
    throw new ConfigError(`Couldn't load the config file ${file}: ${(e as Error).message}`);
  }

  const config = mod.default as Partial<GladeConfig> | undefined;
  const isConfig = typeof config?.server === "function" && typeof config?.gateway === "function";
  if (!isConfig) {
    throw new ConfigError(`${file} must default-export defineConfig({ server, gateway })`);
  }
  return config as GladeConfig;
}

async function settingsOf(
  config: GladeConfig,
  part: "server" | "gateway",
  check: Checker,
): Promise<Record<string, any>> {
  let settings: unknown;
  try {
    settings = await config[part]();
  } catch (e) {
    throw new ConfigError(`${part}() in ${check.file} failed: ${(e as Error).message}`);
  }

  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new ConfigError(`${part}() in ${check.file} must return an object`);
  }
  return settings as Record<string, any>;
}

class Checker {
  readonly file: string;
  private readonly part: string;

  constructor(file: string, part: string) {
    this.file = file;
    this.part = part;
  }

  where(key: string): string {
    return `${this.part}.${key} in ${this.file}`;
  }

  str(value: unknown, key: string): string | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new ConfigError(`${this.where(key)} must be a string`);
    }
    return value;
  }

  bool(value: unknown, key: string): boolean | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "boolean") {
      throw new ConfigError(`${this.where(key)} must be true or false`);
    }
    return value;
  }

  num(value: unknown, key: string, fallback: number): number {
    if (value === undefined || value === null) {
      return fallback;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new ConfigError(`${this.where(key)} must be a number ≥ 0`);
    }
    return value;
  }

  record(value: unknown, key: string): Record<string, unknown> {
    if (value === undefined || value === null) {
      return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new ConfigError(`${this.where(key)} must be an object`);
    }
    return value as Record<string, unknown>;
  }
}

function listener(raw: unknown, fallback: Listener, key: string, check: Checker): Listener {
  const given = check.record(raw, key);
  return {
    host: check.str(given.host, `${key}.host`) ?? fallback.host,
    port: check.num(given.port, `${key}.port`, fallback.port),
  };
}

function distinctPorts(listeners: Record<string, Listener>, check: Checker): void {
  const [a, b] = Object.keys(listeners) as [string, string];
  const port = listeners[a]!.port;
  if (port !== 0 && port === listeners[b]!.port) {
    throw new ConfigError(
      `${check.where(`listen.${a}`)} and listen.${b} both use port ${port}: each needs its own`,
    );
  }
}

function secret(value: unknown, key: string, check: Checker): string {
  const given = check.str(value, key);
  if (!given) {
    throw new ConfigError(
      `${check.where(key)} is required: at least 32 characters, e.g. \`openssl rand -hex 32\``,
    );
  }
  if (given.length < 32) {
    throw new ConfigError(`${check.where(key)} must be at least 32 characters`);
  }
  return given;
}

function dataDir(raw: Record<string, any>, check: Checker): string {
  return check.str(raw.dataDir, "dataDir") ?? join(root, ".data");
}

function providerEntries(list: unknown, check: Checker): ProviderEntry[] {
  const none = list === undefined || list === null || (Array.isArray(list) && list.length === 0);
  if (none) {
    throw new ConfigError(
      [
        `No providers: add one to ${check.where("providers")}, e.g. the Docker example:`,
        "  providers: [",
        `    { name: "docker", provider: "${DOCKER_EXAMPLE}" },`,
        "  ]",
      ].join("\n"),
    );
  }
  if (!Array.isArray(list)) {
    throw new ConfigError(`${check.where("providers")} must be a list`);
  }

  return list.map((p: unknown, i: number) => {
    const key = `providers[${i}]`;
    const entry = check.record(p, key);

    const name = check.str(entry.name, `${key}.name`);
    if (!name) {
      throw new ConfigError(`${check.where(key)} needs a name`);
    }
    const provider = check.str(entry.provider, `${key}.provider`);
    const executable = check.str(entry.executable, `${key}.executable`);
    if (provider && executable) {
      throw new ConfigError(
        `${check.where(key)} ("${name}") has both a provider and an executable: give one, the module's path or the executable's`,
      );
    }
    if (!provider && !executable) {
      throw new ConfigError(
        `${check.where(key)} ("${name}") needs a provider (a module's path) or an executable (an executable's path)`,
      );
    }

    const config = check.record(entry.config, `${key}.config`);

    if (provider) {
      if (entry.secrets !== undefined) {
        throw new ConfigError(
          `${check.where(`${key}.secrets`)} ("${name}") is only for an executable: a module runs in the process that loads it, so put the values it needs in its config`,
        );
      }
      if (!isAbsolute(provider)) {
        throw new ConfigError(
          `${check.where(`${key}.provider`)} ("${name}") must be the absolute path of a provider module`,
        );
      }
      return { name, provider, config };
    }

    if (!executable || !isAbsolute(executable)) {
      throw new ConfigError(
        `${check.where(`${key}.executable`)} ("${name}") must be the absolute path of a provider executable`,
      );
    }

    const secrets = check.record(entry.secrets, `${key}.secrets`);
    for (const [variable, value] of Object.entries(secrets)) {
      if (typeof value !== "string") {
        throw new ConfigError(`${check.where(`${key}.secrets.${variable}`)} must be a string`);
      }
    }

    return { name, executable, config, secrets: secrets as Record<string, string> };
  });
}

function extensionEntries(list: unknown, check: Checker): ExtensionEntry[] {
  if (list === undefined || list === null) {
    return [];
  }
  if (!Array.isArray(list)) {
    throw new ConfigError(`${check.where("extensions")} must be a list`);
  }

  return list.map((e: unknown, i: number) => {
    const key = `extensions[${i}]`;
    if (typeof e === "string") {
      return { module: modulePath(e, key, check), config: {} };
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      throw new ConfigError(`${check.where(key)} must be an absolute module path or an object`);
    }

    const entry = e as Record<string, unknown>;
    if (entry.secrets !== undefined) {
      throw new ConfigError(
        `${check.where(`${key}.secrets`)} is gone: an extension runs in the server and is trusted, so put the values it needs in its config`,
      );
    }

    const module = check.str(entry.module, `${key}.module`);
    if (!module) {
      throw new ConfigError(`${check.where(key)} needs a module`);
    }

    const config = check.record(entry.config, `${key}.config`);
    return { module: modulePath(module, `${key}.module`, check), config };
  });
}

function prebuiltImages(list: unknown, check: Checker): PrebuiltImage[] | undefined {
  if (list === undefined || list === null) {
    return undefined;
  }
  if (!Array.isArray(list)) {
    throw new ConfigError(`${check.where("images")} must be a list`);
  }
  if (list.length === 0) {
    throw new ConfigError(
      `${check.where("images")} is empty: list the prebuilt images (\`pnpm image:build\` prints an entry), or leave images out to build them on this server`,
    );
  }

  const names = new Set<string>();
  return list.map((item: unknown, i: number) => {
    const key = `images[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ConfigError(`${check.where(key)} must be an object: { name, artifacts, command? }`);
    }
    const entry = item as Record<string, unknown>;

    const name = check.str(entry.name, `${key}.name`);
    if (!name) {
      throw new ConfigError(`${check.where(key)} needs a name`);
    }
    if (!IMAGE_NAME.test(name)) {
      throw new ConfigError(
        `${check.where(`${key}.name`)} ("${name}") must be 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit`,
      );
    }
    if (names.has(name)) {
      throw new ConfigError(`${check.where(`${key}.name`)}: two images are named "${name}"`);
    }
    names.add(name);

    const artifacts = imageArtifacts(entry.artifacts, `${key}.artifacts`, name, check);
    const command = imageCommand(entry.command, `${key}.command`, check);
    if (command) {
      return { name, artifacts, command };
    }
    return { name, artifacts };
  });
}

function imageArtifacts(list: unknown, key: string, name: string, check: Checker): ImageArtifact[] {
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError(`${check.where(key)} ("${name}") must list at least one artifact`);
  }

  const arches = new Set<string>();
  return list.map((item: unknown, i: number) => {
    const at = `${key}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ConfigError(`${check.where(at)} ("${name}") must be an object: { kind, ref, arch }`);
    }
    const artifact = item as Record<string, unknown>;

    if (artifact.kind !== "oci") {
      throw new ConfigError(`${check.where(`${at}.kind`)} ("${name}") must be "oci"`);
    }
    const arch = artifact.arch;
    if (typeof arch !== "string" || !ARCHES.includes(arch)) {
      throw new ConfigError(`${check.where(`${at}.arch`)} ("${name}") must be "amd64" or "arm64"`);
    }
    if (arches.has(arch)) {
      throw new ConfigError(`${check.where(key)} ("${name}") has two ${arch} artifacts: give one per arch`);
    }
    arches.add(arch);

    const ref = check.str(artifact.ref, `${at}.ref`);
    if (!ref || !ref.trim()) {
      throw new ConfigError(
        `${check.where(`${at}.ref`)} ("${name}") is required: the reference the providers pull`,
      );
    }
    return { kind: "oci", ref, arch: arch as ImageArtifact["arch"] };
  });
}

function imageCommand(value: unknown, key: string, check: Checker): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const strings = Array.isArray(value) && value.every((part) => typeof part === "string");
  if (!strings) {
    throw new ConfigError(`${check.where(key)} must be a list of strings`);
  }
  return value as string[];
}

function defaultImageOf(
  given: string | undefined,
  images: PrebuiltImage[] | undefined,
  check: Checker,
): string {
  if (!images) {
    return given ?? DEFAULT_IMAGE;
  }
  if (given === undefined) {
    return images[0]!.name;
  }
  if (!images.some((image) => image.name === given)) {
    const names = images.map((image) => `"${image.name}"`).join(", ");
    throw new ConfigError(
      `${check.where("defaultImage")} ("${given}") isn't one of the images: name one of ${names}`,
    );
  }
  return given;
}

function modulePath(path: string, key: string, check: Checker): string {
  if (!isAbsolute(path)) {
    throw new ConfigError(`${check.where(key)} must be the absolute path of an extension module`);
  }
  return path;
}

/** A configured base URL, or http://<listener> with 127.0.0.1 for a wildcard host. */
function url(configured: string | undefined, listener: Listener, key: string, check: Checker): string {
  let value = configured;
  if (value === undefined) {
    const wildcard = listener.host === "0.0.0.0" || listener.host === "::";
    const host = wildcard ? "127.0.0.1" : listener.host;
    const hostInUrl = host.includes(":") ? `[${host}]` : host;
    value = `http://${hostInUrl}:${listener.port}`;
  }

  value = value.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(value)) {
    throw new ConfigError(`${check.where(key)} must be an http(s) URL`);
  }
  return value;
}
