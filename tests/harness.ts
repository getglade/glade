import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { configureSync, type LogRecord } from "@logtape/logtape";
import { createApi, type Api } from "../apps/server/src/api/index.ts";
import type { ExtensionHost, ImageArtifact, Principal } from "@glade/core";
import { createExtensionHost } from "../apps/server/src/extensions/host.ts";
import { Control } from "../apps/server/src/control/index.ts";
import { Gateway } from "../apps/gateway/src/gateway.ts";
import { Images, type ImageBuilder } from "../apps/server/src/images/index.ts";
import {
  Providers,
  run,
  type ProviderEntry,
  type Handle,
  type ProviderVerbs,
  type RunResult,
} from "@glade/providers";
import { startSsh } from "../apps/gateway/src/ssh.ts";
import { Store, schema } from "../apps/server/src/store/index.ts";
import { AGENT_SUBPROTOCOL } from "@glade/protocol/agent";
import pg from "pg";
import WebSocket from "ws";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * The Postgres server tests make their databases on: each run creates its own and drops it
 * afterwards. Unset, it is the maintenance database of the local Postgres (`pnpm db:up`), never the
 * `glade` database a dev server keeps its records in.
 */
const ADMIN_DB_URL = process.env.GLADE_TEST_DATABASE_URL ?? "postgres://glade:glade@127.0.0.1:5432/postgres";
export const IMAGE_ID = "img_test";

/** A key's owner as the core's services take it, for calling them directly. */
export function asOwner(key: TestKey): Principal {
  return { kind: "owner", owner: key.fingerprint };
}

const PLACEHOLDER_IMAGE = {
  source: "docker.io/library/alpine:3",
  artifacts: [{ kind: "oci" as const, ref: "registry.invalid/test@sha256:00", arch: "arm64" as const }],
};

async function admin(sql: string): Promise<any[]> {
  const c = new pg.Client({ connectionString: ADMIN_DB_URL });
  await c.connect().catch((e: Error) => {
    throw new Error(`can't reach Postgres at ${ADMIN_DB_URL} (${e.message}); start it with: pnpm db:up`);
  });
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
}

