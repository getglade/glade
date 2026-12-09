import { CONTROL_SUBPROTOCOL, RexClient, type ClientInfo } from "@glade/protocol";
import type { LeafConnector } from "./connector.ts";

export class Upstream {
  readonly leafId: string;
  readonly rex: RexClient;
  private seqMap: [number, number][] = [];

  private constructor(leafId: string, rex: RexClient) {
    this.leafId = leafId;
    this.rex = rex;
  }

  static async open(
    connector: LeafConnector,
    leafId: string,
    hello: { api_revision: number; client?: ClientInfo | null },
  ): Promise<Upstream> {
    const ws = await connector.open(leafId, "/api/control", [CONTROL_SUBPROTOCOL]);
    return new Upstream(leafId, await RexClient.connect(ws, hello));
  }

  noteEvent(leafSeq: number, clientSeq: number) {
    this.seqMap.push([leafSeq, clientSeq]);
    if (this.seqMap.length > 4096) {
      this.seqMap.splice(0, 2048);
    }
  }

  clientSeqFor(leafSeq: number): number {
    for (let i = this.seqMap.length - 1; i >= 0; i--) {
      const [leafEventSeq, clientEventSeq] = this.seqMap[i]!;
      if (leafEventSeq <= leafSeq) {
        return clientEventSeq;
      }
    }
    return 0;
  }
}
