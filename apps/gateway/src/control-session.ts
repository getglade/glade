import { randomBytes, randomUUID, createHash } from "node:crypto";
import type WebSocket from "ws";
import { replaceStrings, rexError, type ClientInfo, type RexError } from "@glade/protocol";
import { LinkFailure, type LeafState, type LeafView, type SessionView } from "@glade/protocol/internal";
import type { ConnectedClient } from "./clients.ts";
import type { Gateway } from "./gateway.ts";
import { withProgram } from "./sessions.ts";
import { Upstream } from "./upstream.ts";
import { callerOf, principalContext, type Principal } from "./types.ts";
import { getLogger, type Logger } from "@glade/log";

/**
 * Stock Rex clients: the app (kind "app", name "Rex") and the CLI (kind "cli", name "rex"). Only
 * they may create sessions. This comes from the client's own hello, so it turns away
 * other clients but is no security boundary: anyone can send a hello that claims to be Rex.
 */
function isRexClient(c: ClientInfo | null | undefined): boolean {
  return !!c && (c.kind === "app" || c.kind === "cli") && c.name?.toLowerCase() === "rex";
}

const NOT_REX = "Glade needs the Rex app or the rex CLI.";
const NO_LEAF = "Open a session first: this needs a running leaf.";

/** Requests that carry a person's input to a terminal: they count as activity for idle sleep. */
const INPUT_METHODS = new Set([
  "client.key",
  "client.action",
  "com.superlogical.terminal.write",
  "com.superlogical.terminal.upload_begin",
]);
const INPUT_EVENTS = new Set(["key", "paste", "mouse", "wheel"]);
const DATA_WAIT_MS = 60_000;

function isAsleep(state: LeafState | undefined): boolean {
  return state === "stopped" || state === "stopping";
}

function isInput(method: string, p: any): boolean {
  if (INPUT_METHODS.has(method)) {
    return true;
  }
  return method === "block.event" && INPUT_EVENTS.has(p?.event?.type);
}

const baseLog = getLogger("control");

type Result = { payload?: unknown; error?: RexError; seq: number; afterReply?: () => void };

interface SessionSummary {
  session_id: string;
  label?: string;
}
interface CreatedSession {
  session_id?: string;
}
interface SessionList {
  sessions?: SessionSummary[];
}
interface DataTicket {
  ticket: string;
  expires_in_ms: number;
}
interface Bootstrapped {
  attached_sessions?: unknown[];
  data_tickets?: DataTicket[];
}
interface LeafEvent {
  type?: string;
  payload?: {
    session_id?: string;
    session?: { session_id?: unknown; label?: unknown };
    event?: { type?: string; payload?: { label?: unknown } };
  };
}

function fail(code: string, message: string, status: number): Result {
  return { error: rexError(code, message, status), seq: 0 };
}

/** A new session the leaf's Rex refused: its answer goes back to the client as it is. */
class RexRefused extends Error {
  readonly result: Result;
  constructor(result: Result) {
    super(result.error?.message ?? "the leaf didn't create a session");
    this.result = result;
  }
}

const REFUSED = /^(server\.(stop|config_reload|pairing\.|tailscale\.|apple\.)|hosts\.(put|remove))/;

export class ControlSession implements ConnectedClient {
  readonly clientId = `client:${randomUUID()}`;
  readonly fingerprint: string;
  private gw: Gateway;
  private ws: WebSocket;
  private principal: Principal;
  private name: string;
  private hello: { api_revision: number; client?: ClientInfo | null } | undefined;
  private seq = 0;
  private eventScope: string | undefined;
  private upstreams = new Map<string, Promise<Upstream>>();
  private subscribed = new Set<string>();
  private attached = new Set<string>();
  private toClient = new Map<string, string>();
  private toLeaf = new Map<string, Map<string, string>>();
  private closed = false;
  private repliesOwed = new Set<Promise<void>>();
  /** Carries the connection and who is on it. */
  private log: Logger;

