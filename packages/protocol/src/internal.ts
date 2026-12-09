/**
 * The internal API between the gateway and the server: one WebSocket the gateway opens to the server, authenticated with the
 * shared token from the config, carrying calls and notes both ways as JSON text frames:
 *
 *   {"t":"call","id":1,"method":"identify","params":{…}}
 *   {"t":"reply","id":1,"ok":true,"value":{…}}  or  {"t":"reply","id":1,"ok":false,"error":{status,code,message}}
 *   {"t":"note","method":"leaf.state","params":{…}}
 *
 * Nothing here carries a session's bytes: the gateway relays those itself, between Rex clients and
 * the leaves' agents.
 */
import WebSocket from "ws";

export const INTERNAL_PATH = "/internal/v1/link";
export const INTERNAL_SUBPROTOCOL = "glade.internal.v1";

/** An SSH key that signed in at the gateway. */
export interface Caller {
  fingerprint: string;
  algo: string;
  /**
   * Who the gateway last heard the key is. The server works it out again for every call, and never
   * takes this for it: when they differ, it tells the gateway with a `key.owner` note.
   */
  owner?: string;
}

/** Who a connecting key is, the owner whose leaves and sessions it sees, or why it is refused. */
export type Identified = { owner: string } | { refusal: string };

export type LeafState = "creating" | "starting" | "running" | "stopping" | "stopped" | "error";

/** What the gateway needs to know of a leaf to reach it. */
export interface LeafView {
  id: string;
  owner: string;
  name: string;
  state: LeafState;
  provider: string;
  /** The provider's handle, for a stdio channel. Null until the provider has made the leaf. */
  handle: Record<string, unknown> | null;
  /** What sessions on the leaf run: its image's ENTRYPOINT then CMD. Absent for a shell. */
  program?: string[];
}

export interface SessionView {
  sessionId: string;
  leafId: string;
  label: string;
  /** The ID the leaf's Rex gave the session; null while it waits for the leaf to wake. */
  rexSessionId: string | null;
}

export interface ApiCall {
  method: string;
  path: string;
  body?: unknown;
}

export interface ApiAnswer {
  status: number;
  body: unknown;
}

export type CredentialsAnswer = { ok: true; value: unknown } | { ok: false; error: string };

type Call<P, R> = { params: P; result: R };

/** What the gateway asks the server. */
export interface GatewayCalls {
  /** The key's owner; with `connect`, after running caller.connect for it. */
  /** A client connecting: who its key is, then caller.connect. */
  identify: Call<{ caller: Caller }, Identified>;
  "sessions.list": Call<{ caller: Caller }, SessionView[]>;
  /** The caller's session, with its leaf's state; null if there is none, or it isn't the caller's. */
  "sessions.get": Call<
    { caller: Caller; sessionId: string },
    { session: SessionView; state: LeafState } | null
  >;
  /**
   * session.create's handlers, then a new leaf for the session, awake. The gateway then makes the
   * session.
   */
  "sessions.prepare": Call<{ caller: Caller; label?: string }, LeafView>;
  /** A session a client made on its leaf's Rex. `origin` is the client, which isn't told of it. */
  "sessions.record": Call<
    { caller: Caller; sessionId: string; leafId: string; label: string; origin: string },
    null
  >;
  /** A session that ended on its leaf; `emptiedLeaf` when the leaf has none left. */
  "sessions.retire": Call<{ leafId: string; sessionId: string }, { emptiedLeaf?: string }>;
  "sessions.label": Call<{ leafId: string; sessionId: string; label: string }, null>;
  "leaves.get": Call<{ leafId: string }, LeafView | null>;
  /** The leaves among `leafIds` the caller owns. */
  "leaves.owned": Call<{ caller: Caller; leafIds: string[] }, LeafView[]>;
  /** The leaf's sessions, for swapping the IDs clients use for the ones its Rex gave. */
  "leaves.sessions": Call<{ leafId: string }, SessionView[]>;
  /** Starts the leaf unless it runs with its tunnel up (`linked`), and settles once its agent is ready. */
  "leaves.wake": Call<{ leafId: string; linked: boolean }, LeafView>;
  "leaves.stop": Call<{ leafId: string; reason: "idle" }, null>;
  /**
   * Stops the leaf, with the reason "idle", if no session is left on it. The leaf is kept: only an
   * explicit destroy removes a leaf.
   */
  "leaves.stopIfEmpty": Call<{ leafId: string }, null>;
  /** Destroys the caller's new leaf whose first session the leaf's Rex refused. */
  "leaves.discard": Call<{ caller: Caller; leafId: string }, null>;
  /** The leaf a dial-home agent's token belongs to, while the leaf is starting or running. */
  "agent.authenticate": Call<{ tokenHash: string }, { leafId: string; name: string } | null>;
  /** An API call from inside the leaf: the gateway vouches for the leaf; the server names the caller. */
  "agent.api": Call<{ leafId: string; call: ApiCall }, ApiAnswer>;
  "agent.credentials": Call<{ leafId: string; name: string }, CredentialsAnswer>;
}

/** What the gateway tells the server, expecting no answer. */
export interface GatewayNotes {
  "agent.ready": { leafId: string };
  "agent.bootFailed": { leafId: string; hook: string; exitCode: number; output: string };
  "agent.hookResult": {
    leafId: string;
    phase: "boot" | "ready" | "stop";
    hook: string;
    ok: boolean;
    exitCode: number;
    output: string;
  };
}

