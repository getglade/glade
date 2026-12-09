import type http from "node:http";

/**
 * The path of a request's target, or undefined when the URL parser rejects it. Node's HTTP parser
 * accepts targets such as `//` that `new URL()` throws on, so parse here, never inline.
 */
export function requestPath(req: http.IncomingMessage): string | undefined {
  try {
    return new URL(req.url ?? "/", "http://x").pathname;
  } catch {
    return undefined;
  }
}
