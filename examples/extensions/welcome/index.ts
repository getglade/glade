import { resolve } from "node:path";
import {
  defineExtension,
  Denied,
  ServiceError,
  type CoreServices,
  type Leaf,
  type Principal,
} from "@glade/core";
import { Users } from "./users.ts";

type Size = Leaf["size"];

/** The leaf's name: one per key, since names are unique per owner. */
const WELCOME_LEAF = "welcome";
const WELCOME_SESSION = "Welcome to Glade";
/** The image `pnpm --filter @glade/example-welcome image:build` builds from ./image. */
const DEFAULT_IMAGE = "glade-welcome:dev";
const DEFAULT_DATABASE = "glade-welcome.sqlite";
/** How long a connect waits for another connect to record the welcome session: inside caller.connect's 2 s. */
const RACE_WAIT_MS = 1_500;
const RACE_POLL_MS = 50;
/** How long the welcome leaf outlives its program's last call, so the reply gets there first. */
const FINISH_DELAY_MS = 250;
const SIGN_IN_FIRST = `Sign in first: open the "${WELCOME_SESSION}" session on this host.`;

interface WelcomeConfig {
  /** An OCI reference; the core builds it on first use. Its CMD is the welcome program. */
  image: string;
  /** A provider name; default: the server's first. */
  provider?: string;
  size?: Partial<Size>;
  /** The SQLite file the usernames, passwords and signed-in keys are kept in. */
  database: string;
}

type KeyCaller = Extract<Principal, { kind: "owner" }>;

/** The key's welcome leaf, and whether this call made it. */
interface Welcome {
  leaf: Leaf;
  made: boolean;
}

/**
 * Sign-in in a leaf, for a server whose core has none: an example, not for production. An SSH key
 * that hasn't signed in gets a leaf of its own, named "welcome", from the welcome image, whose
 * program asks for a username and a password. Until the key has signed in, it can open no other
 * session and create no other leaf. Usernames, password hashes and signed-in keys are in a SQLite
 * file. The welcome leaf goes away when its program ends (POST /v1/x/welcome/finish).
 *
 * It decides who may use Rex on this server. The HTTP API stays open to whoever can reach it.
 */
export default defineExtension("welcome", (glade) => {
  const config = welcomeConfig(glade.config);
  const users = new Users(config.database);
  glade.onStop(() => users.close());

  const leavesInFlight = new Map<string, Promise<Welcome>>();
  const connectsInFlight = new Map<string, Promise<void>>();
  /** Keys whose welcome leaf this extension is making right now: leaf.create lets those through. */
  const making = new Set<string>();

  const makeLeaf = async (core: CoreServices, caller: KeyCaller): Promise<Welcome> => {
    making.add(caller.owner);
    try {
      return await ensureLeaf(core, caller, config);
    } finally {
      making.delete(caller.owner);
    }
  };
  const welcomeLeaf = (core: CoreServices, caller: KeyCaller): Promise<Welcome> => {
    return once(leavesInFlight, caller.owner, () => makeLeaf(core, caller));
  };

  /** The key's welcome leaf with its session on it, made if either is missing. */
  const welcomeSession = (core: CoreServices, caller: KeyCaller): Promise<void> => {
    return once(connectsInFlight, caller.owner, async () => {
      const welcome = await welcomeLeaf(core, caller);
      await ensureSession(core, caller, welcome);
    });
  };

  glade.on("caller.connect", async (c) => {
    const principal = c.input.principal;
    if (users.signedIn(principal.owner) === undefined) {
      await welcomeSession(c.core, principal);
    }
  });

  // A client that stays connected never runs caller.connect again, so a key that closed its
  // welcome session gets it back here, when it asks for a session it can't have yet.
  glade.on("session.create", async (c) => {
    const principal = c.input.principal;
    if (users.signedIn(principal.owner) !== undefined) {
      return;
    }
    await welcomeSession(c.core, principal).catch((error: Error) => {
      glade.log.warn("Couldn't bring back the welcome session of {owner}: {error}", {
        owner: principal.owner,
        error: error.message,
      });
    });
    throw new Denied(SIGN_IN_FIRST);
  });

  glade.on("leaf.create", (c) => {
    const owner = c.input.owner;
    const ownWelcomeLeaf = c.input.name === WELCOME_LEAF && making.has(owner);
    if (!ownWelcomeLeaf && users.signedIn(owner) === undefined) {
      throw new Denied(SIGN_IN_FIRST);
    }
  });

  const routes = glade.routesFor("owner");

  routes.get("/status", async (c) => {
    const owner = c.var.principal.owner;
    const username = users.signedIn(owner) ?? null;
    return c.json({ fingerprint: owner, username }, 200);
  });

  routes.post("/sign-in", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { username?: unknown; password?: unknown } | null;
    const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!USERNAME.test(username)) {
      throw new ServiceError(400, "invalid_request", USERNAME_RULE);
    }
    if (password.length < MIN_PASSWORD) {
      throw new ServiceError(400, "invalid_request", `A password has at least ${MIN_PASSWORD} characters.`);
    }

    const outcome = await users.signIn(c.var.principal.owner, username, password);
    if (outcome === "wrong-password") {
      throw new ServiceError(401, "wrong_password", "That username is taken, and this isn't its password.");
    }
    return c.json({ username, created: outcome === "created" }, 200);
  });

  routes.post("/finish", async (c) => {
    const caller: KeyCaller = { kind: "owner", owner: c.var.principal.owner };
    const core = c.var.core;
    const remove = () => {
      removeWelcomeLeaf(core, caller).catch((error: Error) => {
        glade.log.warn("Couldn't remove the welcome leaf of {owner}: {error}", {
          owner: caller.owner,
          error: error.message,
        });
      });
    };
    setTimeout(remove, FINISH_DELAY_MS);
    return c.body(null, 202);
  });
});

const USERNAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const USERNAME_RULE =
  "A username is 1 to 32 lowercase letters, digits, - or _, and starts with a letter or digit.";
const MIN_PASSWORD = 8;

/** Runs `work` once per key at a time: callers for a key while it runs share its result. */
function once<T>(inFlight: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running) {
    return running;
  }

  const started = work().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}

/**
 * The key's welcome leaf, asleep until Rex opens a session on it; made if missing, and made again if
 * it slept or couldn't be made (its image didn't build, say), which tries the build again.
 */
async function ensureLeaf(core: CoreServices, caller: KeyCaller, config: WelcomeConfig): Promise<Welcome> {
  let leaf = await findLeaf(core, caller);
  if (leaf && (leaf.state === "error" || (await slept(core, caller, leaf)))) {
    await core.leaves.destroy(caller, leaf.id);
    leaf = undefined;
  }

  if (!leaf) {
    const created = await createLeaf(core, caller, config);
    if (created) {
      return { leaf: created, made: true };
    }
  }
  return { leaf: await madeElsewhere(core, caller), made: false };
}

/**
 * The session a connect shows: recorded on a leaf this connect made; on one made elsewhere, the
 * other connect's, or one recorded here if none comes in time (that connect failed after making it).
 */
async function ensureSession(core: CoreServices, caller: KeyCaller, welcome: Welcome): Promise<void> {
  const { leaf, made } = welcome;
  if (!made) {
    const deadline = Date.now() + RACE_WAIT_MS;
    while (Date.now() < deadline) {
      if ((await core.leaves.sessions(caller, leaf.id)).length > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RACE_POLL_MS));
    }
  }
  await core.leaves.createSession(caller, leaf.id, { label: WELCOME_SESSION });
}

/** Asleep after its session ran: it would wake with a plain shell where the program was. */
async function slept(core: CoreServices, caller: KeyCaller, leaf: Leaf): Promise<boolean> {
  if (leaf.state !== "stopped" && leaf.state !== "stopping") {
    return false;
  }
  const sessions = await core.leaves.sessions(caller, leaf.id);
  return sessions.length > 0 && sessions.every((s) => !s.waiting);
}

/** Creates the leaf; undefined when another call (on another gateway, say) got there first. */
async function createLeaf(
  core: CoreServices,
  caller: KeyCaller,
  config: WelcomeConfig,
): Promise<Leaf | undefined> {
  const input = {
    name: WELCOME_LEAF,
    image: config.image,
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.size ? { size: config.size } : {}),
  };
  try {
    return await core.leaves.create(caller, input);
  } catch (error) {
    const raced = error instanceof ServiceError && error.status === 409 && (await findLeaf(core, caller));
    if (!raced) {
      throw error;
    }
    return undefined;
  }
}

/** A leaf another call made, which may still be being created: sessions on it wait for that. */
async function madeElsewhere(core: CoreServices, caller: KeyCaller): Promise<Leaf> {
  const leaf = await findLeaf(core, caller);
  if (!leaf) {
    throw new Error(`the welcome leaf of ${caller.owner} went away while it was being made`);
  }
  return leaf;
}

async function findLeaf(core: CoreServices, caller: KeyCaller): Promise<Leaf | undefined> {
  const leaves = await core.leaves.list(caller);
  return leaves.find((l) => l.name === WELCOME_LEAF);
}

async function removeWelcomeLeaf(core: CoreServices, caller: KeyCaller): Promise<void> {
  const leaf = await findLeaf(core, caller);
  if (leaf) {
    await core.leaves.destroy(caller, leaf.id);
  }
}

function welcomeConfig(raw: unknown): WelcomeConfig {
  const given = (raw ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given)) {
    throw new Error("config must be an object");
  }
  const known = new Set(["image", "provider", "size", "database"]);
  for (const key of Object.keys(given)) {
    if (!known.has(key)) {
      throw new Error(`config.${key} isn't a setting (image, provider, size, database)`);
    }
  }

  const config: WelcomeConfig = { image: DEFAULT_IMAGE, database: DEFAULT_DATABASE };
  for (const key of ["image", "provider", "database"] as const) {
    const value = given[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string" || value === "") {
      throw new Error(`config.${key} must be a non-empty string`);
    }
    config[key] = value;
  }

  if (given.size !== undefined) {
    config.size = sizeOf(given.size);
  }
  config.database = resolve(config.database);
  return config;
}

function sizeOf(raw: unknown): Partial<Size> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("config.size must be an object with cpu, memoryMb and diskGb");
  }

  const size: Partial<Size> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "cpu" && key !== "memoryMb" && key !== "diskGb") {
      throw new Error(`config.size.${key} isn't a size (cpu, memoryMb, diskGb)`);
    }
    if (typeof value !== "number" || !(value > 0)) {
      throw new Error(`config.size.${key} must be a number above 0`);
    }
    size[key] = value;
  }
  return size;
}
