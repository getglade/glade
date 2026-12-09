import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { Handle, ImageArtifact, Size } from "@glade/providers";
import * as schema from "./schema.ts";
import { events, images, leaves, sessions } from "./schema.ts";

export { schema };

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function writeEvent(
  tx: Tx,
  type: string,
  data: Record<string, unknown> & { leafId?: string; owner?: string | null },
): Promise<void> {
  await tx.insert(schema.events).values({
    type,
    leafId: data.leafId ?? null,
    owner: data.owner ?? null,
    data,
  });
}

export interface SessionRecord {
  sessionId: string;
  leafId: string;
  owner: string;
  label: string;
  /**
   * The ID the leaf's Rex gave the session: the session's own ID, unless it was made when its leaf
   * woke. Null while it waits for its leaf to wake.
   */
  rexSessionId: string | null;
  createdAt: string;
}

/** A session to record: made on its leaf (`rexSessionId` given) or waiting for it to wake. */
export type NewSession = Omit<SessionRecord, "createdAt" | "rexSessionId"> & {
  rexSessionId: string | null;
  createdAt?: string;
};

export type LeafState = "creating" | "starting" | "running" | "stopping" | "stopped" | "error";

export type StopReason = "idle" | "user" | "operator" | "extension" | "reconciled";

export interface LeafRecord {
  id: string;
  owner: string;
  name: string;
  provider: string;
  imageId: string;
  size: Size;
  handle: Handle | null;
  state: LeafState;
  rexSocket: string;
  tokenHash: string | null;
  gatewayId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImageRow {
  id: string;
  owner: string | null;
  name: string;
  source: string;
  status: "pending" | "building" | "ready" | "failed";
  artifacts: ImageArtifact[];
  /** The source's ENTRYPOINT then CMD, which sessions on the image run; null for a shell. */
  command: string[] | null;
  error: string | null;
  createdAt: string;
}

export class StateConflict extends Error {
  readonly leafId: string;
  readonly state: LeafState | undefined;
  constructor(leafId: string, state: LeafState | undefined, message?: string) {
    super(message ?? stateConflictMessage(leafId, state));
    this.leafId = leafId;
    this.state = state;
  }
}

function stateConflictMessage(leafId: string, state: LeafState | undefined): string {
  if (state) {
    return `leaf ${leafId} is ${state}`;
  }
  return `leaf ${leafId} doesn't exist`;
}

const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));

/** How many migrations this code expects to have been applied. */
function expectedMigrations(): number {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8"));
  return journal.entries.length;
}

export class Store {
  readonly db: NodePgDatabase<typeof schema>;
  private pool: pg.Pool;

  private constructor(pool: pg.Pool) {
    this.pool = pool;
    this.db = drizzle({ client: pool, schema });
  }

  /**
   * Connect to `url` (a postgres:// URL). With `migrate` (the default, for local use) pending
   * migrations are applied first. Without it the schema must already be current (`pnpm
   * db:migrate`), so the connection's role needs no rights to change it.
   */
  static async open(url: string, opts: { migrate?: boolean } = {}): Promise<Store> {
    const store = new Store(new pg.Pool({ connectionString: url, max: 10 }));
    try {
      if (opts.migrate ?? true) {
        await migrate(store.db, { migrationsFolder: MIGRATIONS });
      } else {
        await store.checkSchema();
      }
    } catch (error) {
      await store.close();
      throw error;
    }
    return store;
  }