function dbUrlFor(name: string): string {
  const u = new URL(ADMIN_DB_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function cleanUpDeadRuns() {
  const rows = await admin("select datname from pg_database where datname like 'glade_test_%'");
  for (const { datname } of rows) {
    const pid = Number(/^glade_test_(\d+)_/.exec(datname)?.[1]);
    if (!pid || alive(pid)) {
      continue;
    }
    await admin(`drop database if exists ${datname} with (force)`).catch((e) => {
      console.error(`cleanup ${datname}: ${e.message}`);
    });
  }
}

export interface LogLine {
  level: string;
  logger: string;
  message: string;
  [property: string]: unknown;
}

export type LogMatch = Record<string, string | RegExp>;

function matches(line: LogLine, match: LogMatch): boolean {
  return Object.entries(match).every(([k, want]) => {
    const got = line[k];
    if (got === undefined) {
      return false;
    }
    return typeof want === "string" ? String(got) === want : want.test(String(got));
  });
}

export interface TestKey {
  name: string;
  bin: string;
  fingerprint: string;
}

export interface RexOptions {
  key: TestKey;
  /** Pass --autostart=false. Default: autostart on, as a user's Rex has it. */
  noAutostart?: boolean;
  timeoutMs?: number;
  /** A HOME for this call instead of the shared one, e.g. from freshHome(): a client with no cache. */
  home?: string;
}

interface ExtensionDeps {
  store: Store;
  /** The server's public URL, as extensions get it. */
  publicUrl: string;
  /** The server's database, for an extension that keeps tables of its own there. */
  databaseUrl: string;
}

/** An extension as the config file names it: a module path, with its config. */
export type ConfigExtension = string | { module: string; config?: unknown };

export interface HarnessOptions {
  /**
   * Run the server and the gateway as two processes from a config file, as an install does, in
   * place of in this one. The server loads these extensions by path.
   */
  processes?: { extensions: ConfigExtension[] };
  idle?: { stopMs?: number; inputMs?: number; busyMs?: number };
  /** How often leaves' agents report activity, as the gateway's config sets it. */
  agent?: { activityIntervalS?: number };
  /** The server's extensions. Default: none, as a config that names none. */
  extensions?: (deps: ExtensionDeps) => Promise<ExtensionHost>;
  providers?: ProviderEntry[];
  /** GLADE_URL for dial-home agents; {port} is the gateway's agent port. */
  agentUrl?: string;
  image?: (extensions: ExtensionHost) => Promise<{ source: string; artifacts: ImageArtifact[] }>;
  /** Builds the images leaves name by reference; without it, naming one fails. */
  builder?: (extensions: ExtensionHost) => ImageBuilder;
  noAutostart?: boolean;
}

for (const k of Object.keys(process.env)) {
  if (k.startsWith("REX_")) {
    delete process.env[k];
  }
}

function renderLogPart(part: unknown): string {
  if (typeof part === "string") {
    return part;
  }
  if (typeof part === "object") {
    return JSON.stringify(part);
  }
  return String(part);
}

const LOG: LogLine[] = [];
configureSync({
  reset: true,
  sinks: {
    collect: (r: LogRecord) => {
      const message = r.message.map(renderLogPart).join("");
      const properties = r.properties as Record<string, unknown>;
      LOG.push({ level: r.level, logger: r.category.join("."), message, ...properties });
      if (process.env.TEST_LOG) {
        console.error(`${r.level} ${r.category.join(".")} ${message}`);
      }
    },
  },
  loggers: [
    { category: "glade", lowestLevel: "debug", sinks: ["collect"] },
    { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["collect"] },
  ],
});

/**
 * Everything the server's sockets carry, both ways. What the gateway sends over the internal API
 * arrives masked (RFC 6455, 5.3), so its frames are unmasked to be searched.
 */
class ServerTap {
  private chunks: Buffer[] = [];

  watch(socket: Socket) {
    let pending: Buffer = Buffer.alloc(0);
    let upgraded = false;
    socket.on("data", (data: Buffer) => {
      this.chunks.push(data);
      if (!upgraded) {
        const text = data.toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end === -1 || !/^upgrade: websocket/im.test(text)) {
          return;
        }
        upgraded = true;
        data = data.subarray(end + 4);
      }
      pending = this.unmask(Buffer.concat([pending, data]));
    });

    const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
    socket.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (typeof chunk === "string" || chunk instanceof Uint8Array) {
        this.chunks.push(Buffer.from(chunk));
      }
      return write(chunk, ...rest);
    }) as typeof socket.write;
  }

  /** All of it, as text. */
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  /** Unmasks each whole frame in `buf` into the record; returns what is left of an incomplete one. */
  private unmask(buf: Buffer): Buffer {
    for (;;) {
      if (buf.length < 2) {
        return buf;
      }
      const masked = (buf[1]! & 0x80) !== 0;
      let length = buf[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) {
          return buf;
        }
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) {
          return buf;
        }
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const keyLength = masked ? 4 : 0;
      const end = offset + keyLength + length;
      if (buf.length < end) {
        return buf;
      }

      const key = buf.subarray(offset, offset + keyLength);
      const payload = Buffer.from(buf.subarray(offset + keyLength, end));
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ key[i % 4]!;
        }
      }
      this.chunks.push(payload);
      buf = buf.subarray(end);
    }
  }
}

export class Harness {
  readonly dir: string;
  readonly home: string;
  readonly data: string;
  /** The server's copy of the providers: their lifecycle verbs. */
  providers!: Providers;
  extensions!: ExtensionHost;
  readonly opts: HarnessOptions;
  /** The gateway's SSH port. */
  port = 0;
  agentPort = 0;
  apiPort = 0;
  internalPort = 0;
  readonly internalToken = randomBytes(32).toString("hex");
  dbName = "";
  dbUrl = "";
  store!: Store;
  control!: Control<Api>;
  gateway!: Gateway;
  images!: Images;
  /** What the server's sockets carried since the harness started. */
  readonly serverTap = new ServerTap();
  private children: ChildProcess[] = [];
  private imageSource = PLACEHOLDER_IMAGE.source;
  readonly log = LOG;
  private ssh: Awaited<ReturnType<typeof startSsh>> | undefined;
  private keys = new Map<string, TestKey>();
  private extraHomes: string[] = [];
  private hostKey: Buffer;

