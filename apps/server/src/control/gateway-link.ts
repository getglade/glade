import type http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { getLogger } from "@glade/log";
import {
  INTERNAL_PATH,
  INTERNAL_SUBPROTOCOL,
  Link,
  type CallHandlers,
  type GatewayCalls,
  type GatewayNotes,
  type LeafView,
  type NoteHandlers,
  type ServerCalls,
  type ServerNotes,
} from "@glade/protocol/internal";
import type { LeafTunnels } from "./leaves.ts";
import { requestPath } from "./request-path.ts";

const log = getLogger("internal");

type ToGateway = Link<ServerCalls, ServerNotes, GatewayCalls, GatewayNotes>;

export interface GatewayLinkOptions {
  token: string;
  calls: CallHandlers<GatewayCalls>;
  notes: NoteHandlers<GatewayNotes>;
  /** What a gateway is told first when it connects. */
  hello: () => Promise<ServerNotes["hello"]>;
}

/**
 * The server's end of the internal API: the gateway connects to INTERNAL_PATH with the shared
 * token, and the server answers its calls and asks it for what only it can do, which is reach the
 * leaves' agents. One gateway at a time: a new connection replaces the one before.
 */
export class GatewayLink implements LeafTunnels {
  private link: ToGateway | undefined;
  private id: string | null = null;
  private opts: GatewayLinkOptions;
  private tokenDigest: Buffer;
  private wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => (offered.has(INTERNAL_SUBPROTOCOL) ? INTERNAL_SUBPROTOCOL : false),
  });

  constructor(opts: GatewayLinkOptions) {
    this.opts = opts;
    this.tokenDigest = digest(opts.token);
  }

  /** The connected gateway's instance ID, if one is connected. */
  get gatewayId(): string | null {
    return this.link?.open ? this.id : null;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (requestPath(req) !== INTERNAL_PATH) {
      refuse(socket, 404, "Not Found");
      return;
    }

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !timingSafeEqual(digest(token), this.tokenDigest)) {
      log.warn("Refused an internal connection from {addr}: missing or wrong token", {
        addr: req.socket.remoteAddress,
      });
      refuse(socket, 401, "Unauthorized");
      return;
    }

    const gatewayId = String(req.headers["x-glade-gateway"] ?? "");
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, gatewayId));
  }

  private accept(ws: WebSocket, gatewayId: string): void {
    const old = this.link;
    const link: ToGateway = new Link(ws, { calls: this.opts.calls, notes: this.opts.notes });
    this.link = link;
    this.id = gatewayId || null;
    old?.close(1012, "another gateway connected");
    ws.on("close", () => {
      if (this.link === link) {
        log.warn("The gateway disconnected");
      }
    });
    log.info("The gateway {gatewayId} connected", { gatewayId });

    this.opts.hello().then(
      (hello) => link.note("hello", hello),
      (error) => {
        log.error("Couldn't greet the gateway: {error}", { error });
        link.close(1011, "the server couldn't list its leaves");
      },
    );
  }

  close(): void {
    this.link?.close(1001, "the server is stopping");
    this.wss.close();
  }

  async linked(leafId: string): Promise<boolean> {
    return this.ask("tunnel.linked", { leafId }, false);
  }

  async reconnect(leafId: string, waitMs: number): Promise<boolean> {
    return this.ask("tunnel.reconnect", { leafId, waitMs }, false);
  }

  dial(leafId: string, forMs: number): void {
    void this.ask("tunnel.dial", { leafId, forMs }, null);
  }

  async prepareStop(leafId: string, timeoutMs: number): Promise<boolean> {
    return this.ask("tunnel.prepareStop", { leafId, timeoutMs }, false);
  }

  drop(leafId: string): void {
    void this.ask("tunnel.drop", { leafId }, null);
  }

  /** Has the gateway make a session on the running leaf's Rex. */
  async createSession(leaf: LeafView, label?: string): Promise<{ sessionId: string; label: string }> {
    const link = this.link;
    if (!link?.open) {
      throw new Error("the gateway isn't connected");
    }
    return link.call("rex.createSession", label === undefined ? { leaf } : { leaf, label });
  }

  /** The IDs of the sessions the running leaf's Rex has. */
  async rexSessions(leaf: LeafView): Promise<string[]> {
    const link = this.link;
    if (!link?.open) {
      throw new Error("the gateway isn't connected");
    }
    return link.call("rex.sessions", { leaf });
  }

  leafState(leafId: string, state: ServerNotes["leaf.state"]["state"]): void {
    this.tell("leaf.state", { leafId, state });
  }

  sessionCreated(
    owner: string,
    session: { session_id: string; label: string },
    leafId: string,
    origin?: string,
  ): void {
    this.tell("session.created", { owner, session, leafId, ...(origin === undefined ? {} : { origin }) });
  }

  sessionDestroyed(owner: string, sessionId: string, leafId: string): void {
    this.tell("session.destroyed", { owner, sessionId, leafId });
  }

  keyOwner(fingerprint: string, owner: string): void {
    this.tell("key.owner", { fingerprint, owner });
  }

  keyChanged(fingerprint: string): void {
    this.tell("key.changed", { fingerprint });
  }

  private tell<K extends keyof ServerNotes & string>(method: K, params: ServerNotes[K]): void {
    if (this.link?.open) {
      this.link.note(method, params);
    }
  }

  /** A call to the gateway, or `fallback` when none is connected or it fails. */
  private async ask<K extends keyof ServerCalls & string>(
    method: K,
    params: ServerCalls[K]["params"],
    fallback: ServerCalls[K]["result"],
  ): Promise<ServerCalls[K]["result"]> {
    const link = this.link;
    if (!link?.open) {
      return fallback;
    }

    try {
      return await link.call(method, params);
    } catch (error) {
      log.warn("The gateway didn't answer {method}: {error}", { method, error });
      return fallback;
    }
  }
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function refuse(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
}