  /** `early`: what the client sent before the gateway let it in, in order. */
  constructor(ws: WebSocket, principal: Principal, gw: Gateway, n: number, early: WebSocket.RawData[] = []) {
    this.ws = ws;
    this.principal = principal;
    this.gw = gw;
    this.fingerprint = principal.identity.fingerprint;
    this.name = `c${n}`;
    this.log = baseLog.with({ conn: this.name, ...principalContext(principal) });
    gw.clients.add(this);
    ws.on("message", (data) => this.onMessage(String(data)));
    ws.on("close", () => this.onClose());
    for (const data of early) {
      this.onMessage(String(data));
    }
  }

  // ---- ConnectedClient ------------------------------------------------------------------------

  owner() {
    return this.principal.owner;
  }

  /** The key is another owner now: the connection follows, and the client hears of that owner's sessions. */
  ownerIs(owner: string) {
    if (owner === this.principal.owner) {
      return;
    }
    this.principal = { ...this.principal, owner };
    this.announceSessions().catch((error) => {
      this.log.warn("Couldn't tell the client of its new owner's sessions: {error}", { error });
    });
  }

  /**
   * Any request with the key has the server work out who it is, and say so if it changed. A key
   * the server now refuses is disconnected with the reason.
   */
  recheck() {
    this.allMine().catch((error) => {
      if (error instanceof LinkFailure && (error.status === 401 || error.status === 403)) {
        this.disconnect(error.message);
      }
    });
  }

  private async announceSessions() {
    for (const s of await this.allMine()) {
      this.sessionCreated({ session_id: s.sessionId, label: s.label }, s.leafId);
    }
  }

  sessionCreated(session: { session_id: string; label: string }, leafId: string) {
    if (this.eventScope && !this.subscribed.has(leafId)) {
      this.inject({ type: "session_created", payload: { session } });
    }
  }

  sessionDestroyed(sessionId: string, leafId: string) {
    if (this.eventScope && !this.subscribed.has(leafId) && !this.attached.has(sessionId)) {
      this.inject({ type: "session_destroyed", payload: { session_id: sessionId } });
    }
  }

  disconnect(reason: string) {
    this.ws.close(1008, reason);
  }

  // ---- transport ------------------------------------------------------------------------------

  private onMessage(text: string) {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.ws.close(1003, "messages must be JSON");
    }
    if (!this.hello) {
      return this.onHello(msg);
    }
    if (msg.type !== "request") {
      return;
    }

