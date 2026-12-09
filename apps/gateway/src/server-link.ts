import WebSocket from "ws";
import { getLogger } from "@glade/log";
import {
  INTERNAL_PATH,
  INTERNAL_SUBPROTOCOL,
  Link,
  LinkFailure,
  type CallHandlers,
  type GatewayCalls,
  type GatewayNotes,
  type NoteHandlers,
  type ServerCalls,
  type ServerNotes,
} from "@glade/protocol/internal";

const log = getLogger("internal");

type ToServer = Link<GatewayCalls, GatewayNotes, ServerCalls, ServerNotes>;

/** How long a call waits for the server to be reachable before it fails. */
const WAIT_FOR_SERVER_MS = 15_000;
const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 5_000;

export interface ServerLinkOptions {
  /** The server's internal API, such as http://127.0.0.1:8724. */
  url: string;
  token: string;
  gatewayId: string;
  calls: CallHandlers<ServerCalls>;
  notes: NoteHandlers<ServerNotes>;
}

/**
 * The gateway's end of the internal API: it keeps a connection to the server open, reconnecting
 * with backoff, and its calls wait a while for one when there is none.
 */
export class ServerLink {
  private opts: ServerLinkOptions;
  private link: ToServer | undefined;
  private waiters = new Set<() => void>();
  private retryMs = RETRY_MIN_MS;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(opts: ServerLinkOptions) {
    this.opts = opts;
  }

  start(): void {
    this.connect();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.link?.close(1001, "the gateway is stopping");
  }

  async call<K extends keyof GatewayCalls & string>(
    method: K,
    params: GatewayCalls[K]["params"],
  ): Promise<GatewayCalls[K]["result"]> {
    const link = await this.ready();
    return link.call(method, params);
  }

  note<K extends keyof GatewayNotes & string>(method: K, params: GatewayNotes[K]): void {
    if (this.link?.open) {
      this.link.note(method, params);
      return;
    }
    log.warn("Dropped {method}: the server isn't connected", { method });
  }

  private async ready(): Promise<ToServer> {
    if (this.link?.open) {
      return this.link;
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        reject(new LinkFailure(503, "unavailable", "the server isn't reachable"));
      }, WAIT_FOR_SERVER_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.add(done);
    });
    return this.ready();
  }

  private connect(): void {
    if (this.closed) {
      return;
    }

    const url = this.opts.url.replace(/^http/, "ws") + INTERNAL_PATH;
    const headers = { authorization: `Bearer ${this.opts.token}`, "x-glade-gateway": this.opts.gatewayId };
    const ws = new WebSocket(url, [INTERNAL_SUBPROTOCOL], { headers, perMessageDeflate: false });

    ws.once("unexpected-response", (_req, res) => {
      log.error(
        "The server refused the gateway's connection ({status}): check internal.token on both sides",
        {
          status: res.statusCode,
        },
      );
      ws.terminate();
    });
    ws.once("open", () => {
      this.retryMs = RETRY_MIN_MS;
      this.link = new Link(ws, { calls: this.opts.calls, notes: this.opts.notes });
      log.info("Connected to the server at {url}", { url: this.opts.url });
      for (const wake of [...this.waiters]) {
        this.waiters.delete(wake);
        wake();
      }
    });
    ws.once("close", () => {
      if (this.link) {
        log.warn("Lost the connection to the server; reconnecting");
      }
      this.link = undefined;
      this.retry();
    });
    ws.on("error", (error) => {
      log.debug("Server connection error: {error}", { error: String(error.message) });
    });
  }

  private retry(): void {
    if (this.closed) {
      return;
    }
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    this.timer = setTimeout(() => this.connect(), delay);
    this.timer.unref();
  }
}
