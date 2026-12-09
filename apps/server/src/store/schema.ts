import { bigint, bigserial, index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();

export const leaves = pgTable(
  "leaves",
  {
    id: text().primaryKey(),
    /** Who the leaf belongs to: for a Rex client, its SSH key's fingerprint. */
    owner: text().notNull(),
    name: text().notNull(),
    provider: text().notNull(),
    imageId: text("image_id").notNull(),
    size: jsonb().notNull(),
    handle: jsonb(),
    state: text().notNull(),
    rexSocket: text("rex_socket").notNull(),
    tokenHash: text("token_hash"),
    gatewayId: text("gateway_id"),
    error: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("leaves_owner_name").on(t.owner, t.name), index("leaves_state").on(t.state)],
);

export const sessions = pgTable(
  "sessions",
  {
    sessionId: text("session_id").primaryKey(),
    leafId: text("leaf_id").notNull(),
    /** The leaf's owner. */
    owner: text().notNull(),
    label: text().notNull(),
    /**
     * The ID the leaf's Rex gave the session. Null while the session waits for its leaf to wake:
     * recorded while the leaf was asleep, it is made on the leaf when the leaf next starts.
     */
    rexSessionId: text("rex_session_id"),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_owner").on(t.owner), index("sessions_leaf").on(t.leafId)],
);

export const images = pgTable(
  "images",
  {
    id: text().primaryKey(),
    /** Whose image it is; null for the operator's. */
    owner: text(),
    name: text().notNull(),
    source: text().notNull(),
    status: text().notNull(),
    artifacts: jsonb().notNull().default([]),
    /**
     * The source's ENTRYPOINT then CMD, which every session on the image runs; null when the source
     * sets neither, and sessions get a shell.
     */
    command: jsonb().$type<string[]>(),
    /**
     * The source's image ID when the core built it for a reference a leaf named (leaves.create with
     * `image`): later leaves naming that reference reuse the build while the ID is the same.
     */
    digest: text(),
    error: text(),
    createdAt: createdAt(),
  },
  (t) => [index("images_owner").on(t.owner), index("images_source_digest").on(t.source, t.digest)],
);

export const events = pgTable(
  "events",
  {
    seq: bigserial({ mode: "number" }).primaryKey(),
    type: text().notNull(),
    leafId: text("leaf_id"),
    owner: text(),
    data: jsonb().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("events_leaf").on(t.leafId, t.seq)],
);

/** @public drizzle-kit reads every table this module exports. */
export const eventCursors = pgTable("event_cursors", {
  consumer: text().primaryKey(),
  seq: bigint({ mode: "number" }).notNull().default(0),
});
