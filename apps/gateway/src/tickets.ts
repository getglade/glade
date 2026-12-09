import { randomBytes } from "node:crypto";

export interface Ticket {
  leafId: string;
  upstreamTicket: string;
  fingerprint: string;
  expiresAt: number;
}

export class Tickets {
  private map = new Map<string, Ticket>();

  issue(leafId: string, fingerprint: string, upstreamTicket: string, expiresInMs: number): string {
    this.sweep();
    const ours = randomBytes(16).toString("base64url");
    this.map.set(ours, { leafId, upstreamTicket, fingerprint, expiresAt: Date.now() + expiresInMs });
    return ours;
  }

  /** Single use, like Rex's own tickets. */
  redeem(ours: string, fingerprint: string): Ticket | undefined {
    const t = this.map.get(ours);
    this.map.delete(ours);
    if (!t || t.fingerprint !== fingerprint || t.expiresAt < Date.now()) {
      return undefined;
    }
    return t;
  }

  private sweep() {
    const now = Date.now();
    for (const [k, t] of this.map) {
      if (t.expiresAt < now) {
        this.map.delete(k);
      }
    }
  }
}
