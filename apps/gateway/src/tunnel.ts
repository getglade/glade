import type http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { WebSocketServer, createWebSocketStream } from "ws";
import {
  AGENT_PATH,
  AGENT_PROTOCOL,
  AGENT_SUBPROTOCOL,
  type AgentMessage,
  type GatewayMessage,
  type HookPhase,
  type Preamble,
  hostnameLabel,
  readWire,
} from "@glade/protocol/agent";
import { getLogger } from "@glade/log";
import type { LeafView } from "@glade/protocol/internal";
import type { LoadedProvider } from "@glade/providers";
import type { ServerLink } from "./server-link.ts";
import { channelDuplex, readJsonLines, readLine } from "./streams.ts";
import { requestPath } from "./request-path.ts";

const log = getLogger("tunnel");

export interface AgentSettings {
  activityIntervalS: number;
  hookTimeoutsS: Record<HookPhase, number>;
  pingIntervalMs: number;
  silentMs: number;
  readyWarnMs: number;
  streamOpenTimeoutMs: number;
  attemptsPerTokenPerMinute: number;
  failuresPerAddressPerMinute: number;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  activityIntervalS: 15,
  hookTimeoutsS: { boot: 300, ready: 60, stop: 60 },
  pingIntervalMs: 30_000,
  silentMs: 90_000,
  readyWarnMs: 60_000,
  streamOpenTimeoutMs: 10_000,
  attemptsPerTokenPerMinute: 600,
  failuresPerAddressPerMinute: 20,
};

export interface TunnelEvents {
  activity(leafId: string, msg: Extract<AgentMessage, { t: "activity" }>): void;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function welcome(settings: AgentSettings, hostname: string): GatewayMessage {
  return {
    t: "welcome",
    activityIntervalS: settings.activityIntervalS,
    hookTimeoutsS: settings.hookTimeoutsS,
    hostname,
  };
}

class AgentLink {
  readonly leafId: string;
  readonly hostname: string;
  readonly channel: "dial-home" | "stdio";
  readonly conn: Duplex;
  hello: Extract<AgentMessage, { t: "hello" }> | undefined;
  lastSeen = Date.now();
  private pingTimer: NodeJS.Timeout;
  private readyTimer: NodeJS.Timeout | undefined;
  private nextPing = 0;

  constructor(
    leafId: string,
    leafName: string,
    channel: "dial-home" | "stdio",
    conn: Duplex,
    settings: AgentSettings,
    onSilent: () => void,
  ) {
    this.leafId = leafId;
    this.hostname = hostnameLabel(leafName);
    this.channel = channel;
    this.conn = conn;
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastSeen > settings.silentMs) {
        onSilent();
        return;
      }
      this.send({ t: "ping", id: String(this.nextPing++) });
    }, settings.pingIntervalMs);
    this.pingTimer.unref();
    conn.once("close", () => {
      clearInterval(this.pingTimer);
      this.cancelReadyWarning();
    });
  }

  awaitReady(ms: number, warn: () => void) {
    this.cancelReadyWarning();
    this.readyTimer = setTimeout(warn, ms);
    this.readyTimer.unref();
  }

  cancelReadyWarning() {
    clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
  }

  send(msg: GatewayMessage) {
    if (!this.conn.destroyed) {
      this.conn.write(JSON.stringify(msg) + "\n");
    }
  }

  close() {
    clearInterval(this.pingTimer);
    this.cancelReadyWarning();
    this.conn.destroy();
  }
}

class RateLimit {
  private hits = new Map<string, number[]>();
  private perMinute: number;

  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }

  hit(key: string): boolean {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    list.push(now);
    this.hits.set(key, list);

    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) {
        if (now - v[v.length - 1]! > 60_000) {
          this.hits.delete(k);
        }
      }
    }
    return list.length <= this.perMinute;
  }

  over(key: string): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    return recent.length >= this.perMinute;
  }
}

