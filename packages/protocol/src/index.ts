/**
 * rex.control.v1: message shapes and a small client.
 * Reference: any Rex server's GET /llms.txt, and GET /api/help for each method's JSON Schema.
 */
import WebSocket from "ws";

export const CONTROL_SUBPROTOCOL = "rex.control.v1";

export interface ClientInfo {
  kind?: string;
  platform?: string;
  name?: string;
  version?: string;
  label?: string;
}

export interface Hello {
  type: "hello";
  api_revision?: number;
  api_min_revision?: number;
  reconnect_token?: string;
  client?: ClientInfo | null;
}

export interface RexError {
  code: string;
  message: string;
  status: number;
}

export interface Request {
  type: "request";
  id: string;
  method: string;
  payload?: unknown;
}

export interface Response {
  type: "response";
  id: string;
  seq: number;
  payload?: any;
  error?: RexError;
}

export interface Event {
  type: "event";
  seq: number;
  /** { type: event name, payload: fields }, or a session_event wrapping one. */
  payload: any;
}

export const rexError = (code: string, message: string, status: number): RexError => {
  return { code, message, status };
};

export class RexClient {
  clientId = "";
  onEvent: (ev: Event) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};
  private ws: WebSocket;
  private pending = new Map<string, (r: Response) => void>();
  private nextId = 0;

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static connect(
    to: string | WebSocket,
    hello: { api_revision: number; client?: ClientInfo | null },
  ): Promise<RexClient> {
    return new Promise((resolve, reject) => {
      const ws = typeof to === "string" ? new WebSocket(to, [CONTROL_SUBPROTOCOL]) : to;
      const c = new RexClient(ws);
      let welcomed = false;

      const sayHello = () => {
        const msg: Hello = {
          type: "hello",
          api_revision: hello.api_revision,
          api_min_revision: hello.api_revision,
        };
        if (hello.client) {
          msg.client = hello.client;
        }
        ws.send(JSON.stringify(msg));
      };
      if (ws.readyState === WebSocket.OPEN) {
        sayHello();
      } else {
        ws.on("open", sayHello);
      }

      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (!welcomed) {
          if (msg.type !== "welcome") {
            reject(new Error(`expected welcome, got ${msg.type}`));
            return;
          }
          welcomed = true;
          c.clientId = msg.client?.id ?? "";
          resolve(c);
          return;
        }
        if (msg.type === "response") {
          const cb = c.pending.get(msg.id);
          c.pending.delete(msg.id);
          cb?.(msg);
        } else if (msg.type === "event") {
          c.onEvent(msg);
        }
      });

      ws.on("error", (e) => {
        if (!welcomed) {
          reject(e);
        }
      });

      ws.on("close", (code, reason) => {
        for (const cb of c.pending.values()) {
          cb({
            type: "response",
            id: "",
            seq: 0,
            error: rexError("conflict", "connection to machine closed", 409),
          });
        }
        c.pending.clear();
        if (welcomed) {
          c.onClose(code, String(reason));
        } else {
          reject(new Error(`closed before welcome (${code} ${reason})`));
        }
      });
    });
  }

  request(method: string, payload?: unknown): Promise<Response> {
    const id = `gw-${this.nextId++}`;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      const msg: Request = { type: "request", id, method };
      if (payload !== undefined) {
        msg.payload = payload;
      }
      this.ws.send(JSON.stringify(msg));
    });
  }

  close() {
    this.ws.close(1000);
  }
}

/** Replace every string value found in `map`, deeply. Used to rewrite IDs between connections. */
export function replaceStrings(v: unknown, map: Map<string, string>): unknown {
  if (typeof v === "string") {
    return map.get(v) ?? v;
  }
  if (Array.isArray(v)) {
    return v.map((x) => replaceStrings(x, map));
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = replaceStrings(x, map);
    }
    return out;
  }
  return v;
}
