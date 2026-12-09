import http from "node:http";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { getLogger } from "@glade/log";
import { CONTROL_SUBPROTOCOL } from "@glade/protocol";
import {
  LinkFailure,
  type Caller,
  type CallHandlers,
  type LeafState,
  type LeafView,
  type NoteHandlers,
  type ServerCalls,
  type ServerNotes,
} from "@glade/protocol/internal";
import type { Providers } from "@glade/providers";
import { Clients } from "./clients.ts";
import { LeafConnector } from "./connector.ts";
import { ControlSession } from "./control-session.ts";
import { Idle, type IdleOptions } from "./idle.ts";
import { requestPath } from "./request-path.ts";
import { ServerLink } from "./server-link.ts";
import { createOnRex, sessionsOnRex } from "./sessions.ts";
import { socketLike } from "./streams.ts";
import { Tickets } from "./tickets.ts";
import { DEFAULT_AGENT_SETTINGS, Tunnels, type AgentSettings } from "./tunnel.ts";
import { callerOf, type Identity, type ServerInfo } from "./types.ts";

const log = getLogger("gateway");

type CarriesIdentity = { identity?: Identity };

/** A WebSocket close reason is at most 123 bytes (RFC 6455, 5.5: a control frame's payload is ≤ 125, 2 for the code). */
const CLOSE_REASON_BYTES = 123;
const TROUBLE = "Glade is having trouble right now";

export interface GatewayOptions {
  /** Loaded with the channel verb only: the server runs the providers' lifecycle. */
  providers: Providers;
  server: ServerInfo;
  /** The server's internal API and the shared token. */
  internal: { url: string; token: string };
  idle: IdleOptions;
  agentListen: { host: string; port: number };
  /** How often leaves' agents report activity. */
  agent?: Partial<Pick<AgentSettings, "activityIntervalS">>;
  /** Optional: receives every control message, for debugging. */
  record?: (entry: Record<string, unknown>) => void;
}

/**
 * The gateway: the data plane. It holds the SSH side, Rex clients' control sessions, the data
 * relay and the leaves' agent tunnels, and asks the server, over the internal API, everything
 * else: who a key is, which sessions it has, to wake or stop a leaf. It loads no extensions and has
 * no database.
 */
