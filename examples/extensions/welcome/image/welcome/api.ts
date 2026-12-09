import { connect } from "node:net";
import type { ApiCall, ApiReply } from "./flow.ts";

/** The agent's socket for API calls from inside a leaf, as the `glade` command uses it. */
const CLI_SOCKET = "/run/glade/cli.sock";
const TIMEOUT_MS = 6 * 60_000;

/**
 * Calls the API through the leaf's agent: one JSON line, `{"t":"api","method","path","body"?}`,
 * and one JSON line back, `{"status","body"?,"error"?}` (docs/agent-protocol.md). No token: the
 * server names the caller from the agent's tunnel: this leaf, acting for the key that owns it.
 */
export function socketCaller(): ApiCall {
  return (method, apiPath, body) => {
    const request = { t: "api", method, path: apiPath, ...(body === undefined ? {} : { body }) };
    return new Promise<ApiReply>((resolve, reject) => {
      const socket = connect(CLI_SOCKET);
      let received = "";
      socket.setEncoding("utf8");
      socket.setTimeout(TIMEOUT_MS, () => {
        socket.destroy(new Error(`no reply from the agent in ${TIMEOUT_MS / 60_000} minutes`));
      });

      socket.on("connect", () => {
        socket.write(JSON.stringify(request) + "\n");
      });
      socket.on("data", (chunk: string) => {
        received += chunk;
        const end = received.indexOf("\n");
        if (end >= 0) {
          socket.end();
          resolve(parseReply(received.slice(0, end)));
        }
      });
      socket.on("error", reject);
      socket.on("close", () => {
        if (!received.includes("\n")) {
          reject(new Error("the agent closed the connection without a reply"));
        }
      });
    });
  };
}

function parseReply(line: string): ApiReply {
  const raw = JSON.parse(line) as { status?: unknown; body?: unknown; error?: unknown };
  const reply: ApiReply = { status: typeof raw.status === "number" ? raw.status : 0 };
  if (raw.body !== undefined && raw.body !== null) {
    reply.body = raw.body;
  }
  if (typeof raw.error === "string") {
    reply.error = raw.error;
  }
  return reply;
}