interface PendingStream {
  leafId: string;
  resolve: (d: Duplex) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * The leaves' agents: their control connections and their streams. What an agent reports, and
 * the API calls it makes for the leaf, go to the server, which names the caller from its own record
 * of the leaf: the gateway vouches only for which leaf's agent sent them.
 */
export class Tunnels {
  private link: ServerLink;
  private settings: AgentSettings;
  private events: TunnelEvents;
  private links = new Map<string, AgentLink>();
  private streams = new Map<string, Set<Duplex>>();
  private pendingStreams = new Map<string, PendingStream>();
  private pendingStops = new Map<string, (ok: boolean) => void>();
  private linkWaiters = new Map<string, (() => void)[]>();
  private wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => (offered.has(AGENT_SUBPROTOCOL) ? AGENT_SUBPROTOCOL : false),
  });
  private perToken: RateLimit;
  private failuresPerAddress: RateLimit;

  constructor(opts: { link: ServerLink; settings: AgentSettings; events: TunnelEvents }) {
    this.link = opts.link;
    this.settings = opts.settings;
    this.events = opts.events;
    this.perToken = new RateLimit(opts.settings.attemptsPerTokenPerMinute);
    this.failuresPerAddress = new RateLimit(opts.settings.failuresPerAddressPerMinute);
  }

  has(leafId: string): boolean {
    return this.links.has(leafId);
  }

  waitForLink(leafId: string, timeoutMs: number): Promise<boolean> {
    if (this.links.has(leafId)) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        const rest = (this.linkWaiters.get(leafId) ?? []).filter((f) => f !== wake);
        if (rest.length) {
          this.linkWaiters.set(leafId, rest);
        } else {
          this.linkWaiters.delete(leafId);
        }
        resolve(ok);
      };
      const wake = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.linkWaiters.set(leafId, [...(this.linkWaiters.get(leafId) ?? []), wake]);
    });
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (requestPath(req) !== AGENT_PATH) {
      return false;
    }

    this.dialHome(req, socket, head).catch((error) => {
      log.error("Agent connection failed: {error}", { error });
      refuse(socket, 500, "Internal Server Error");
    });
    return true;
  }

  private async dialHome(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const addr = req.socket.remoteAddress ?? "?";
    if (this.failuresPerAddress.over(addr)) {
      return refuse(socket, 429, "Too Many Requests");
    }

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) {
      this.failuresPerAddress.hit(addr);
      return refuse(socket, 401, "Unauthorized");
    }
    const hash = sha256(token);
    if (!this.perToken.hit(hash)) {
      return refuse(socket, 429, "Too Many Requests");
    }

    const leaf = await this.link.call("agent.authenticate", { tokenHash: hash });
    if (!leaf) {
      this.failuresPerAddress.hit(addr);
      log.debug("Refused an agent connection from {addr}: unknown or revoked token", { addr });
      return refuse(socket, 401, "Unauthorized");
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = createWebSocketStream(ws);
      conn.on("error", () => {});
      readLine(conn, 10_000)
        .then((line) => this.onPreamble(leaf.leafId, leaf.name, conn, readPreamble(line)))
        .catch((error) => {
          log.warn("Dropped an agent connection for {leafId}: {error}", {
            leafId: leaf.leafId,
            error: String(error?.message ?? error),
          });
          conn.destroy();
        });
    });
  }

  private onPreamble(leafId: string, leafName: string, conn: Duplex, p: Preamble) {
    if (p.leaf !== leafId) {
      throw new Error(`preamble names leaf ${p.leaf}, token is for ${leafId}`);
    }

    if (p.t === "control") {
      if (String(p.protocol).split(".")[0] !== AGENT_PROTOCOL) {
        throw new Error(`agent protocol ${p.protocol} isn't ${AGENT_PROTOCOL}`);
      }
      this.attachControl(leafId, leafName, "dial-home", conn);
    } else {
      const pending = this.pendingStreams.get(p.stream);
      if (!pending || pending.leafId !== leafId) {
        throw new Error(`no stream ${p.stream} was asked for`);
      }
      this.pendingStreams.delete(p.stream);
      clearTimeout(pending.timer);
      pending.resolve(this.track(leafId, conn));
    }
  }

  async attachStdio(leaf: LeafView, lp: LoadedProvider): Promise<void> {
    const channel = await lp.impl.channel!({ handle: leaf.handle!, config: lp.config });
    const conn = channelDuplex(channel);
    conn.on("error", () => {});
    const preamble: Preamble = { t: "control", protocol: AGENT_PROTOCOL };
    conn.write(JSON.stringify(preamble) + "\n");
    this.attachControl(leaf.id, leaf.name, "stdio", conn);
  }

  private attachControl(leafId: string, leafName: string, channel: "dial-home" | "stdio", conn: Duplex) {
    const old = this.links.get(leafId);
    const link = new AgentLink(leafId, leafName, channel, conn, this.settings, () => {
      log.warn("Agent of {leafId} silent for {seconds}s, dropping its control connection", {
        leafId,
        seconds: this.settings.silentMs / 1000,
      });
      link.close();
    });
    this.links.set(leafId, link);

    conn.once("end", () => conn.destroy());
    old?.close();
    conn.once("close", () => {
      if (this.links.get(leafId) === link) {
        this.links.delete(leafId);
        log.debug("Control connection of {leafId} closed", { leafId });
      }
    });

    readJsonLines(conn, (line) => {
      link.lastSeen = Date.now();

      const read = readWire("AgentMessage", line);
      if (read.kind === "unknown") {
        log.debug("Ignored an agent message of unknown type {t} from {leafId}", {
          t: read.t,
          leafId,
        });
        return;
      }
      if (read.kind === "invalid") {
        log.warn("Refused a malformed agent message {t} from {leafId}: {problem}", {
          t: String(line.t),
          leafId,
          problem: read.problem,
        });
        return;
      }

      const msg = read.message;
      this.onMessage(link, msg).catch((error) => {
        log.error("Agent message {t} from {leafId} failed: {error}", { t: msg.t, leafId, error });
      });
    });
    log.debug("Control connection of {leafId} open ({channel})", { leafId, channel });
  }

  private async onMessage(link: AgentLink, msg: AgentMessage) {
    const leafId = link.leafId;
    switch (msg.t) {
      case "hello": {
        if (String(msg.protocol).split(".")[0] !== AGENT_PROTOCOL || msg.leaf !== leafId) {
          log.warn("Agent hello for {leafId} refused (protocol {protocol}, leaf {leaf})", {
            leafId,
            protocol: msg.protocol,
            leaf: msg.leaf,
          });
          return link.close();
        }

        link.hello = msg;
        link.send(welcome(this.settings, link.hostname));
        log.info("Agent of {leafId} connected: agent {agent}, Rex {rex}, {state}", {
          leafId,
          agent: msg.agent,
          rex: msg.rex,
          state: msg.state,
          channel: link.channel,
        });

        for (const wake of this.linkWaiters.get(leafId) ?? []) {
          wake();
        }
        if (msg.state === "ready") {
          this.link.note("agent.ready", { leafId });
          return;
        }
        link.awaitReady(this.settings.readyWarnMs, () => {
          log.warn(
            "Agent of {leafId} isn't ready {seconds}s after welcome (agent {agent}, Rex {rex}). An agent that can't read this gateway's welcome never is: rebuild the image with a current glade-agent",
            { leafId, seconds: this.settings.readyWarnMs / 1000, agent: msg.agent, rex: msg.rex },
          );
        });
        return;
      }
      case "ready":
        link.cancelReadyWarning();
        return this.link.note("agent.ready", { leafId });
      case "boot.failed":
        link.cancelReadyWarning();
        return this.link.note("agent.bootFailed", {
          leafId,
          hook: msg.hook,
          exitCode: msg.exitCode,
          output: msg.output,
        });
      case "activity":
        return this.events.activity(leafId, msg);
      case "open.error": {
        const p = this.pendingStreams.get(msg.stream);
        if (!p || p.leafId !== leafId) {
          return;
        }
        this.pendingStreams.delete(msg.stream);
        clearTimeout(p.timer);
        return p.reject(new Error(`the agent couldn't open a stream: ${msg.message}`));
      }
      case "hook.result":
        return this.link.note("agent.hookResult", {
          leafId,
          phase: msg.phase,
          hook: msg.hook,
          ok: msg.ok,
          exitCode: msg.exitCode,
          output: msg.output,
        });
      case "prepareStop.done": {
        const done = this.pendingStops.get(msg.id);
        this.pendingStops.delete(msg.id);
        return done?.(msg.ok);
      }
      case "api": {
        const reply = (status: number, body: unknown) => {
          link.send({ t: "api.result", id: msg.id, status, body });
        };
        if (!msg.path.startsWith("/v1/")) {
          return reply(400, { error: "path must start with /v1/" });
        }

        try {
          const call = { method: msg.method, path: msg.path, body: msg.body };
          const r = await this.link.call("agent.api", { leafId, call });
          return reply(r.status, r.body ?? null);
        } catch (error) {
          log.error("API call {method} {path} from {leafId} failed: {error}", {
            method: msg.method,
            path: msg.path,
            leafId,
            error,
          });
          return reply(500, { error: "internal error" });
        }
      }
      case "credentials": {
        const name = String(msg.name);
        const r = await this.link.call("agent.credentials", { leafId, name }).catch((e) => ({
          ok: false as const,
          error: String(e?.message ?? e),
        }));
        if (r.ok) {
          return link.send({ t: "credentials.result", id: msg.id, ok: true, value: r.value });
        }
        return link.send({ t: "credentials.result", id: msg.id, ok: false, error: r.error });
      }
      case "pong":
        return;
    }
  }

  prepareStop(leafId: string, timeoutMs: number): Promise<boolean> {
    const link = this.links.get(leafId);
    if (!link) {
      return Promise.resolve(false);
    }

    const id = randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.pendingStops.delete(id);
        link.conn.off("close", onClose);
        resolve(ok);
      };
      const onClose = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.pendingStops.set(id, finish);
      link.conn.once("close", onClose);
      link.send({ t: "prepareStop", id });
    });
  }

  async openStream(leaf: LeafView, lp: LoadedProvider): Promise<Duplex> {
    const stream = randomBytes(12).toString("base64url");
    if (lp.info.capabilities.channel === "stdio") {
      return this.openStdioStream(leaf, lp, stream);
    }

    const link = this.links.get(leaf.id);
    if (!link) {
      throw new Error(`leaf ${leaf.id} has no tunnel`);
    }
    return new Promise((resolve, reject) => {
      const timeoutMs = this.settings.streamOpenTimeoutMs;
      const timer = setTimeout(() => {
        this.pendingStreams.delete(stream);
        reject(new Error(`the agent of ${leaf.id} didn't open a stream within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pendingStreams.set(stream, { leafId: leaf.id, resolve, reject, timer });
      link.send({ t: "open", stream });
    });
  }

  private async openStdioStream(leaf: LeafView, lp: LoadedProvider, stream: string): Promise<Duplex> {
    const channel = await lp.impl.channel!({ handle: leaf.handle!, config: lp.config });
    const conn = channelDuplex(channel);
    conn.on("error", () => {});
    const preamble: Preamble = { t: "stream", stream };
    conn.write(JSON.stringify(preamble) + "\n");

    try {
      const line = await readLine(conn, this.settings.streamOpenTimeoutMs);
      const read = readWire("StreamReply", JSON.parse(line));
      if (read.kind !== "message") {
        throw new Error(`the agent answered a stream preamble with ${line}`);
      }

      const reply = read.message;
      if (reply.t === "stream.error") {
        throw new Error(`the agent couldn't open a stream: ${reply.message}`);
      }
    } catch (e) {
      conn.destroy();
      throw e;
    }
    return this.track(leaf.id, conn);
  }

  private track(leafId: string, conn: Duplex): Duplex {
    let set = this.streams.get(leafId);
    if (!set) {
      set = new Set();
      this.streams.set(leafId, set);
    }
    set.add(conn);
    conn.once("close", () => set.delete(conn));
    return conn;
  }

  drop(leafId: string) {
    this.links.get(leafId)?.close();
    this.links.delete(leafId);

    for (const s of this.streams.get(leafId) ?? []) {
      s.destroy();
    }
    this.streams.delete(leafId);

    for (const [id, p] of this.pendingStreams) {
      if (p.leafId === leafId) {
        this.pendingStreams.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error(`leaf ${leafId} stopped`));
      }
    }
  }

  close() {
    for (const id of [...this.links.keys(), ...this.streams.keys()]) {
      this.drop(id);
    }
    this.wss.close();
  }
}

function readPreamble(line: string): Preamble {
  const read = readWire("Preamble", JSON.parse(line));
  if (read.kind === "unknown") {
    throw new Error(`unknown preamble ${read.t}`);
  }
  if (read.kind === "invalid") {
    throw new Error(`malformed preamble: ${read.problem}`);
  }
  return read.message;
}

function refuse(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
}
