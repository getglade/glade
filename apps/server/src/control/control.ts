import http from "node:http";
import type { Duplex } from "node:stream";
import {
  Denied,
  ServiceError,
  type AdminService,
  type ApiDispatch,
  type ExtensionHost,
  type ImageService,
  type LeafPrincipal,
  type LeafService,
  type OwnerPrincipal,
} from "@glade/core";
import { getLogger } from "@glade/log";
import type {
  ApiAnswer,
  Caller,
  CallHandlers,
  CredentialsAnswer,
  GatewayCalls,
  Identified,
  LeafView,
  NoteHandlers,
  GatewayNotes,
  SessionView,
} from "@glade/protocol/internal";
import type { Providers } from "@glade/providers";
import type { LeafRecord, SessionRecord, Store } from "../store/index.ts";
import { Admin } from "./admin.ts";
import { GatewayLink } from "./gateway-link.ts";
import { Leaves } from "./leaves.ts";
import { Sessions } from "./sessions.ts";
import { requestPath } from "./request-path.ts";

const log = getLogger("server");

const TROUBLE = "Glade is having trouble right now";

export interface HostedApi extends ApiDispatch {
  handler: http.RequestListener;
  rexCaller(key: { fingerprint: string; algo: string }): Promise<OwnerPrincipal>;
  close(): void;
}

interface ApiServices {
  leaves: LeafService;
  admin: AdminService;
}

export interface ControlOptions<A extends HostedApi = HostedApi> {
  store: Store;
  /** Loaded with their lifecycle verbs only: the server never opens a leaf's channel. */
  providers: Providers;
  extensions: ExtensionHost;
  images: ImageService;
  defaultImage?: string;
  /** GLADE_URL for dial-home agents: the gateway's agent listener. */
  agentUrl: string;
  listen: { api: { host: string; port: number }; internal: { host: string; port: number } };
  internalToken: string;
  api: (services: ApiServices) => A;
}

/**
 * The server: the control plane. It holds the database, the extensions, the public API and the
 * providers' lifecycle verbs, and answers the gateway over the internal API. It never sees a
 * session's bytes: those stay in the gateway, between Rex clients and the leaves' agents.
 */