    this.gw.record({ conn: this.name, dir: "in", msg });
    const reply = this.reply(msg.id, msg.method, msg.payload);
    this.repliesOwed.add(reply);
    reply.finally(() => this.repliesOwed.delete(reply));
  }

  private async reply(id: unknown, method: string, payload: unknown): Promise<void> {
    let r: Result;
    try {
      r = await this.handle(method, payload);
    } catch (e) {
      this.log.warn("Request {method} failed: {error}", { method, error: e });
      r = fail("conflict", (e as Error).message, 409);
    }

    const outcome = r.error ? { error: r.error } : { payload: r.payload };
    await this.send({ type: "response", id, seq: r.seq, ...outcome });
    r.afterReply?.();
  }

  private async afterOwedReplies(): Promise<void> {
    await Promise.allSettled(this.repliesOwed);
  }

  private onClose() {
    this.closed = true;
    this.gw.clients.remove(this);
    for (const p of this.upstreams.values()) {
      p.then(
        (u) => u.rex.close(),
        () => {},
      );
    }
  }

  private send(msg: Record<string, unknown>): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.gw.record({ conn: this.name, dir: "out", msg });
    return new Promise((written) => {
      this.ws.send(JSON.stringify(msg), () => written());
    });
  }

  private inject(payload: unknown) {
    this.send({ type: "event", seq: ++this.seq, payload });
  }

  private onHello(msg: any) {
    if (msg.type !== "hello") {
      return this.ws.close(1002, "expected hello");
    }

    const max = this.gw.server.apiRevision;
    const rev = Math.min(Number(msg.api_revision ?? 0), max);
    if (rev < Number(msg.api_min_revision ?? 0)) {
      return this.ws.close(1008, "the client needs a newer API revision; update the server");
    }
    this.hello = { api_revision: rev, client: msg.client ?? undefined };

    const c = msg.client;
    if (c) {
      const client = `${c.name ?? "?"} ${c.kind ?? "?"}`;
      this.log.info("{client} {version} connected (API rev {apiRevision})", {
        client,
        version: c.version ?? "?",
        platform: c.platform,
        apiRevision: rev,
      });
      if (!isRexClient(c)) {
        this.log.warn("{client} isn't a Rex client: new sessions are refused", { client });
      }
    } else {
      // Clients open a connection with no client info first, to check the API revision.
      this.log.debug("Probe connected (API rev {apiRevision})", { apiRevision: rev });
    }

    const welcome = {
      type: "welcome",
      protocol: "rex.control.v1",
      limits: { max_message_bytes: 1048576 },
      client: {
        id: this.clientId,
        reconnect_token: randomBytes(24).toString("base64url"),
        resumed: false,
      },
      features: [],
      api_revision: rev,
      api_server_revision: max,
      api_min_revision: 0,
    };
    this.ws.send(JSON.stringify(welcome));
  }

  // ---- routing --------------------------------------------------------------------------------

  private async handle(method: string, p: any): Promise<Result> {
    if (REFUSED.test(method)) {
      return fail("not_supported", `${method} isn't available here`, 400);
    }

    switch (method) {
      case "session.bootstrap":
        return this.bootstrap(p ?? {});
      case "session.attach_all":
        return this.attachAll(p ?? {});
      case "session.list":
        return { payload: { sessions: await this.mySessions() }, seq: this.seq };
      case "session.create":
        return this.createSession(p ?? {});
      case "target.resolve":
        return this.resolveTargets(p ?? {});
      case "target.complete":
        return this.fanOut(method, p, (pls) => ({
          completions: pls.flatMap((x) => x?.completions ?? []),
        }));
      case "server.whoami":
        return { payload: this.whoami(), seq: 0 };
      case "server.version":
        return { payload: this.gw.server.version, seq: 0 };
      case "server.status":
        return { payload: await this.gw.serverStatus(this.caller), seq: 0 };
      case "hosts.list": {
        // sha256("[]"): the hash a real server reports for an empty host list.
        const hash = createHash("sha256").update("[]").digest("hex");
        return { payload: { hosts: [], hash }, seq: 0 };
      }
    }

    if (typeof p?.session_id === "string") {
      return this.routeToSession(method, p);
    }
    return this.serverWide(method, p);
  }

  /**
   * A request that names no session (keymaps, block types, help): any of the caller's leaves can
   * answer it, since they all run the same Rex. One this connection already talks to, else one that
   * is running; none is woken for it.
   */
  private async serverWide(method: string, p: any): Promise<Result> {
    const open = await this.ownedLeaves([...this.upstreams.keys()]);
    if (open.length > 0) {
      return this.forward(open[0]!.id, method, p);
    }

    const sessions = await this.allMine();
    const leafIds = [...new Set(sessions.map((s) => s.leafId))];
    const running = (await this.ownedLeaves(leafIds)).find((l) => l.state === "running");
    if (running) {
      return this.forward(running.id, method, p);
    }
    return fail("unavailable", NO_LEAF, 503);
  }

  /** The leaves among `ids` that this connection's owner has. */
  private async ownedLeaves(ids: string[]): Promise<LeafView[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.gw.link.call("leaves.owned", { caller: this.caller, leafIds: ids });
  }

  private mine(sessionId: string): Promise<{ session: SessionView; state: LeafState } | null> {
    return this.gw.link.call("sessions.get", { caller: this.caller, sessionId });
  }

  private get caller() {
    return callerOf(this.principal.identity, this.principal.owner);
  }

  private async routeToSession(method: string, p: any): Promise<Result> {
    const found = await this.mine(p.session_id);
    if (!found) {
      return fail("session_not_found", "session not found", 404);
    }
    const leafId = found.session.leafId;

    if (method === "session.transfer_window" && p.target_session_id) {
      const target = await this.mine(p.target_session_id);
      if (target?.session.leafId !== leafId) {
        return fail("not_supported", "windows can't move between leaves", 400);
      }
    }

    if (isInput(method, p)) {
      this.gw.idle.input(leafId);
    } else if (isAsleep(found.state)) {
      if (method === "data.connect" && !(await this.gw.whenRunning(leafId, DATA_WAIT_MS))) {
        return fail("unavailable", "This leaf is asleep. Type in it to wake it.", 503);
      }
      if (await this.asleep(leafId)) {
        this.log.debug("{method} wakes {leafId}", { method, leafId });
      }
    }

    const r = await this.forward(leafId, method, p);
    if (r.error) {
      return r;
    }

    switch (method) {
      case "session.attach":
        this.attached.add(p.session_id);
        break;
      case "session.detach":
        this.attached.delete(p.session_id);
        break;
      case "data.connect":
      case "block.method": {
        const pl = r.payload as { ticket?: unknown; expires_in_ms?: number };
        if (typeof pl?.ticket === "string") {
          const expiresInMs = pl.expires_in_ms ?? 60_000;
          const ticket = this.gw.tickets.issue(leafId, this.fingerprint, pl.ticket, expiresInMs);
          r.payload = { ...pl, ticket };
        }
        break;
      }
      case "session.destroy": {
        const { emptiedLeaf } = await this.retire(leafId, p.session_id);
        if (emptiedLeaf) {
          r.afterReply = () => this.stopIfEmpty(emptiedLeaf);
        }
        break;
      }
      case "session.set_label":
        if (typeof p.label === "string" && p.label) {
          await this.gw.link.call("sessions.label", { leafId, sessionId: p.session_id, label: p.label });
        }
        break;
    }
    return r;
  }

  private async forward(leafId: string, method: string, p: any): Promise<Result> {
    const up = await this.upstream(leafId);
    const res = await up.rex.request(method, this.rewriteOut(leafId, p));
    return {
      payload: this.rewriteIn(res.payload),
      error: res.error,
      seq: up.clientSeqFor(res.seq),
    };
  }

  private async fanOut(method: string, p: any, merge: (payloads: any[]) => any): Promise<Result> {
    const leaves = await this.ownedLeaves([...this.upstreams.keys()]);
    if (!leaves.length) {
      return { payload: merge([]), seq: this.seq };
    }

    const results = await Promise.all(leaves.map((l) => this.forward(l.id, method, p)));
    const failed = results.find((r) => r.error);
    if (failed) {
      return failed;
    }
    return {
      payload: merge(results.map((r) => r.payload)),
      seq: Math.min(...results.map((r) => r.seq)),
    };
  }

  // ---- sessions -------------------------------------------------------------------------------

  /** Every session this connection's owner has, as the server has them. */
  private allMine(): Promise<SessionView[]> {
    return this.gw.link.call("sessions.list", { caller: this.caller });
  }

  private async mySessions() {
    return (await this.allMine()).map((s) => ({ session_id: s.sessionId, label: s.label }));
  }

  private retire(leafId: string, sessionId: string): Promise<{ emptiedLeaf?: string }> {
    return this.gw.link.call("sessions.retire", { leafId, sessionId });
  }

  /** The leaf's last session has ended: the server stops it, and keeps it and its files. */
  private stopIfEmpty(leafId: string): void {
    this.gw.link.call("leaves.stopIfEmpty", { leafId }).catch((error) => {
      this.log.error("Couldn't stop leaf {leafId}: {error}", { leafId, error });
    });
  }

  /**
   * A new session, through session.create: the server runs its handlers, then makes the leaf it
   * goes on, and this opens it there.
   */
  private async createSession(p: any): Promise<Result> {
    if (!isRexClient(this.hello?.client)) {
      return fail("refused", NOT_REX, 403);
    }

    const t0 = performance.now();
    const label = typeof p.label === "string" && p.label !== "" ? p.label : undefined;
    let leaf: LeafView;
    try {
      leaf = await this.gw.link.call("sessions.prepare", {
        caller: this.caller,
        ...(label === undefined ? {} : { label }),
      });
    } catch (e) {
      if (e instanceof LinkFailure) {
        return fail(e.status === 403 ? "refused" : "conflict", e.message, e.status);
      }
      throw e;
    }

    try {
      return await this.openSession(leaf, p, t0);
    } catch (e) {
      if (e instanceof RexRefused) {
        return e.result;
      }
      throw e;
    }
  }

  /** Opens the session on the leaf. Its terminals run the leaf's image's program (withProgram). */
  private async openSession(leaf: LeafView, p: any, t0: number): Promise<Result> {
    const t1 = performance.now();
    const initial_windows = withProgram(p.initial_windows, leaf.program);
    const r = await this.forward(leaf.id, "session.create", { ...p, initial_windows });
    const t2 = performance.now();
    const sessionId = (r.payload as CreatedSession | undefined)?.session_id;
    if (r.error || !sessionId) {
      this.gw.link.call("leaves.discard", { caller: this.caller, leafId: leaf.id }).catch(() => {});
      throw new RexRefused(r.error ? r : fail("conflict", "the leaf didn't create a session", 409));
    }

    const label = typeof p.label === "string" ? p.label : await this.labelOn(leaf.id, sessionId);
    const t3 = performance.now();
    const record = { caller: this.caller, sessionId, leafId: leaf.id, label, origin: this.clientId };
    await this.gw.link.call("sessions.record", record);

    const ms = (a: number, b: number) => Math.round(b - a);
    this.log.info(
      "New session {label} ready in {ms}ms: leaf {leafMs}ms, session.create {createMs}ms, label {labelMs}ms, store {storeMs}ms",
      {
        label,
        leafId: leaf.id,
        ms: ms(t0, performance.now()),
        leafMs: ms(t0, t1),
        createMs: ms(t1, t2),
        labelMs: ms(t2, t3),
        storeMs: ms(t3, performance.now()),
      },
    );
    return r;
  }

  private async labelOn(leafId: string, sessionId: string): Promise<string> {
    const r = await this.forward(leafId, "session.list", {});
    const s = (r.payload as SessionList | undefined)?.sessions?.find((x) => x.session_id === sessionId);
    return typeof s?.label === "string" ? s.label : "";
  }

  private async attachAll(p: any): Promise<Result> {
    this.eventScope = p.event_scope ?? "session";
    for (const [id, up] of this.upstreams) {
      await (await up).rex.request("session.attach_all", { event_scope: this.eventScope });
      this.subscribed.add(id);
    }
    return { payload: { sessions: await this.mySessions() }, seq: this.seq };
  }

  private async bootstrap(p: any): Promise<Result> {
    const mine = await this.allMine();
    const owned = new Set(mine.map((s) => s.sessionId));
    const explicit = Array.isArray(p.attach_session_ids);
    let wanted: string[];
    if (explicit) {
      wanted = p.attach_session_ids.filter((id: string) => owned.has(id));
    } else if (owned.has(p.preferred_session_id)) {
      wanted = [p.preferred_session_id];
    } else {
      wanted = mine.slice(0, 1).map((s) => s.sessionId);
    }

    const byLeaf = new Map<string, string[]>();
    for (const id of wanted) {
      const l = mine.find((s) => s.sessionId === id)!.leafId;
      byLeaf.set(l, [...(byLeaf.get(l) ?? []), id]);
    }

    const attached: any[] = [];
    const tickets: any[] = [];
    const seqs: number[] = [];
    const existing = new Set((await this.ownedLeaves([...byLeaf.keys()])).map((l) => l.id));
    for (const [m, ids] of byLeaf) {
      if (!existing.has(m)) {
        continue;
      }

      const sub: any = { ...p, attach_session_ids: ids };
      delete sub.preferred_session_id;
      const r = await this.forward(m, "session.bootstrap", sub);
      if (r.error) {
        return r;
      }
      this.subscribed.add(m);
      for (const id of ids) {
        this.attached.add(id);
      }
      const payload = r.payload as Bootstrapped;
      attached.push(...(payload.attached_sessions ?? []));
      for (const t of payload.data_tickets ?? []) {
        const ticket = this.gw.tickets.issue(m, this.fingerprint, t.ticket, t.expires_in_ms);
        tickets.push({ ...t, ticket });
      }
      seqs.push(r.seq);
    }
    this.eventScope = p.event_scope ?? "session";

    const out: any = {
      client_id: this.clientId,
      server_status: await this.gw.serverStatus(this.caller),
      attach_all: { sessions: await this.mySessions() },
    };
    if (explicit) {
      out.attached_sessions = attached;
      out.selected_session = null;
    } else {
      out.selected_session = attached[0] ?? null;
    }
    if (tickets.length) {
      out.data_tickets = tickets;
    }
    return { payload: out, seq: seqs.length ? Math.min(...seqs) : this.seq };
  }

  // ---- targets --------------------------------------------------------------------------------

  /** Sessions by full ID, label, or short ID (the ID's last six hex digits). */
  private async findSessions(q: string): Promise<SessionView[]> {
    const mine = await this.allMine();
    const byId = mine.filter((s) => s.sessionId === q);
    if (byId.length) {
      return byId;
    }
    const byLabel = mine.filter((s) => s.label === q);
    if (byLabel.length) {
      return byLabel;
    }
    return q.length >= 4 ? mine.filter((s) => s.sessionId.endsWith(q)) : [];
  }

  private async resolveTargets(p: any): Promise<Result> {
    const queries: string[] = p.queries ?? [];
    const kinds: string[] = p.kinds ?? [];

    if (typeof p.scope?.session === "string") {
      const hits = await this.findSessions(p.scope.session);
      const m = hits.length === 1 ? hits[0]!.leafId : undefined;
      if (!m) {
        const reason = hits.length > 1 ? "session name is ambiguous" : "no such session";
        return { payload: { results: queries.map((q) => notFound(q, reason)) }, seq: this.seq };
      }
      return this.forward(m, "target.resolve", { ...p, scope: { ...p.scope, session: hits[0]!.sessionId } });
    }

    if (kinds.length === 1 && kinds[0] === "session") {
      const results = await Promise.all(queries.map((query) => this.resolveSession(query)));
      return { payload: { results }, seq: this.seq };
    }

    return this.fanOut("target.resolve", p, (payloads) => ({
      results: queries.map((query, i) => mergeResolved(query, i, payloads)),
    }));
  }

  private async resolveSession(query: string) {
    const target = (s: SessionView) => ({ kind: "session", session_id: s.sessionId, label: s.label });
    const hits = await this.findSessions(query);
    if (hits.length === 1) {
      return { query, status: "resolved", reason: "", target: target(hits[0]!), candidates: null };
    }
    if (hits.length > 1) {
      return {
        query,
        status: "ambiguous",
        reason: `${hits.length} sessions match`,
        target: null,
        candidates: hits.map(target),
      };
    }
    return notFound(query);
  }

  private async asleep(leafId: string): Promise<boolean> {
    return isAsleep(await this.gw.leafState(leafId));
  }

  private upstream(leafId: string): Promise<Upstream> {
    let p = this.upstreams.get(leafId);
    if (!p) {
      p = this.openUpstream(leafId);
      this.upstreams.set(leafId, p);
      p.catch(() => this.upstreams.delete(leafId));
    }
    return p;
  }

  private async openUpstream(leafId: string): Promise<Upstream> {
    if (!this.hello) {
      throw new Error("no hello yet");
    }

    const up = await Upstream.open(this.gw.connector, leafId, this.hello);
    this.gw.idle.acquire(leafId);
    this.toClient.set(up.rex.clientId, this.clientId);
    const toLeaf = new Map([[this.clientId, up.rex.clientId]]);
    const onLeaf = await this.gw.link.call("leaves.sessions", { leafId });
    for (const s of onLeaf) {
      if (s.rexSessionId && s.rexSessionId !== s.sessionId) {
        toLeaf.set(s.sessionId, s.rexSessionId);
        this.toClient.set(s.rexSessionId, s.sessionId);
      }
    }
    this.toLeaf.set(leafId, toLeaf);

    up.rex.onEvent = (ev) => {
      const seq = ++this.seq;
      up.noteEvent(ev.seq, seq);
      const payload = this.rewriteIn(ev.payload) as LeafEvent | undefined;
      this.track(leafId, payload).catch((error) => {
        this.log.error("Couldn't record {event}: {error}", { event: payload?.type, error });
      });
      this.send({ type: "event", seq, payload });
    };
    up.rex.onClose = (code, reason) => this.upstreamClosed(leafId, code, reason);

    if (this.eventScope) {
      await up.rex.request("session.attach_all", { event_scope: this.eventScope });
      this.subscribed.add(leafId);
    }
    for (const id of this.attached) {
      if (onLeaf.some((s) => s.sessionId === id)) {
        await up.rex.request("session.attach", this.rewriteOut(leafId, { session_id: id }));
      }
    }
    return up;
  }

  private async upstreamClosed(leafId: string, code: number, reason: string) {
    this.upstreams.delete(leafId);
    this.subscribed.delete(leafId);
    this.gw.idle.release(leafId);
    if (this.closed) {
      return;
    }

    if (await this.asleep(leafId).catch(() => false)) {
      this.log.debug("Leaf {leafId} went to sleep under the client", { leafId });
      return;
    }
    const leaf = await this.gw.link.call("leaves.get", { leafId }).catch(() => "unknown");
    const retired = leaf === null;
    if (retired || this.closed) {
      return;
    }

    this.log.warn("Lost the connection to leaf {leafId} ({code} {reason}), disconnecting the client", {
      leafId,
      code,
      reason,
    });
    this.ws.close(1011, "a leaf connection dropped");
  }

  private async track(leafId: string, ev: LeafEvent | undefined) {
    const setLabel = async (sessionId: unknown, label: unknown) => {
      if (typeof sessionId !== "string" || typeof label !== "string") {
        return;
      }
      await this.gw.link.call("sessions.label", { leafId, sessionId, label });
    };

    if (ev?.type === "session_created") {
      await setLabel(ev.payload?.session?.session_id, ev.payload?.session?.label);
    }
    // Renames, and clearing a label (which reports the default label the session goes back to).
    if (ev?.type === "session_event" && ev.payload?.event?.type === "session_label_changed") {
      await setLabel(ev.payload.session_id, ev.payload.event.payload?.label);
    }

    const id = ev?.type === "session_destroyed" ? ev.payload?.session_id : undefined;
    if (!id) {
      return;
    }

    this.attached.delete(id);
    const { emptiedLeaf } = await this.retire(leafId, id);
    if (emptiedLeaf) {
      await this.afterOwedReplies();
      this.stopIfEmpty(emptiedLeaf);
    }
  }

  private rewriteIn(v: unknown): unknown {
    return replaceStrings(v, this.toClient);
  }

  private rewriteOut(leafId: string, v: unknown): unknown {
    const map = this.toLeaf.get(leafId);
    return map ? replaceStrings(v, map) : v;
  }

  private whoami() {
    const { identity } = this.principal;
    return {
      principal: { kind: "ssh", transport: "ssh", display: identity.fingerprint },
      account: identity.user,
    };
  }
}

function notFound(query: string, reason = "") {
  return { query, status: "not_found", reason, target: null, candidates: null };
}

function mergeResolved(query: string, i: number, payloads: any[]) {
  const rs = payloads.map((pl) => pl?.results?.[i]).filter(Boolean);
  const hits = rs.filter((r) => r.status === "resolved" || r.status === "ambiguous");
  if (hits.length === 1) {
    return hits[0];
  }
  if (hits.length > 1) {
    const candidates = hits.flatMap((r) => (r.status === "resolved" ? [r.target] : (r.candidates ?? [])));
    return { query, status: "ambiguous", reason: `${candidates.length} matches`, target: null, candidates };
  }
  return rs[0] ?? notFound(query);
}