/** What the server asks the gateway. */
export interface ServerCalls {
  /** Whether the leaf's agent holds a control connection. */
  "tunnel.linked": Call<{ leafId: string }, boolean>;
  /** Whether the agent of a leaf recorded running comes back within `waitMs` (reattaching a stdio channel). */
  "tunnel.reconnect": Call<{ leafId: string; waitMs: number }, boolean>;
  /** Keeps opening the stdio channel of a leaf that is starting until its agent answers, for up to `forMs`. */
  "tunnel.dial": Call<{ leafId: string; forMs: number }, null>;
  /** Has the agent run its stop hooks; false if it didn't finish in time or isn't connected. */
  "tunnel.prepareStop": Call<{ leafId: string; timeoutMs: number }, boolean>;
  "tunnel.drop": Call<{ leafId: string }, null>;
  /** Makes a session on the running leaf's Rex; Rex names it, and labels it when no label is given. */
  "rex.createSession": Call<{ leaf: LeafView; label?: string }, { sessionId: string; label: string }>;
  /** The IDs of the sessions the running leaf's Rex has. */
  "rex.sessions": Call<{ leaf: LeafView }, string[]>;
}

/** What the server tells the gateway. */
export interface ServerNotes {
  /** First on every link: the leaves running now, to resume idle stop and reattach stdio channels. */
  hello: { running: LeafView[] };
  "leaf.state": { leafId: string; state: LeafState | "destroyed" };
  "session.created": {
    owner: string;
    session: { session_id: string; label: string };
    leafId: string;
    origin?: string;
  };
  "session.destroyed": { owner: string; sessionId: string; leafId: string };
  /** A key's connections belong to another owner now: session notes for that owner are theirs. */
  "key.owner": { fingerprint: string; owner: string };
  /** Who the key is may have changed: its connections ask again. */
  "key.changed": { fingerprint: string };
}

/** Calls by name: an interface works, which a Record<string, …> constraint wouldn't allow. */
type Methods<C> = { [K in keyof C]: Call<any, any> };

export type CallHandlers<C extends Methods<C>> = {
  [K in keyof C]: (params: C[K]["params"]) => Promise<C[K]["result"]>;
};

export type NoteHandlers<N> = {
  [K in keyof N]: (params: N[K]) => void;
};

/** A call the other side refused or failed: an HTTP-like status, a code and a message. */
export class LinkFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * One end of the link: makes `Out` calls and notes, and answers `In` ones with its handlers. A
 * handler's error with a numeric `status` and a string `code` (a ServiceError) crosses as it is;
 * any other is a 500.
 */
export class Link<OutCalls extends Methods<OutCalls>, OutNotes, InCalls extends Methods<InCalls>, InNotes> {
  private ws: WebSocket;
  private calls: CallHandlers<InCalls>;
  private notes: NoteHandlers<InNotes>;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  constructor(ws: WebSocket, handlers: { calls: CallHandlers<InCalls>; notes: NoteHandlers<InNotes> }) {
    this.ws = ws;
    this.calls = handlers.calls;
    this.notes = handlers.notes;

    ws.on("message", (data) => this.onMessage(String(data)));
    ws.on("close", () => this.onClose());
    ws.on("error", () => {});
  }

  get open(): boolean {
    return !this.closed;
  }

  call<K extends keyof OutCalls & string>(
    method: K,
    params: OutCalls[K]["params"],
  ): Promise<OutCalls[K]["result"]> {
    if (this.closed) {
      return Promise.reject(new LinkFailure(503, "unavailable", "the link to the other side is closed"));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ t: "call", id, method, params });
    });
  }

  note<K extends keyof OutNotes & string>(method: K, params: OutNotes[K]): void {
    this.send({ t: "note", method, params });
  }

  close(code = 1000, reason = ""): void {
    this.ws.close(code, reason);
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private onMessage(text: string): void {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      this.ws.close(1003, "messages must be JSON");
      return;
    }

    if (msg?.t === "reply") {
      this.onReply(msg);
    } else if (msg?.t === "call") {
      void this.onCall(msg.id, String(msg.method), msg.params);
    } else if (msg?.t === "note") {
      this.onNote(String(msg.method), msg.params);
    }
  }

  private onReply(msg: any): void {
    const p = this.pending.get(msg.id);
    if (!p) {
      return;
    }

    this.pending.delete(msg.id);
    if (msg.ok) {
      p.resolve(msg.value ?? null);
      return;
    }
    const e = msg.error ?? {};
    p.reject(new LinkFailure(Number(e.status ?? 500), String(e.code ?? "internal"), String(e.message ?? "")));
  }

  private async onCall(id: unknown, method: string, params: unknown): Promise<void> {
    const handler = (this.calls as Record<string, ((p: unknown) => Promise<unknown>) | undefined>)[method];
    if (!handler) {
      const error = { status: 404, code: "no_such_call", message: `no call ${method}` };
      this.send({ t: "reply", id, ok: false, error });
      return;
    }

    try {
      const value = await handler(params);
      this.send({ t: "reply", id, ok: true, value: value ?? null });
    } catch (e) {
      this.send({ t: "reply", id, ok: false, error: failureOf(e) });
    }
  }

  private onNote(method: string, params: unknown): void {
    const handler = (this.notes as Record<string, ((p: unknown) => void) | undefined>)[method];
    handler?.(params);
  }

  private onClose(): void {
    this.closed = true;
    for (const p of this.pending.values()) {
      p.reject(new LinkFailure(503, "unavailable", "the link to the other side closed"));
    }
    this.pending.clear();
  }
}

function failureOf(e: unknown): { status: number; code: string; message: string } {
  const err = e as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof err?.message === "string" ? err.message : String(e);
  if (typeof err?.status === "number" && typeof err?.code === "string") {
    return { status: err.status, code: err.code, message };
  }
  return { status: 500, code: "internal", message };
}
