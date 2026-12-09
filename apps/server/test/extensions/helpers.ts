import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { schema, type Db } from "../../src/store/index.ts";
import { ServiceError, type AdminService, type CoreServices, type Leaf, type LeafService } from "@glade/core";

/** Tests make their own databases on this server; unset, the local Postgres, through its maintenance database. */
const ADMIN_URL = process.env.GLADE_TEST_DATABASE_URL ?? "postgres://glade:glade@127.0.0.1:5432/postgres";
const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));

export const PUBLIC_URL = "http://127.0.0.1:8722";

export interface TestDb {
  db: Db;
  pool: pg.Pool;
  name: string;
  drop(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const name = `glade_ext_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.href, max: 10 });
  const db = drizzle({ client: pool, schema }) as unknown as Db;
  await migrate(db, { migrationsFolder: MIGRATIONS });

  return {
    db,
    pool,
    name,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await c.end();
    },
  };
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  ms = 5_000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export interface Stop {
  leafId: string;
  reason: string | undefined;
}

/** Core services that record stops (the operator's and a caller's) and have no leaves. */
export function recordingCore(): CoreServices & { stops: Stop[] } {
  const stops: Stop[] = [];
  const none = async (): Promise<never> => {
    throw new ServiceError(404, "not_found", "No such leaf.");
  };
  const stopped = (leafId: string, reason: string | undefined): Leaf => {
    stops.push({ leafId, reason });
    return { id: leafId, state: "stopped" } as Leaf;
  };
  const leaves: LeafService = {
    create: none,
    list: async () => [],
    get: none,
    rename: none,
    destroy: none,
    start: none,
    async stop(_caller, leafId) {
      return stopped(leafId, "user");
    },
    sessions: none,
    createSession: none,
  };
  const admin: AdminService = {
    leaves: async () => [],
    async stopLeaf(leafId, reason) {
      return stopped(leafId, reason);
    },
  };
  return { leaves, admin, keys: { changed: () => {} }, stops };
}