  /** Apply pending migrations, as a role that can change the schema. Returns how many ran. */
  static async migrate(adminUrl: string): Promise<number> {
    const store = new Store(new pg.Pool({ connectionString: adminUrl, max: 1 }));
    try {
      const before = await store.appliedMigrations();
      await migrate(store.db, { migrationsFolder: MIGRATIONS });
      return (await store.appliedMigrations()) - before;
    } finally {
      await store.close();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  /** Throw unless every migration this code knows about has been applied. */
  private async checkSchema() {
    const want = expectedMigrations();
    const have = await this.appliedMigrations();
    if (have < want) {
      throw new Error(
        `the database schema is behind (${have} of ${want} migrations applied); run: pnpm db:migrate`,
      );
    }
  }

  private async appliedMigrations(): Promise<number> {
    try {
      const r = await this.db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
      return Number((r.rows[0] as { n: number }).n);
    } catch (error: any) {
      // No migrations table yet means nothing was applied; anything else (login, permissions) is real.
      const codes = [error?.cause?.code, error?.code];
      if (codes.some((c) => c === "42P01" || c === "3F000")) {
        return 0;
      }
      throw error;
    }
  }

  async insertLeaf(input: {
    id: string;
    owner: string;
    name: string;
    provider: string;
    imageId: string;
    size: Size;
    rexSocket: string;
  }): Promise<LeafRecord> {
    const now = new Date();
    const [row] = await this.db
      .insert(leaves)
      .values({ ...input, state: "creating", createdAt: now, updatedAt: now })
      .onConflictDoNothing()
      .returning();
    if (!row) {
      throw new StateConflict(input.id, undefined, `there's already a leaf named "${input.name}"`);
    }
    return toLeaf(row);
  }

  leafCreated(id: string, handle: Handle, size: Size): Promise<LeafRecord> {
    return this.transition(id, ["creating"], { state: "stopped", handle, size, error: null }, (l) => ({
      type: "leaf.created",
      data: base(l),
    }));
  }

  /** Its image didn't build, or the provider couldn't make it: kept, with why, for its owner to see. */
  async leafCreateFailed(id: string, error: string): Promise<LeafRecord | undefined> {
    const [row] = await this.db
      .update(leaves)
      .set({ state: "error", error: error.slice(0, 4000), updatedAt: new Date() })
      .where(and(eq(leaves.id, id), eq(leaves.state, "creating")))
      .returning();
    return row ? toLeaf(row) : undefined;
  }

  leafStarting(id: string, tokenHash: string, gatewayId: string | null): Promise<LeafRecord> {
    return this.transition(id, ["stopped", "error", "starting", "running"], {
      state: "starting",
      tokenHash,
      gatewayId,
      error: null,
    });
  }

  leafRunning(id: string): Promise<LeafRecord> {
    return this.transition(id, ["starting", "running"], { state: "running" }, (l, prev) => {
      if (prev === "running") {
        return undefined;
      }
      return { type: "leaf.started", data: base(l) };
    });
  }

  leafStopping(id: string): Promise<LeafRecord> {
    return this.transition(id, ["starting", "running", "stopping"], { state: "stopping" });
  }

  leafStopped(id: string, reason: StopReason, error?: string): Promise<LeafRecord> {
    return this.db.transaction(async (tx) => {
      const [last] = await tx
        .select({ type: events.type })
        .from(events)
        .where(and(eq(events.leafId, id), inArray(events.type, ["leaf.started", "leaf.stopped"])))
        .orderBy(desc(events.seq))
        .limit(1);

      return this.transition(
        id,
        ["starting", "running", "stopping", "stopped", "error"],
        { state: "stopped", tokenHash: null, gatewayId: null, error: error ?? null },
        (l) => {
          if (last?.type !== "leaf.started") {
            return undefined;
          }
          return { type: "leaf.stopped", data: { ...base(l), reason } };
        },
        tx,
      );
    });
  }

  async leafDestroyed(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(leaves).where(eq(leaves.id, id)).for("update");
      if (!row) {
        return;
      }
      await tx.delete(sessions).where(eq(sessions.leafId, id));
      await tx.delete(leaves).where(eq(leaves.id, id));
      if (row.handle !== null) {
        await writeEvent(tx, "leaf.destroyed", base(toLeaf(row)));
      }
    });
  }

  async renameLeaf(id: string, name: string): Promise<LeafRecord | undefined> {
    try {
      const [row] = await this.db
        .update(leaves)
        .set({ name, updatedAt: new Date() })
        .where(eq(leaves.id, id))
        .returning();
      return row ? toLeaf(row) : undefined;
    } catch (error: any) {
      if ([error?.code, error?.cause?.code].includes("23505")) {
        throw new StateConflict(id, undefined, `there's already a leaf named "${name}"`);
      }
      throw error;
    }
  }

  async leaf(id: string): Promise<LeafRecord | undefined> {
    const [row] = await this.db.select().from(leaves).where(eq(leaves.id, id));
    return row ? toLeaf(row) : undefined;
  }

  async leavesOf(owner: string): Promise<LeafRecord[]> {
    const rows = await this.db
      .select()
      .from(leaves)
      .where(eq(leaves.owner, owner))
      .orderBy(asc(leaves.createdAt));
    return rows.map(toLeaf);
  }

  /** Every owner's leaves, newest first. */
  async allLeaves(): Promise<LeafRecord[]> {
    const rows = await this.db.select().from(leaves).orderBy(desc(leaves.createdAt));
    return rows.map(toLeaf);
  }

  async leavesIn(states: LeafState[]): Promise<LeafRecord[]> {
    const rows = await this.db
      .select()
      .from(leaves)
      .where(inArray(leaves.state, states))
      .orderBy(asc(leaves.createdAt));
    return rows.map(toLeaf);
  }