export class Control<A extends HostedApi = HostedApi> {
  readonly store: Store;
  readonly providers: Providers;
  readonly extensions: ExtensionHost;
  readonly sessions: Sessions;
  readonly link: GatewayLink;
  leaves!: Leaves;
  admin!: Admin;
  api!: A;
  private opts: ControlOptions<A>;
  private apiHttp = http.createServer((req, res) => {
    const path = requestPath(req);
    if (path === undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { code: "bad_request", message: "That request target can't be parsed." } }),
      );
      return;
    }
    if (path === "/v1" || path.startsWith("/v1/")) {
      return this.api.handler(req, res);
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not served here" } }));
  });
  private internalHttp = http.createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not served here" }));
  });

  constructor(opts: ControlOptions<A>) {
    this.opts = opts;
    this.store = opts.store;
    this.providers = opts.providers;
    this.extensions = opts.extensions;
    this.sessions = new Sessions(this);
    this.link = new GatewayLink({
      token: opts.internalToken,
      calls: this.gatewayCalls(),
      notes: this.gatewayNotes(),
      hello: async () => {
        const running = await this.store.leavesIn(["running"]);
        return { running: await Promise.all(running.map((l) => this.leafView(l))) };
      },
    });
    this.internalHttp.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      this.link.handleUpgrade(req, socket as Duplex, head);
    });
  }

  /** The server's own HTTP listeners: the public API's and the internal API's. */
  get listeners(): http.Server[] {
    return [this.apiHttp, this.internalHttp];
  }

  async start(): Promise<void> {
    this.leaves = new Leaves({
      store: this.store,
      providers: this.providers,
      extensions: this.extensions,
      tunnels: this.link,
      agentUrl: this.opts.agentUrl,
      defaultImage: this.opts.defaultImage,
      images: this.opts.images,
      sessions: {
        create: (leaf, label) => this.sessions.createSessionOn(leaf, label),
        recordWaiting: (leaf, label) => this.sessions.recordWaiting(leaf, label),
        makeMissing: (leaf) => this.sessions.makeMissing(leaf),
        gone: (sessions) => this.sessions.gone(sessions),
      },
      gatewayId: () => this.link.gatewayId,
    });
    this.leaves.changes.on("state", (leafId: string, state) => this.link.leafState(leafId, state));
    this.admin = new Admin({ store: this.store, leaves: this.leaves });
    const keys = { changed: (fingerprint: string) => this.link.keyChanged(fingerprint) };
    this.extensions.start({ leaves: this.leaves, admin: this.admin, keys });
    this.api = this.opts.api({ leaves: this.leaves, admin: this.admin });

    await listen(this.apiHttp, this.opts.listen.api);
    await this.leaves.reconcile();
    await listen(this.internalHttp, this.opts.listen.internal);
  }

  async close(): Promise<void> {
    await this.extensions.stop();
    this.link.close();
    this.leaves?.close();
    this.api?.close();
    for (const server of this.listeners) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  async leafView(leaf: LeafRecord): Promise<LeafView> {
    const image = await this.store.image(leaf.imageId);
    const view: LeafView = {
      id: leaf.id,
      owner: leaf.owner,
      name: leaf.name,
      state: leaf.state,
      provider: leaf.provider,
      handle: leaf.handle ?? null,
    };
    if (image?.command) {
      view.program = image.command;
    }
    return view;
  }

  /**
   * Who a Rex client is, for the request it is making: its key goes through the API's middleware
   * every time, so what an extension says about a key holds from the next request on.
   */
  private async callerOf(caller: Caller): Promise<OwnerPrincipal> {
    const principal = await this.api.rexCaller(caller);
    if (caller.owner !== undefined && caller.owner !== principal.owner) {
      this.link.keyOwner(caller.fingerprint, principal.owner);
    }
    return principal;
  }

  private async identify(caller: Caller): Promise<Identified> {
    let principal: OwnerPrincipal;
    try {
      principal = await this.callerOf(caller);
    } catch (e) {
      if (e instanceof ServiceError && (e.status === 401 || e.status === 403)) {
        log.info("Refused a connection from {fingerprint}: {reason}", {
          fingerprint: caller.fingerprint,
          reason: e.message,
        });
        return { refusal: e.message };
      }
      throw e;
    }

    const refusal = await this.connect(principal);
    return refusal === undefined ? { owner: principal.owner } : { refusal };
  }

  /**
   * Runs caller.connect for a client that has just connected. Undefined lets it in; a string is why
   * it is refused.
   */
  private async connect(caller: OwnerPrincipal): Promise<string | undefined> {
    try {
      await this.extensions.run("caller.connect", { principal: caller }, async () => {});
      return undefined;
    } catch (e) {
      if (e instanceof Denied) {
        log.info("Refused a connection from {fingerprint}: {reason}", {
          fingerprint: caller.owner,
          reason: e.message,
        });
        return e.message;
      }
      log.error("caller.connect failed for {fingerprint}: {error}", {
        fingerprint: caller.owner,
        error: e,
      });
      throw new ServiceError(503, "unavailable", TROUBLE);
    }
  }

  private async ownedLeaf(owner: string, leafId: string): Promise<LeafRecord | undefined> {
    const leaf = await this.store.leaf(leafId);
    return leaf && leaf.owner === owner ? leaf : undefined;
  }

  private gatewayCalls(): CallHandlers<GatewayCalls> {
    return {
      identify: ({ caller }) => this.identify(caller),
      "sessions.list": async ({ caller }) => {
        const { owner } = await this.callerOf(caller);
        const sessions = await this.store.sessionsOf(owner);
        return sessions.map(sessionView);
      },
      "sessions.get": async ({ caller, sessionId }) => {
        const { owner } = await this.callerOf(caller);
        const rec = await this.store.session(sessionId);
        if (!rec || rec.owner !== owner) {
          return null;
        }
        const leaf = await this.store.leaf(rec.leafId);
        return leaf ? { session: sessionView(rec), state: leaf.state } : null;
      },
      "sessions.prepare": async ({ caller, label }) => {
        const principal = await this.callerOf(caller);
        const input = { principal, ...(label === undefined ? {} : { label }) };
        let leaf: LeafRecord | undefined;
        await this.extensions.run("session.create", input, async () => {
          leaf = await this.sessions.leafFor(principal, label);
        });
        return this.leafView(leaf!);
      },
      "sessions.record": async ({ caller, sessionId, leafId, label, origin }) => {
        const { owner } = await this.callerOf(caller);
        const leaf = await this.ownedLeaf(owner, leafId);
        if (!leaf) {
          throw new ServiceError(404, "not_found", "No such leaf.");
        }
        const rec = { sessionId, rexSessionId: sessionId, leafId, owner: leaf.owner, label };
        await this.sessions.recordSession(rec, origin);
        return null;
      },
      "sessions.retire": ({ leafId, sessionId }) => this.sessions.retireSession(leafId, sessionId),
      "sessions.label": async ({ leafId, sessionId, label }) => {
        const rec = await this.store.session(sessionId);
        if (rec && rec.leafId === leafId && rec.label !== label) {
          await this.store.setSessionLabel(sessionId, label);
        }
        return null;
      },
      "leaves.get": async ({ leafId }) => {
        const leaf = await this.store.leaf(leafId);
        return leaf ? this.leafView(leaf) : null;
      },
      "leaves.owned": async ({ caller, leafIds }) => {
        const { owner } = await this.callerOf(caller);
        const leaves = await Promise.all(leafIds.map((id) => this.ownedLeaf(owner, id)));
        const owned = leaves.filter((l): l is LeafRecord => l !== undefined);
        return Promise.all(owned.map((l) => this.leafView(l)));
      },
      "leaves.sessions": async ({ leafId }) => {
        return (await this.store.sessionsOn(leafId)).map(sessionView);
      },
      "leaves.wake": async ({ leafId, linked }) => {
        return this.leafView(await this.leaves.ensureAwake(leafId, linked));
      },
      "leaves.stop": async ({ leafId }) => {
        await this.leaves.stopLeaf(leafId, "idle");
        return null;
      },
      "leaves.stopIfEmpty": async ({ leafId }) => {
        await this.leaves.stopIfEmpty(leafId);
        return null;
      },
      "leaves.discard": async ({ caller, leafId }) => {
        const { owner } = await this.callerOf(caller);
        const leaf = await this.ownedLeaf(owner, leafId);
        if (leaf) {
          await this.leaves.destroyLeaf(leafId);
        }
        return null;
      },
      "agent.authenticate": async ({ tokenHash }) => {
        const leaf = await this.store.leafByToken(tokenHash);
        if (!leaf) {
          return null;
        }
        return { leafId: leaf.id, name: leaf.name };
      },
      "agent.api": ({ leafId, call }) => this.agentApi(leafId, call),
      "agent.credentials": ({ leafId, name }) => this.agentCredentials(leafId, name),
    };
  }

  private gatewayNotes(): NoteHandlers<GatewayNotes> {
    return {
      "agent.ready": ({ leafId }) => this.leaves.ready(leafId),
      "agent.bootFailed": ({ leafId, ...failure }) => this.leaves.bootFailed(leafId, failure),
      "agent.hookResult": ({ leafId, ...result }) => this.leaves.hookResult(leafId, result),
    };
  }

  /**
   * A leaf that is up, which the gateway says made the call: the server names the caller from its own
   * record. A stopping leaf counts: its stop hooks run after the leaf is marked stopping, and they,
   * like the provider's stop, may ask for credentials.
   */
  private async upLeaf(leafId: string): Promise<LeafRecord | undefined> {
    const leaf = await this.store.leaf(leafId);
    if (!leaf) {
      return undefined;
    }
    const up = leaf.state === "starting" || leaf.state === "running" || leaf.state === "stopping";
    if (!up) {
      return undefined;
    }
    return leaf;
  }

  /** An API call from inside a leaf: it acts for the leaf's owner. */
  private async agentApi(
    leafId: string,
    call: { method: string; path: string; body?: unknown },
  ): Promise<ApiAnswer> {
    const leaf = await this.upLeaf(leafId);
    if (!leaf) {
      return { status: 404, body: { error: "no such leaf" } };
    }
    if (!call.path.startsWith("/v1/")) {
      return { status: 400, body: { error: "path must start with /v1/" } };
    }

    const principal: LeafPrincipal = { kind: "leaf", owner: leaf.owner, leafId };
    const request = { method: call.method.toUpperCase(), path: call.path, headers: {}, body: call.body };
    try {
      const r = await this.api.dispatch(request, principal);
      return { status: r.status, body: r.body ?? null };
    } catch (error) {
      log.error("API call {method} {path} from {leafId} failed: {error}", {
        method: call.method,
        path: call.path,
        leafId,
        error,
      });
      return { status: 500, body: { error: "internal error" } };
    }
  }

  private async agentCredentials(leafId: string, name: string): Promise<CredentialsAnswer> {
    const leaf = await this.upLeaf(leafId);
    if (!leaf) {
      return { ok: false, error: "no such leaf" };
    }

    return this.extensions.credentials(name, { id: leafId, owner: leaf.owner }).catch((e) => ({
      ok: false as const,
      error: String(e?.message ?? e),
    }));
  }
}

function sessionView(r: SessionRecord): SessionView {
  return { sessionId: r.sessionId, leafId: r.leafId, label: r.label, rexSessionId: r.rexSessionId };
}

function listen(server: http.Server, at: { host: string; port: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(at.port, at.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
