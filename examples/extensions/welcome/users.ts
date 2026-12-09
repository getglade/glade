import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const hashOf = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const HASH_BYTES = 64;
const SALT_BYTES = 16;
/** How long a write waits for another process that has the file, such as a second server. */
const BUSY_TIMEOUT_MS = 5_000;

export type SignInOutcome = "created" | "signed-in" | "wrong-password";

interface UserRow {
  salt: Uint8Array;
  hash: Uint8Array;
}

/**
 * Usernames with their password hashes (scrypt, a salt each), and which username each SSH key
 * signed in as, in one SQLite file. An example's storage: no password rules, resets or lockout.
 */
export class Users {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        salt BLOB NOT NULL,
        hash BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signed_in_keys (
        owner TEXT PRIMARY KEY,
        username TEXT NOT NULL REFERENCES users (username)
      );
    `);
  }

  /** The username the key signed in as, if it has. */
  signedIn(owner: string): string | undefined {
    const row = this.db.prepare("SELECT username FROM signed_in_keys WHERE owner = ?").get(owner);
    return row?.username as string | undefined;
  }

  /** Signs the key in as the username: with its password, or as a new user when nobody has the name. */
  async signIn(owner: string, username: string, password: string): Promise<SignInOutcome> {
    const existing = this.user(username);
    if (existing) {
      const given = await hashOf(password, Buffer.from(existing.salt), HASH_BYTES);
      if (!timingSafeEqual(given, Buffer.from(existing.hash))) {
        return "wrong-password";
      }
      this.remember(owner, username);
      return "signed-in";
    }

    const salt = randomBytes(SALT_BYTES);
    const hash = await hashOf(password, salt, HASH_BYTES);
    const added = this.db
      .prepare("INSERT INTO users (username, salt, hash) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .run(username, salt, hash);
    if (added.changes === 0) {
      // Someone took the name while this password was being hashed: it is theirs.
      return this.signIn(owner, username, password);
    }
    this.remember(owner, username);
    return "created";
  }

  close(): void {
    this.db.close();
  }

  private user(username: string): UserRow | undefined {
    const row = this.db.prepare("SELECT salt, hash FROM users WHERE username = ?").get(username);
    return row as UserRow | undefined;
  }

  private remember(owner: string, username: string): void {
    this.db
      .prepare(
        "INSERT INTO signed_in_keys (owner, username) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET username = excluded.username",
      )
      .run(owner, username);
  }
}
