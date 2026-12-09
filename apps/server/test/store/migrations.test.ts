import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import pg from "pg";

/** Tests make their own databases on this server; unset, the local Postgres, through its maintenance database. */
const ADMIN_URL = process.env.GLADE_TEST_DATABASE_URL ?? "postgres://glade:glade@127.0.0.1:5432/postgres";
const MIGRATIONS = new URL("../../migrations/", import.meta.url);

const name = `glade_store_test_${randomBytes(6).toString("hex")}`;
let db: pg.Client;

async function admin(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

/** Runs one migration file, statement by statement, as drizzle's migrator splits it. */
async function apply(file: string): Promise<void> {
  const text = readFileSync(new URL(file, MIGRATIONS), "utf8");
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.trim()) {
      await db.query(statement);
    }
  }
}

async function rejects(sql: string, params: unknown[], code: string): Promise<void> {
  await assert.rejects(db.query(sql, params), (e: { code?: string }) => e.code === code, sql);
}

const INSERT_LEAF = `INSERT INTO leaves (id, owner, name, provider, image_id, size, state, rex_socket)
  VALUES ($1, $2, $3, 'fake', 'img', '{"cpu":1,"memoryMb":512,"diskGb":1}', 'stopped', '/run/glade/rex.sock')`;

before(async () => {
  await admin(`CREATE DATABASE "${name}"`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
});

after(async () => {
  await db.end();
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
});

test("leaf names are unique per owner", async () => {
  await apply("0000_init.sql");
  await apply("0001_leaves_drop_persistent.sql");

  await db.query(INSERT_LEAF, ["leaf_a1", "SHA256:a", "dev"]);
  await db.query(INSERT_LEAF, ["leaf_b1", "SHA256:b", "dev"]);
  await db.query(INSERT_LEAF, ["leaf_a2", "SHA256:a", "work"]);
  await rejects(INSERT_LEAF, ["leaf_a3", "SHA256:a", "dev"], "23505");
});
