/**
 * Apply the store's migrations: `pnpm db:migrate`. Runs as DATABASE_ADMIN_URL's role, a role that
 * can change the schema and that the server's config shouldn't hold, or as server().databaseUrl
 * where one role does everything (locally). The server's own role then only needs to read and
 * write rows (e.g. Postgres's pg_read_all_data and pg_write_all_data), with migrateOnStart: false.
 */
import { ConfigError, loadConfig } from "../config.ts";
import { Store } from "./index.ts";

async function databaseUrl(): Promise<string> {
  const admin = process.env.DATABASE_ADMIN_URL;
  if (admin) {
    return admin;
  }

  try {
    const config = await loadConfig();
    return config.databaseUrl;
  } catch (e) {
    const message =
      e instanceof ConfigError ? e.message : `Couldn't load the config: ${(e as Error).message}`;
    console.error(message);
    process.exit(1);
  }
}

const url = await databaseUrl();
const host = new URL(url).host;
try {
  const applied = await Store.migrate(url);
  console.log(`${host}: ${applied} migration(s) applied`);
} catch (error) {
  const e = error as Error & { cause?: Error };
  const cause = e.cause ? ` (${e.cause.message})` : "";
  console.error(`Migrating ${host} failed: ${e.message}${cause}`);
  process.exit(1);
}
