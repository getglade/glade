/**
 * Start local development over: `pnpm dev:reset`. Drops public and every schema the database's role
 * created (extensions' own included, so each starts fresh on its next load), migrates again, and
 * clears the state in the data folder that belonged to the old database. Keeps the host key, so Rex still
 * trusts this host, plus host-id and auth-secret. Refuses a database that isn't on this machine,
 * and refuses while the server or the gateway answers on any of their ports, so it calls both
 * server() and gateway() from the config.
 */
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import pg from "pg";
import { Store } from "./store/index.ts";
import { loadGatewayConfig, type GatewayConfig } from "@glade/config";
import { ConfigError, loadConfig, type ServerConfig } from "./config.ts";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const CLEARED = ["images", "recordings", "machines", "glade.db", "glade.db-shm", "glade.db-wal"];
const CONNECT_TIMEOUT_MS = 1000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function configError(e: unknown): never {
  const message = e instanceof ConfigError ? e.message : `Couldn't load the config: ${(e as Error).message}`;
  return fail(message);
}

async function loadConfigOrExit(): Promise<ServerConfig> {
  try {
    return await loadConfig();
  } catch (e) {
    return configError(e);
  }
}

async function loadGatewayConfigOrExit(): Promise<GatewayConfig> {
  try {
    return await loadGatewayConfig();
  } catch (e) {
    return configError(e);
  }
}

/** Whether something accepts a TCP connection on the address; a wildcard host is tried on loopback. */
function listening(address: { host: string; port: number }): Promise<boolean> {
  const wildcard = address.host === "0.0.0.0" || address.host === "::";
  const host = wildcard ? "127.0.0.1" : address.host;
  return new Promise((resolve) => {
    const socket = connect({ host, port: address.port, timeout: CONNECT_TIMEOUT_MS });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

async function dropSchemas(url: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const owned = await client.query<{ name: string }>(
      `select nspname as name from pg_namespace
       where nspname = 'public'
          or (nspowner = (select oid from pg_roles where rolname = current_user)
              and nspname not like 'pg\\_%' and nspname <> 'information_schema')`,
    );
    const names = owned.rows.map((row) => row.name);

    await client.query("begin");
    for (const name of names) {
      await client.query(`drop schema ${client.escapeIdentifier(name)} cascade`);
    }
    await client.query("create schema if not exists public");
    await client.query("commit");
    return names;
  } finally {
    await client.end();
  }
}

const config = await loadConfigOrExit();
const gatewayConfig = await loadGatewayConfigOrExit();

const parsed = new URL(config.databaseUrl);
const target = `${parsed.host}${parsed.pathname}`;
if (!LOCAL_HOSTS.has(parsed.hostname)) {
  fail(`Refusing to reset ${target}: dev:reset only empties a database on this machine.`);
}

const listeners = { ...config.listen, ...gatewayConfig.listen };
for (const [name, address] of Object.entries(listeners)) {
  if (await listening(address)) {
    fail(
      `Glade is running (something answers on ${address.host}:${address.port}, its ${name} port). Stop the server and the gateway, then reset.`,
    );
  }
}

try {
  const dropped = await dropSchemas(config.databaseUrl);
  console.log(`${target}: dropped ${dropped.length > 0 ? dropped.join(", ") : "nothing"}`);
} catch (error) {
  fail(`Resetting ${target} failed: ${(error as Error).message}`);
}

try {
  const applied = await Store.migrate(config.databaseUrl);
  console.log(`${target}: ${applied} migration(s) applied`);
} catch (error) {
  fail(`Migrating ${target} failed: ${(error as Error).message}`);
}

const removed: string[] = [];
for (const name of CLEARED) {
  const path = join(config.dataDir, name);
  if (existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
}
console.log(`${config.dataDir}: removed ${removed.length > 0 ? removed.join(", ") : "nothing"}`);
