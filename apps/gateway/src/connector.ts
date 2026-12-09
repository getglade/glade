import WebSocket from "ws";
import type { LeafView } from "@glade/protocol/internal";
import type { LoadedProvider, Providers } from "@glade/providers";
import type { ServerLink } from "./server-link.ts";
import { socketLike } from "./streams.ts";
import type { Tunnels } from "./tunnel.ts";

/**
 * Opens WebSockets to a leaf's Rex over its tunnel, asking the server to wake the leaf first.
 *
 * The WebSocket runs over a tunnel stream: ws hands its options to http.request, whose
 * `createConnection` option supplies the socket for the request (ws only defaults it when unset:
 * ws 8.23.1 lib/websocket.js, `opts.createConnection = opts.createConnection || …`).
 */
export class LeafConnector {
  private link: ServerLink;
  private tunnels: Tunnels;
  private providers: Providers;

  constructor(opts: { link: ServerLink; tunnels: Tunnels; providers: Providers }) {
    this.link = opts.link;
    this.tunnels = opts.tunnels;
    this.providers = opts.providers;
  }

  async open(leafId: string, path: string, protocols: string[] = []): Promise<WebSocket> {
    const linked = this.tunnels.has(leafId);
    const leaf = await this.link.call("leaves.wake", { leafId, linked });
    return this.openAwake(leaf, path, protocols);
  }

  /** Like open, on a leaf the caller knows is awake: it doesn't wake it. */
  async openAwake(leaf: LeafView, path: string, protocols: string[] = []): Promise<WebSocket> {
    const stream = socketLike(await this.tunnels.openStream(leaf, this.provider(leaf)));

    const ws = new WebSocket(`ws://leaf${path}`, protocols, {
      createConnection: () => stream,
      finishRequest: (request) => {
        request.once("socket", () => stream.resume());
        request.end();
      },
      perMessageDeflate: false,
    });
    ws.once("close", () => stream.destroy());

    return opened(ws).catch((e) => {
      stream.destroy();
      throw e;
    });
  }

  provider(leaf: LeafView): LoadedProvider {
    const lp = this.providers.get(leaf.provider);
    if (!lp) {
      throw new Error(`Provider "${leaf.provider}" isn't configured on this gateway.`);
    }
    return lp;
  }
}

function opened(ws: WebSocket): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      ws.off("error", reject);
      resolve(ws);
    });
    ws.once("error", reject);
  });
}