  private constructor(opts: HarnessOptions) {
    this.opts = opts;
    this.dir = mkdtempSync("/tmp/rsv-");
    this.home = join(this.dir, "home");
    this.data = join(this.dir, "data");
    for (const d of [this.home, this.data]) {
      mkdirSync(d, { recursive: true });
    }

    const hostKeyFile = join(this.data, "host");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "glade-test", "-f", hostKeyFile]);
    this.hostKey = readFileSync(hostKeyFile);
  }

  static async start(opts: HarnessOptions = {}): Promise<Harness> {
    const h = new Harness(opts);
    try {
      await cleanUpDeadRuns();
      h.dbName = `glade_test_${process.pid}_${Date.now()}`;
      await admin(`create database ${h.dbName}`);
      h.dbUrl = dbUrlFor(h.dbName);
      h.store = await Store.open(h.dbUrl);

      h.port = await freePort();
      h.agentPort = await freePort();
      h.apiPort = await freePort();
      h.internalPort = await freePort();

      if (opts.extensions) {
        h.extensions = await opts.extensions({ store: h.store, publicUrl: h.apiUrl, databaseUrl: h.dbUrl });
      } else {
        h.extensions = await createExtensionHost({
          db: h.store.db,
          extensions: [],
          publicUrl: h.apiUrl,
        });
      }

      const image = opts.image ? await opts.image(h.extensions) : PLACEHOLDER_IMAGE;
      h.imageSource = image.source;
      await h.store.db.insert(schema.images).values({
        id: IMAGE_ID,
        owner: null,
        name: "test",
        status: "ready",
        ...image,
      });

      await h.startServices();
    } catch (e) {
      await h.stop();
      throw e;
    }
    return h;
  }

  /** Starts the server, then the gateway, joined only by the internal API, as two processes are. */
  async startServices() {
    const versionJson = execFileSync("rex", ["version", "--json"], { encoding: "utf8", env: cleanEnv() });
    const version = JSON.parse(versionJson);
    const extensions = this.extensions;
    const builder = this.opts.builder?.(extensions) ?? ({} as ImageBuilder);
    const images = new Images({ db: this.store.db, host: extensions, builder });
    this.images = images;
    const providers = await this.loadProviders("lifecycle");
    this.providers = providers;

    const providerSummaries = () => {
      return providers.list().map((p) => ({
        name: p.name,
        version: p.info.version,
        capabilities: p.info.capabilities,
      }));
    };

    if (this.opts.processes) {
      return this.startProcesses(this.opts.processes.extensions);
    }

    const agentUrl = this.opts.agentUrl ?? "http://127.0.0.1:{port}";
    this.control = new Control({
      store: this.store,
      providers,
      extensions,
      images,
      defaultImage: IMAGE_ID,
      agentUrl: agentUrl.replaceAll("{port}", String(this.agentPort)),
      listen: {
        api: { host: "127.0.0.1", port: this.apiPort },
        internal: { host: "127.0.0.1", port: this.internalPort },
      },
      internalToken: this.internalToken,
      api: ({ leaves, admin }) => {
        return createApi({
          db: this.store.db,
          leaves,
          admin,
          images,
          providers: providerSummaries,
          extensions,
          publicUrl: this.apiUrl,
        });
      },
    });
    for (const server of this.control.listeners) {
      server.on("connection", (socket: Socket) => this.serverTap.watch(socket));
    }
    await this.control.start();

    this.gateway = new Gateway({
      providers: await this.loadProviders("channel"),
      server: {
        version,
        apiRevision: Number(version.api_revision),
        instanceId: randomUUID(),
        hostId: "test-host",
        startedAt: new Date().toISOString(),
        virtualSocketPath: "/run/glade/control.sock",
      },
      internal: { url: this.internalUrl, token: this.internalToken },
      idle: {
        stopMs: this.opts.idle?.stopMs ?? 0,
        inputMs: this.opts.idle?.inputMs ?? 0,
        busyMs: this.opts.idle?.busyMs ?? 0,
      },
      agentListen: { host: "127.0.0.1", port: this.agentPort },
      agent: this.opts.agent,
    });
    await this.gateway.start();

    this.ssh = await startSsh(this.gateway, {
      host: "127.0.0.1",
      port: this.port,
      hostKey: this.hostKey,
      address: this.address,
    });
  }

  /** Starts apps/server, then apps/gateway, each from the config file this writes. */
  private async startProcesses(extensions: ConfigExtension[]) {
    const local = (port: number) => ({ host: "127.0.0.1", port });
    const agentUrl = this.opts.agentUrl ?? "http://127.0.0.1:{port}";
    const providers = this.opts.providers ?? [];
    const server = {
      listen: { api: local(this.apiPort), internal: local(this.internalPort) },
      agentUrl: agentUrl.replaceAll("{port}", String(this.agentPort)),
      dataDir: this.data,
      databaseUrl: this.dbUrl,
      providers,
      extensions,
      defaultImage: this.imageSource,
      registry: "local",
      internalToken: this.internalToken,
    };
    const gateway = {
      listen: { ssh: local(this.port), agent: local(this.agentPort) },
      internalUrl: this.internalUrl,
      internalToken: this.internalToken,
      dataDir: this.data,
      providers,
      idle: {
        stopSeconds: (this.opts.idle?.stopMs ?? 0) / 1000,
        inputSeconds: (this.opts.idle?.inputMs ?? 0) / 1000,
        busySeconds: (this.opts.idle?.busyMs ?? 0) / 1000,
      },
      agent: {
        activityIntervalSeconds: this.opts.agent?.activityIntervalS,
      },
    };
    const file = join(this.dir, "glade.config.mjs");
    const lines = [
      "export default {",
      `  server: async () => (${JSON.stringify(server)}),`,
      `  gateway: async () => (${JSON.stringify(gateway)}),`,
      "};",
      "",
    ];
    writeFileSync(file, lines.join("\n"));
    const env = { ...cleanEnv(), GLADE_CONFIG: file, LOG_FORMAT: "json", LOG_LEVEL: "debug" };

    await this.startApp("server", env, /^Ready/);
    await this.startApp("gateway", env, /^Connected to the server/);
  }

  private async startApp(name: "server" | "gateway", env: NodeJS.ProcessEnv, ready: RegExp) {
    const from = this.log.length;
    const main = join(ROOT, "apps", name, "src/main.ts");
    const child = spawn(process.execPath, [main], { env, stdio: ["ignore", "pipe", "pipe"] });
    this.children.push(child);
    let exited: number | null = null;
    child.once("exit", (code) => {
      exited = code ?? 1;
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => this.log.push(logLine(name, line)));
    }

    await until(
      async () => {
        if (exited !== null) {
          throw new Error(`the ${name} exited ${exited}:\n${this.output(name, from)}`);
        }
        return this.logged({ process: name, message: ready }, from);
      },
      300_000,
      () => `the ${name} never logged ${ready}:\n${this.output(name, from)}`,
    );
  }

  private output(name: string, from: number): string {
    const lines = this.log.slice(from).filter((l) => l.process === name);
    return lines.map((l) => `${l.level} ${l.logger} ${l.message}`).join("\n");
  }

  private async stopProcesses() {
    const children = this.children;
    this.children = [];
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) {
        continue;
      }
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(timer);
    }
  }

  private async loadProviders(verbs: ProviderVerbs): Promise<Providers> {
    return Providers.load(this.opts.providers ?? [], {
      verbs,
    });
  }

  /** Stops the gateway and the server; leaves keep running. */
  async stopServices() {
    await this.stopProcesses();
    const ssh = this.ssh;
    this.ssh = undefined;
    if (ssh) {
      await new Promise((r) => ssh.close(r));
    }
    await this.gateway?.close();
    await this.control?.close();
  }

  get address() {
    return `ssh://localhost:${this.port}`;
  }

  get api(): Api {
    return this.control.api;
  }

  get apiUrl() {
    return `http://127.0.0.1:${this.apiPort}`;
  }

  get internalUrl() {
    return `http://127.0.0.1:${this.internalPort}`;
  }

  /** Over HTTP, where every caller is the operator. */
  async http(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const r = await fetch(new URL(path, this.apiUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : undefined };
  }

  dialAgent(token: string): Promise<number> {
    const url = `ws://127.0.0.1:${this.agentPort}/agent/v1`;
    const headers = { authorization: `Bearer ${token}` };
    return new Promise<number>((resolve) => {
      const ws = new WebSocket(url, [AGENT_SUBPROTOCOL], { headers });
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
      ws.once("error", () => {});
    });
  }

  /** A new SSH key, as if from a new computer. */
  async key(name: string): Promise<TestKey> {
    const existing = this.keys.get(name);
    if (existing) {
      return existing;
    }

    const dir = join(this.dir, "keys", name);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const id = join(dir, "id");
    const r = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `test-${name}`, "-f", id]);
    if (r.code !== 0) {
      throw new Error(`ssh-keygen: ${r.stderr}`);
    }

    const ssh = join(bin, "ssh");
    const knownHosts = join(dir, "known_hosts");
    const script = [
      "#!/bin/sh",
      `exec /usr/bin/ssh -F /dev/null -o UserKnownHostsFile=${knownHosts} -o StrictHostKeyChecking=accept-new \\`,
      `  -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -i ${id} "$@"`,
      "",
    ];
    writeFileSync(ssh, script.join("\n"));
    chmodSync(ssh, 0o755);

    const listing = await run("ssh-keygen", ["-l", "-E", "sha256", "-f", `${id}.pub`]);
    const fp = listing.stdout.split(" ")[1]!;
    const key = { name, bin, fingerprint: fp };
    this.keys.set(name, key);
    return key;
  }

  freshHome(): string {
    const home = mkdtempSync(join(this.dir, "home-"));
    this.extraHomes.push(home);
    return home;
  }

  /** Run `rex -S <this server> ...args` as the given key. */
  rex(args: string[], opts: RexOptions): Promise<RunResult> {
    const env = { ...cleanEnv(), HOME: opts.home ?? this.home, PATH: `${opts.key.bin}:${process.env.PATH}` };
    const noAutostart = opts.noAutostart ?? this.opts.noAutostart;
    const full = ["-S", this.address, ...(noAutostart ? ["--autostart=false"] : []), ...args];
    return new Promise((resolve, reject) => {
      const p = spawn("rex", full, {
        env,
        cwd: this.dir,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: opts.timeoutMs ?? 30_000,
      });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => {
        stdout += d;
      });
      p.stderr.on("data", (d) => {
        stderr += d;
      });
      p.on("error", reject);
      p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }

  /** Like rex(), but throws with stderr on failure and returns stdout. */
  async rexOk(args: string[], opts: RexOptions): Promise<string> {
    const r = await this.rex(args, opts);
    if (r.code !== 0) {
      throw new Error(`rex ${args.join(" ")} exited ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return r.stdout;
  }

  /** Session labels this key can see. */
  async labels(key: TestKey): Promise<string[]> {
    const out = JSON.parse(await this.rexOk(["session", "list", "--json"], { key }));
    return out.sessions.map((s: { label: string }) => s.label).sort();
  }

  /** Poll a session's screen until it contains `text` (line wrapping ignored). */
  async waitForScreen(
    key: TestKey,
    session: string,
    text: string | RegExp,
    timeoutMs = 20_000,
  ): Promise<string> {
    let screen = "";
    await until(
      async () => {
        const r = await this.rex(["capture", "-s", session], { key });
        screen = r.stdout.replace(/\n/g, "");
        return typeof text === "string" ? screen.includes(text) : text.test(screen);
      },
      timeoutMs,
      () => `screen of "${session}" never showed ${text}. Last screen:\n${screen}`,
    );
    return screen;
  }

  async type(key: TestKey, session: string, text: string) {
    await this.rexOk(["send", "-s", session, text], { key });
  }

  async waitForLog(match: LogMatch, timeoutMs = 20_000, from = 0): Promise<LogLine> {
    let hit: LogLine | undefined;
    await until(
      async () => {
        hit = this.log.slice(from).find((l) => matches(l, match));
        return !!hit;
      },
      timeoutMs,
      () => this.neverLogged(match, from),
    );
    return hit!;
  }

  private neverLogged(match: LogMatch, from: number): string {
    const wanted = Object.fromEntries(Object.entries(match).map(([k, v]) => [k, String(v)]));
    const log = this.log
      .slice(from)
      .map((l) => `${l.level} ${l.logger} ${l.message}`)
      .join("\n");
    return `never logged ${JSON.stringify(wanted)}. Log:\n${log}`;
  }

  logged(match: LogMatch, from = 0): boolean {
    return this.log.slice(from).some((l) => matches(l, match));
  }

  async events(): Promise<{ type: string; leafId: string | null; data: Record<string, unknown> }[]> {
    const rows = await this.store.db.select().from(schema.events);
    rows.sort((a, b) => a.seq - b.seq);
    return rows.map((r) => ({ type: r.type, leafId: r.leafId, data: r.data as Record<string, unknown> }));
  }

  private async destroyLeaves() {
    const errors: string[] = [];
    for (const leaf of await this.store.db.select().from(schema.leaves)) {
      const lp = this.providers?.get(leaf.provider);
      const handle = leaf.handle as Handle | null;
      if (!lp || !handle) {
        continue;
      }
      await lp.impl.destroy({ handle, config: lp.config }).catch((e) => {
        errors.push(`${leaf.id}: ${e.message}`);
      });
    }
    if (errors.length) {
      throw new Error(errors.join("; "));
    }
  }

  async stop() {
    await this.stopServices().catch((e) => console.error(`stopping the server and gateway: ${e.message}`));
    if (this.store) {
      await this.destroyLeaves().catch((e) => console.error(`destroying leaves: ${e.message}`));
    }
    await this.store?.close().catch(() => {});
    if (this.dbName) {
      await admin(`drop database if exists ${this.dbName} with (force)`).catch((e) => {
        console.error(`dropping ${this.dbName}: ${e.message}`);
      });
    }

    const leftover = processesUsing(this.dir);
    rmSync(this.dir, { recursive: true, force: true });
    if (leftover.length) {
      for (const p of leftover) {
        process.kill(p.pid, "SIGKILL");
      }
      const list = leftover.map((p) => `${p.pid} ${p.command}`).join("\n");
      throw new Error(`processes outlived the harness (killed now):\n${list}`);
    }
  }
}

/** A line one of the apps logged (LOG_FORMAT=json), as the harness keeps its own. */
function logLine(process: string, line: string): LogLine {
  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    return {
      ...record,
      process,
      level: String(record.level ?? "info").toLowerCase(),
      logger: String(record.logger ?? process),
      message: String(record.message ?? ""),
    };
  } catch {
    return { process, level: "info", logger: process, message: line };
  }
}

function processesUsing(dir: string): { pid: number; command: string }[] {
  const out = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && m[2]!.includes(dir) && Number(m[1]) !== process.pid)
    .map((m) => ({ pid: Number(m[1]), command: m[2]! }));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("REX_")) {
      delete env[k];
    }
  }
  return env;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => Promise<boolean>, timeoutMs: number, message: () => string) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) {
      return;
    }
    if (Date.now() > end) {
      throw new Error(message());
    }
    await sleep(250);
  }
}