  async leafByToken(tokenHash: string): Promise<LeafRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(leaves)
      .where(and(eq(leaves.tokenHash, tokenHash), inArray(leaves.state, ["starting", "running"])));
    return row ? toLeaf(row) : undefined;
  }

  private async transition(
    id: string,
    from: LeafState[],
    set: Partial<typeof leaves.$inferInsert>,
    event?: (l: LeafRecord, prev: LeafState) => { type: string; data: Record<string, unknown> } | undefined,
    outer?: Tx,
  ): Promise<LeafRecord> {
    const run = async (tx: Tx) => {
      const [cur] = await tx
        .select({ state: leaves.state })
        .from(leaves)
        .where(eq(leaves.id, id))
        .for("update");
      if (!cur || !from.includes(cur.state as LeafState)) {
        throw new StateConflict(id, cur?.state as LeafState | undefined);
      }

      const [row] = await tx
        .update(leaves)
        .set({ ...set, updatedAt: new Date() })
        .where(eq(leaves.id, id))
        .returning();
      const leaf = toLeaf(row!);

      const e = event?.(leaf, cur.state as LeafState);
      if (e) {
        await writeEvent(tx, e.type, e.data);
      }
      return leaf;
    };
    return outer ? run(outer) : this.db.transaction(run);
  }

  async image(id: string): Promise<ImageRow | undefined> {
    const [row] = await this.db.select().from(images).where(eq(images.id, id));
    if (!row) {
      return undefined;
    }
    return {
      id: row.id,
      owner: row.owner,
      name: row.name,
      source: row.source,
      status: row.status as ImageRow["status"],
      artifacts: row.artifacts as ImageArtifact[],
      command: row.command ?? null,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
    };
  }

  // ---- sessions ----

  async putSession(s: NewSession): Promise<void> {
    const row = {
      sessionId: s.sessionId,
      leafId: s.leafId,
      owner: s.owner,
      label: s.label,
      rexSessionId: s.rexSessionId,
      createdAt: s.createdAt ? new Date(s.createdAt) : new Date(),
    };
    await this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(sessions)
        .values(row)
        .onConflictDoNothing()
        .returning({ id: sessions.sessionId });
      if (!inserted.length) {
        await tx.update(sessions).set(row).where(eq(sessions.sessionId, s.sessionId));
        return;
      }

      const [leaf] = await tx.select().from(leaves).where(eq(leaves.id, s.leafId));
      if (!leaf) {
        throw new StateConflict(s.leafId, undefined);
      }
      const created = { owner: leaf.owner, leafId: s.leafId, sessionId: s.sessionId };
      await writeEvent(tx, "session.created", created);
    });
  }

  /** A waiting session was made on its leaf, which gave it `rexSessionId` and `label`. */
  async sessionMade(sessionId: string, rexSessionId: string, label: string): Promise<void> {
    await this.db.update(sessions).set({ rexSessionId, label }).where(eq(sessions.sessionId, sessionId));
  }

  async setSessionLabel(sessionId: string, label: string): Promise<void> {
    await this.db.update(sessions).set({ label }).where(eq(sessions.sessionId, sessionId));
  }

  async removeSession(id: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.sessionId, id));
  }

  async session(id: string): Promise<SessionRecord | undefined> {
    const [row] = await this.db.select().from(sessions).where(eq(sessions.sessionId, id));
    return row ? toSession(row) : undefined;
  }

  async sessionsOf(owner: string): Promise<SessionRecord[]> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.owner, owner))
      .orderBy(asc(sessions.createdAt));
    return rows.map(toSession);
  }

  async sessionsOn(leafId: string): Promise<SessionRecord[]> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.leafId, leafId))
      .orderBy(asc(sessions.createdAt));
    return rows.map(toSession);
  }
}

function base(l: LeafRecord) {
  return { owner: l.owner, leafId: l.id, provider: l.provider, size: l.size };
}

function toLeaf(row: typeof leaves.$inferSelect): LeafRecord {
  return {
    id: row.id,
    owner: row.owner,
    name: row.name,
    provider: row.provider,
    imageId: row.imageId,
    size: row.size as Size,
    handle: (row.handle as Handle | null) ?? null,
    state: row.state as LeafState,
    rexSocket: row.rexSocket,
    tokenHash: row.tokenHash,
    gatewayId: row.gatewayId,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSession(row: typeof sessions.$inferSelect): SessionRecord {
  return {
    sessionId: row.sessionId,
    leafId: row.leafId,
    owner: row.owner,
    label: row.label,
    rexSessionId: row.rexSessionId,
    createdAt: row.createdAt.toISOString(),
  };
}