export class Gateway {
  readonly providers: Providers;
  readonly server: ServerInfo;
  readonly record: (entry: Record<string, unknown>) => void;
  readonly link: ServerLink;
  readonly tickets = new Tickets();
  readonly clients = new Clients();
  readonly idle: Idle;
  readonly tunnels: Tunnels;
  readonly connector: LeafConnector;
  private states = new EventEmitter();
  private dialing = new Set<string>();
  private resumeTokens = new Map<string, { leafId: string; fingerprint: string }>();
  private opts: GatewayOptions;
  private http = http.createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not served here" }));
  });
  private agentHttp = http.createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not served here" } }));
  });
  private controlWss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => (offered.has(CONTROL_SUBPROTOCOL) ? CONTROL_SUBPROTOCOL : false),
  });
  private dataWss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => [...offered][0] ?? false,
  });
  private connections = 0;

  constructor(opts: GatewayOptions) {
    this.opts = opts;
    this.providers = opts.providers;
    this.server = opts.server;
    this.record = opts.record ?? (() => {});
    this.states.setMaxListeners(0);
    this.link = new ServerLink({
      url: opts.internal.url,
      token: opts.internal.token,
      gatewayId: opts.server.instanceId,
      calls: this.serverCalls(),
      notes: this.serverNotes(),
    });
    this.idle = new Idle((leafId) => this.link.call("leaves.stop", { leafId, reason: "idle" }), opts.idle);
    this.tunnels = new Tunnels({
      link: this.link,
      settings: { ...DEFAULT_AGENT_SETTINGS, ...opts.agent },
      events: { activity: (id, m) => this.idle.activity(id, m) },
    });
    this.connector = new LeafConnector({ link: this.link, tunnels: this.tunnels, providers: this.providers });

    this.http.on("upgrade", (req, socket, head) => {
      ignoreResets(socket);
      this.upgrade(req, socket as Duplex, head);
    });
    this.agentHttp.on("upgrade", (req, socket, head) => {
      ignoreResets(socket);
      const handled = this.tunnels.handleUpgrade(req, socket as Duplex, head);
      if (!handled) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
      }
    });
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      this.agentHttp.once("error", reject);
      this.agentHttp.listen(this.opts.agentListen.port, this.opts.agentListen.host, () => resolve());
    });
    this.link.start();
  }

  async close() {
    this.link.close();
    this.idle.close();
    this.tunnels.close();
    this.controlWss.close();
    this.dataWss.close();
    this.agentHttp.closeAllConnections();
    await new Promise((r) => this.agentHttp.close(r));
  }

  /** Hand the gateway one authenticated stream, such as an SSH channel. */
  acceptStream(stream: Duplex, identity: Identity) {
    (stream as Duplex & CarriesIdentity).identity = identity;
    this.http.emit("connection", socketLike(stream));
  }

  /** How many sessions the caller has. A caller the server refuses has none: its connect says why. */
  private async sessionCount(caller: Caller): Promise<number> {
    try {
      const sessions = await this.link.call("sessions.list", { caller });
      return sessions.length;
    } catch (error) {
      const refused = error instanceof LinkFailure && (error.status === 401 || error.status === 403);
      if (refused) {
        return 0;
      }
      throw error;
    }
  }

  /** The status of the one Rex server clients believe they talk to. */
  async serverStatus(caller: Caller) {
    const sessionCount = await this.sessionCount(caller);
    return {
      pid: process.pid,
      instance_id: this.server.instanceId,
      host_id: this.server.hostId,
      started_at: this.server.startedAt,
      exit_empty: false,
      session_count: sessionCount,
      tailscale: { state: "disabled", allow_tailnet_members: false },
      api_revision: this.server.apiRevision,
      config: { generation: 1, hash: createHash("sha256").update("glade").digest("hex") },
      listeners: [
        {
          endpoint: `unix://${this.server.virtualSocketPath}`,
          addresses: [this.server.virtualSocketPath],
          transport: "unix",
          admission: "peer_credentials",
          primary: true,
        },
      ],
    };
  }

  /** The leaf's state as the server has it; undefined for a leaf it doesn't have. */
  async leafState(leafId: string): Promise<LeafState | undefined> {
    return (await this.link.call("leaves.get", { leafId }))?.state;
  }

  /** Whether the leaf is running within `timeoutMs`. */
  whenRunning(leafId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.states.off("state", onState);
        resolve(ok);
      };
      const onState = (id: string, state: string) => {
        if (id === leafId && state === "running") {
          done(true);
        }
      };
      const timer = setTimeout(() => done(false), timeoutMs);

      this.states.on("state", onState);
      this.leafState(leafId).then(
        (state) => {
          if (state === "running") {
            done(true);
          }
        },
        () => {},
      );
    });
  }

  private serverCalls(): CallHandlers<ServerCalls> {
    return {
      "tunnel.linked": async ({ leafId }) => this.tunnels.has(leafId),
      "tunnel.reconnect": async ({ leafId, waitMs }) => {
        if (this.tunnels.has(leafId)) {
          return true;
        }
        const leaf = await this.link.call("leaves.get", { leafId });
        if (leaf && this.isStdio(leaf)) {
          await this.tunnels.attachStdio(leaf, this.connector.provider(leaf)).catch(() => {});
        }
        return this.tunnels.waitForLink(leafId, waitMs);
      },
      "tunnel.dial": async ({ leafId, forMs }) => {
        const leaf = await this.link.call("leaves.get", { leafId });
        if (leaf && this.isStdio(leaf)) {
          this.dialStdio(leaf, Date.now() + forMs);
        }
        return null;
      },
      "tunnel.prepareStop": ({ leafId, timeoutMs }) => this.tunnels.prepareStop(leafId, timeoutMs),
      "tunnel.drop": async ({ leafId }) => {
        this.dialing.delete(leafId);
        this.tunnels.drop(leafId);
        return null;
      },
      "rex.createSession": ({ leaf, label }) => createOnRex(this, leaf, label),
      "rex.sessions": ({ leaf }) => sessionsOnRex(this, leaf),
    };
  }

  private serverNotes(): NoteHandlers<ServerNotes> {
    return {
      hello: ({ running }) => {
        for (const leaf of running) {
          if (!this.idle.running(leaf.id)) {
            this.idle.started(leaf.id);
          }
          if (this.isStdio(leaf) && !this.tunnels.has(leaf.id)) {
            this.tunnels.attachStdio(leaf, this.connector.provider(leaf)).catch((error) => {
              log.warn("Couldn't reopen the tunnel to {leafId}: {error}", { leafId: leaf.id, error });
            });
          }
        }
      },
      "leaf.state": ({ leafId, state }) => {
        if (state === "running") {
          this.idle.started(leafId);
        } else if (state !== "starting" && state !== "creating") {
          this.idle.stopped(leafId);
        }
        this.states.emit("state", leafId, state);
      },
      "session.created": ({ owner, session, leafId, origin }) => {
        this.clients.sessionCreated(owner, session, leafId, origin);
      },
      "session.destroyed": ({ owner, sessionId, leafId }) => {
        this.clients.sessionDestroyed(owner, sessionId, leafId);
      },
      "key.owner": ({ fingerprint, owner }) => {
        this.clients.keyOwner(fingerprint, owner);
      },
      "key.changed": ({ fingerprint }) => {
        this.clients.keyChanged(fingerprint);
      },
    };
  }

  private isStdio(leaf: LeafView): boolean {
    const lp = this.providers.get(leaf.provider);
    return lp?.info.capabilities.channel === "stdio" && leaf.handle !== null;
  }

  /** Opens a starting leaf's stdio channel until its agent answers, it is dropped, or the deadline passes. */
  private dialStdio(leaf: LeafView, deadline: number) {
    this.dialing.add(leaf.id);
    const attempt = async (delay: number) => {
      const done = !this.dialing.has(leaf.id) || Date.now() > deadline || this.tunnels.has(leaf.id);
      if (done) {
        this.dialing.delete(leaf.id);
        return;
      }

      try {
        await this.tunnels.attachStdio(leaf, this.connector.provider(leaf));
      } catch (error) {
        log.debug("Tunnel to {leafId} not up yet: {error}", {
          leafId: leaf.id,
          error: String((error as Error).message),
        });
      }
      setTimeout(() => attempt(Math.min(delay * 2, 2_000)), delay).unref();
    };
    void attempt(100);
  }

  private upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const identity = (req.socket as typeof req.socket & CarriesIdentity).identity;
    if (!identity) {
      return socket.destroy();
    }

    const path = requestPath(req);
    if (path === undefined) {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    } else if (path === "/api/control") {
      this.controlUpgrade(req, socket, head, identity);
    } else if (path === "/api/data") {
      this.dataWss.handleUpgrade(req, socket, head, (ws) => this.dataConnection(ws, identity));
    } else {
      socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
    }
  }

  /**
   * The client's hello waits until the server has said who the key is and caller.connect has
   * settled: a refusal closes the connection before the welcome, which the rex CLI shows as
   * "server refused the connection: <reason>".
   */
  private controlUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, identity: Identity) {
    this.controlWss.handleUpgrade(req, socket, head, (ws) => {
      ignoreProtocolErrors(ws);
      const early: WebSocket.RawData[] = [];
      const hold = (data: WebSocket.RawData) => {
        early.push(data);
      };
      ws.on("message", hold);

      this.link.call("identify", { caller: callerOf(identity) }).then(
        (identified) => {
          ws.off("message", hold);
          if (ws.readyState !== WebSocket.OPEN) {
            return;
          }
          if ("refusal" in identified) {
            ws.close(1008, closeReason(identified.refusal));
            return;
          }
          const principal = { identity, owner: identified.owner };
          new ControlSession(ws, principal, this, this.connections++, early);
        },
        (error) => {
          log.error("Couldn't find out who {fingerprint} is: {error}", {
            fingerprint: identity.fingerprint,
            error,
          });
          ws.close(1011, TROUBLE);
        },
      );
    });
  }

  private dataConnection(ws: WebSocket, identity: Identity) {
    ignoreProtocolErrors(ws);
    let up: WebSocket | undefined;
    let leafId: string | undefined;
    let token: string | undefined;
    let closed = false;
    let release = () => {};
    const queue: [WebSocket.RawData, boolean][] = [];
    const reject = (reason: number) => {
      ws.send(Buffer.from([0x82, reason]));
      ws.close(1008, "data handshake rejected");
    };
    const asleep = async (id: string) => {
      const state = (await this.leafState(id)) ?? "stopped";
      return ["stopping", "stopped"].includes(state);
    };

    ws.on("message", (data, isBinary) => {
      if (up?.readyState === WebSocket.OPEN) {
        up.send(data, { binary: isBinary });
        return;
      }
      if (leafId || queue.length > 0 || !isBinary) {
        queue.push([data, isBinary]);
        return;
      }

      const first = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
      let handshake: Buffer;
      let resume = false;
      if (first[0] === 0x01 && first.length >= 17) {
        const t = this.tickets.redeem(first.subarray(1, 17).toString("base64url"), identity.fingerprint);
        if (!t) {
          return reject(0x01);
        }
        leafId = t.leafId;
        handshake = Buffer.concat([Buffer.from([0x01]), Buffer.from(t.upstreamTicket, "base64url")]);
      } else if (first[0] === 0x02 && first.length >= 25) {
        const r = this.resumeTokens.get(first.subarray(1, 17).toString("base64url"));
        if (!r || r.fingerprint !== identity.fingerprint) {
          return reject(0x01);
        }
        leafId = r.leafId;
        resume = true;
        handshake = first.subarray(0, 25);
      } else {
        return reject(0x05);
      }

      const id = leafId;
      this.idle.acquire(id);
      let released = false;
      release = () => {
        if (!released) {
          this.idle.release(id);
        }
        released = true;
      };

      this.openDataUpstream(id, resume, ws.protocol).then(
        (u) => {
          if (closed) {
            return u.close();
          }

          up = u;
          let welcomed = false;
          u.send(handshake);
          for (const [d, b] of queue.splice(0)) {
            u.send(d, { binary: b });
          }

          u.on("message", (d, b) => {
            if (!welcomed) {
              welcomed = true;
              const buf = Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]);
              if (buf[0] === 0x81 && buf.length >= 17) {
                if (token) {
                  this.resumeTokens.delete(token);
                }
                token = buf.subarray(1, 17).toString("base64url");
                this.resumeTokens.set(token, { leafId: id, fingerprint: identity.fingerprint });
              }
            }
            ws.send(d, { binary: b });
          });
          const closeClient = async (code: number, reason: string | Buffer) => {
            release();
            let sleeping = false;
            try {
              sleeping = await asleep(id);
            } catch (error) {
              log.debug("Couldn't read {leafId}'s state: {error}", { leafId: id, error });
            }
            if (sleeping) {
              ws.close(1013, "data reconnect required");
              return;
            }
            ws.close(code, reason);
          };
          u.on("close", (code, reason) => {
            void closeClient(code === 1005 || code === 1006 ? 1000 : code, reason);
          });
          u.on("error", () => {
            void closeClient(1011, "leaf data connection failed");
          });
        },
        (error) => {
          release();
          log.debug("Data stream to {leafId} failed: {error}", {
            leafId: id,
            error: String(error?.message ?? error),
          });
          if (resume) {
            return reject(0x01);
          }
          ws.close(1011, "leaf data connection failed");
        },
      );
    });

    ws.on("close", (code) => {
      closed = true;
      up?.close();
      release();
      // A clean close ends the stream; otherwise the client may resume it for a while.
      if (token && code === 1000) {
        this.resumeTokens.delete(token);
      } else if (token) {
        const t = token;
        const forget = () => {
          if (this.resumeTokens.get(t)?.leafId === leafId) {
            this.resumeTokens.delete(t);
          }
        };
        setTimeout(forget, 5 * 60_000).unref();
      }
    });
  }

  private async openDataUpstream(leafId: string, resume: boolean, protocol: string): Promise<WebSocket> {
    if (resume && (await this.leafState(leafId)) !== "running") {
      throw new Error("resume on a leaf that isn't running");
    }
    return this.connector.open(leafId, "/api/data", protocol ? [protocol] : []);
  }
}

/** The reason cut to what a close frame holds, at a character boundary. */
function closeReason(reason: string): string {
  let out = "";
  for (const ch of reason) {
    if (Buffer.byteLength(out + ch) > CLOSE_REASON_BYTES) {
      break;
    }
    out += ch;
  }
  return out;
}

/**
 * An upgrading socket has no error listener until ws takes it over, and an unhandled `error` (a
 * client resetting the connection mid-handshake) would end the process.
 */
function ignoreResets(socket: Duplex): void {
  socket.on("error", (error) => {
    log.debug("A connection failed during its upgrade: {error}", { error });
  });
}

/** ws emits `error` for a bad frame from the client, then closes the socket; unhandled, it would end the process. */
function ignoreProtocolErrors(ws: WebSocket): void {
  ws.on("error", (error) => {
    log.debug("A client WebSocket failed: {error}", { error });
  });
}
