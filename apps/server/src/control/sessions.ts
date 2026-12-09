import { randomBytes, randomUUID } from "node:crypto";
import type { Principal, SessionInfo } from "@glade/core";
import { getLogger } from "@glade/log";
import type { LeafRecord, NewSession, SessionRecord } from "../store/index.ts";
import type { Control } from "./control.ts";
import { sessionInfo } from "./leaves.ts";

const log = getLogger("sessions");

/**
 * The store's sessions. A session is made on its leaf's Rex by the gateway, which holds the leaf's
 * tunnel; the server records it and tells the gateway's clients.
 */
export class Sessions {
  private control: Control;

  constructor(control: Control) {
    this.control = control;
  }

  /** The leaf a new session from a Rex client goes on: a new one, started, for each session. */
  async leafFor(caller: Principal, label?: string): Promise<LeafRecord> {
    return this.createLeaf(caller, label);
  }

  private async createLeaf(caller: Principal, label?: string): Promise<LeafRecord> {
    const t0 = performance.now();
    const name = await this.freeName(caller, label);
    const created = await this.control.leaves.create(caller, { name });
    try {
      await this.control.leaves.start(caller, created.id);
    } catch (e) {
      await this.control.leaves.destroyLeaf(created.id).catch(() => {});
      throw e;
    }

    const ms = Math.round(performance.now() - t0);
    log.info("Leaf {leafId} ({name}) ready in {ms}ms", {
      leafId: created.id,
      name,
      owner: created.owner,
      ms,
    });
    return (await this.control.store.leaf(created.id))!;
  }

  /** A session made on the leaf's Rex now: the leaf is running and its agent connected. */
  async createSessionOn(leaf: LeafRecord, label?: string): Promise<SessionInfo> {
    const t0 = performance.now();
    const view = await this.control.leafView(leaf);
    const made = await this.control.link.createSession(view, label);

    const rec = {
      sessionId: made.sessionId,
      rexSessionId: made.sessionId,
      leafId: leaf.id,
      owner: leaf.owner,
      label: made.label,
    };
    await this.recordSession(rec);
    const ms = Math.round(performance.now() - t0);
    log
      .with({ owner: leaf.owner })
      .info("Session {label} on {leafId} ready in {ms}ms", { label: made.label, leafId: leaf.id, ms });

    return sessionInfo((await this.control.store.session(made.sessionId))!);
  }

  /** A session recorded for a leaf that is asleep: its Rex makes it when the leaf next starts (makeMissing). */
  async recordWaiting(leaf: LeafRecord, label?: string): Promise<SessionInfo> {
    const sessionId = `session:${randomUUID()}`;
    const rec = {
      sessionId,
      rexSessionId: null,
      leafId: leaf.id,
      owner: leaf.owner,
      label: label ?? "",
    };
    await this.recordSession(rec);
    return sessionInfo((await this.control.store.session(sessionId))!);
  }

  /**
   * Makes the leaf's recorded sessions its Rex doesn't have: the leaf has just started. Those are
   * the sessions that waited for it to wake, and the ones its Rex lost because the leaf's compute
   * died before Rex saved them.
   */
  async makeMissing(leaf: LeafRecord): Promise<void> {
    const recorded = await this.control.store.sessionsOn(leaf.id);
    if (recorded.length === 0) {
      return;
    }

    const view = await this.control.leafView(leaf);
    const made = recorded.filter((s) => s.rexSessionId !== null);
    const onRex = made.length === 0 ? [] : await this.control.link.rexSessions(view);
    const missing = recorded.filter((s) => s.rexSessionId === null || !onRex.includes(s.rexSessionId));

    for (const s of missing) {
      const t0 = performance.now();
      const made = await this.control.link.createSession(view, s.label || undefined);
      await this.control.store.sessionMade(s.sessionId, made.sessionId, made.label);

      const ms = Math.round(performance.now() - t0);
      log.with({ owner: leaf.owner }).info("Session {label} made on {leafId} in {ms}ms", {
        label: made.label,
        leafId: leaf.id,
        sessionId: s.sessionId,
        ms,
      });
    }
  }

  /** Records a session and tells the gateway's clients of its owner, but `origin`, the client that made it. */
  async recordSession(rec: NewSession, origin?: string): Promise<void> {
    await this.control.store.putSession(rec);
    const session = { session_id: rec.sessionId, label: rec.label };
    this.control.link.sessionCreated(rec.owner, session, rec.leafId, origin);
    log.with({ owner: rec.owner }).info("Session {label} created on {leafId}", {
      label: rec.label,
      leafId: rec.leafId,
      sessionId: rec.sessionId,
    });
  }

  /** The session on `leafId` is gone; `emptiedLeaf` when the leaf has none left. */
  async retireSession(leafId: string, sessionId: string): Promise<{ emptiedLeaf?: string }> {
    const rec = await this.control.store.session(sessionId);
    if (!rec || rec.leafId !== leafId) {
      return {};
    }

    await this.control.store.removeSession(sessionId);
    log.info("Session {label} on {leafId} ended", {
      label: rec.label,
      leafId: rec.leafId,
      sessionId,
      owner: rec.owner,
    });
    this.control.link.sessionDestroyed(rec.owner, sessionId, rec.leafId);

    if ((await this.control.store.sessionsOn(rec.leafId)).length > 0) {
      return {};
    }
    return { emptiedLeaf: rec.leafId };
  }

  /** Tells the gateway's clients about sessions that are gone with their leaf. */
  gone(sessions: SessionRecord[]): void {
    for (const s of sessions) {
      this.control.link.sessionDestroyed(s.owner, s.sessionId, s.leafId);
    }
  }

  private async freeName(caller: Principal, label?: string): Promise<string> {
    const base = label
      ?.trim()
      .replace(/[^A-Za-z0-9 ._-]/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "")
      .slice(0, 56);
    if (!base) {
      return `leaf-${randomBytes(3).toString("hex")}`;
    }

    const leaves = await this.control.leaves.list(caller);
    const taken = new Set(leaves.map((l) => l.name));
    if (!taken.has(base)) {
      return base;
    }
    for (let n = 2; ; n++) {
      if (!taken.has(`${base}-${n}`)) {
        return `${base}-${n}`;
      }
    }
  }
}
