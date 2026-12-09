import type { Size } from "@glade/providers";
import type { Owner } from "./services.ts";

/** Every event the core writes to the outbox (store table `events`), in the same transaction as the change. */
export interface EventMap {
  "leaf.created": LeafEventBase;
  "leaf.started": LeafEventBase;
  "leaf.stopped": LeafEventBase & { reason: "idle" | "user" | "operator" | "extension" | "reconciled" };
  /**
   * The leaf is gone: written after its provider's destroy succeeded, in the same transaction that
   * removes its record. Only an explicit destroy writes it; a leaf whose last session ends is only
   * stopped. Use it to clean up what an extension keeps per leaf, such as its own records of it.
   */
  "leaf.destroyed": LeafEventBase;
  "session.created": { owner: Owner; leafId: string; sessionId: string };
  "image.built": { imageId: string; owner: Owner | null; ok: boolean };
}
export interface LeafEventBase {
  owner: Owner;
  leafId: string;
  provider: string;
  size: Size;
}
export type EventName = keyof EventMap;
export interface GladeEvent<N extends EventName = EventName> {
  seq: number;
  type: N;
  at: string; // ISO timestamp
  data: EventMap[N];
}
