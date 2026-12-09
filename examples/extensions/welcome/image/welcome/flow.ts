/**
 * Sign-in for an SSH key that hasn't signed in, in the welcome leaf the extension made for it. The
 * flow talks to the API and the terminal only through the two interfaces below.
 */

const TITLE = "Welcome to Glade";
const ABOUT = "Glade gives you Linux machines that you open in Rex";
export const SETUP_CANCELED = "Setup cancelled. Reconnect to this host in Rex to start again.";
const LATER_LEAF = "To create a leaf later, open a new session on this host in Rex.";
export const CLOSE_PROMPT = "Press Enter to close this welcome session.";

/** The welcome extension's routes, which answer the key this leaf belongs to. */
const WELCOME = "/v1/x/welcome";

export interface ApiReply {
  status: number;
  body?: unknown;
  /** The agent's own error, when the call never reached the API. */
  error?: string;
}

export type ApiCall = (method: string, path: string, body?: unknown) => Promise<ApiReply>;

/** The terminal, as the flow sees it. */
export interface WelcomeUI {
  /** Shows a question and returns the trimmed answer; throws Canceled when the input ends. */
  ask(question: string): Promise<string>;
  /** As ask, without showing what is typed, and without trimming it. */
  askSecret(question: string): Promise<string>;
  say(line: string): void;
  /** Shows what's going on: the next status replaces it, the next say or ask ends it. */
  status(line: string): void;
}

export interface Style {
  bold: string;
  dim: string;
  green: string;
  red: string;
  cyan: string;
  reset: string;
}

export const PLAIN: Style = { bold: "", dim: "", green: "", red: "", cyan: "", reset: "" };

export const COLOR: Style = {
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  reset: "\x1b[0m",
};

/** The person pressed Ctrl-C, or the terminal closed. */
export class Canceled extends Error {
  constructor() {
    super("canceled");
  }
}

interface Fields {
  [key: string]: unknown;
}

function wrap(code: string, text: string, s: Style): string {
  if (code === "") {
    return text;
  }
  return code + text + s.reset;
}

/** Signs the key in and offers a first leaf. Returns the username. */
export async function welcomeFlow(call: ApiCall, ui: WelcomeUI, s: Style): Promise<string> {
  ui.say(wrap(s.bold, TITLE, s));
  ui.say(wrap(s.dim, "─".repeat([...TITLE].length), s));
  ui.say(ABOUT);
  ui.say("");

  const status = await call("GET", `${WELCOME}/status`);
  if (status.status !== 200) {
    throw new Error(replyMessage(status, "couldn't reach Glade"));
  }
  const key = record(status.body);
  const already = text(key.username);
  if (already !== "") {
    ui.say("Signed in as " + wrap(s.bold, already, s) + ".");
    ui.say("");
    ui.say(LATER_LEAF);
    ui.say("");
    return already;
  }

  ui.say("This SSH key hasn't signed in yet:");
  ui.say("  " + wrap(s.cyan, text(key.fingerprint), s));
  ui.say("Sign in, or pick a new username and password to create an account.");
  ui.say("");

  const signedIn = await signIn(call, ui, s);
  const username = text(signedIn.username);
  const done = signedIn.created === true ? "Account created for " : "Signed in as ";
  ui.say(wrap(s.green, "✓ " + done + username + ".", s));
  ui.say("");

  const answer = await ui.ask("Create your first leaf? " + wrap(s.dim, "[Y/n]", s) + " ");
  const yes = answer.toLowerCase();
  if (yes === "" || yes.startsWith("y")) {
    await firstLeaf(call, ui, s);
  } else {
    ui.say(LATER_LEAF);
  }
  ui.say("");
  return username;
}

/** Asks for a username and password until the server takes them. */
async function signIn(call: ApiCall, ui: WelcomeUI, s: Style): Promise<Fields> {
  for (;;) {
    const username = await ui.ask("Username: ");
    if (username === "") {
      continue;
    }
    const password = await ui.askSecret("Password: ");

    const r = await call("POST", `${WELCOME}/sign-in`, { username, password });
    if (r.status === 200) {
      return record(r.body);
    }
    sayError(ui, s, r, "couldn't sign in");
    ui.say("");
  }
}

/**
 * Creates and starts the key's first leaf, and opens a session on it. The welcome leaf this runs
 * in goes away when it ends, so the person opens the new leaf from Rex.
 */
async function firstLeaf(call: ApiCall, ui: WelcomeUI, s: Style): Promise<void> {
  for (;;) {
    let name = await ui.ask("Leaf name " + wrap(s.dim, "[dev]", s) + ": ");
    if (name === "") {
      name = "dev";
    }
    const quoted = `"${name}"`;
    const began = Date.now();
    ui.status("Creating " + quoted + "…");

    const created = await call("POST", "/v1/leaves", { name });
    if (created.status !== 201) {
      sayError(ui, s, created, "couldn't create the leaf");
      const nameProblem = created.status === 400 || created.status === 409;
      if (nameProblem) {
        continue;
      }
      return;
    }

    const leaf = record(created.body);
    const path = `/v1/leaves/${encodeURIComponent(text(leaf.id))}`;
    const started = await call("POST", `${path}/start`);
    if (started.status !== 200) {
      sayError(ui, s, started, "couldn't start the leaf");
      return;
    }
    const session = await call("POST", `${path}/sessions`, { label: name });
    if (session.status !== 201) {
      sayError(ui, s, session, "couldn't open a session on the leaf");
      return;
    }

    const seconds = ((Date.now() - began) / 1000).toFixed(1);
    ui.say(wrap(s.green, "✓ " + quoted + " is ready", s) + wrap(s.dim, ` (${seconds}s)`, s));
    ui.say("");
    ui.say("Open " + wrap(s.bold, quoted, s) + " from the session list in Rex.");
    ui.say("It sleeps when idle and wakes when you open it.");
    ui.say("For another leaf, open a new session on this host in Rex.");
    return;
  }
}

function record(value: unknown): Fields {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Fields;
  }
  return {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function replyMessage(r: ApiReply, fallback: string): string {
  const message = text(record(record(r.body).error).message);
  if (message !== "") {
    return message;
  }
  if (r.error) {
    return r.error;
  }
  return `${fallback} (${r.status})`;
}

function sayError(ui: WelcomeUI, s: Style, r: ApiReply, fallback: string): void {
  for (const line of replyMessage(r, fallback).split("\n")) {
    if (line.trim() !== "") {
      ui.say(wrap(s.red, line.trim(), s));
    }
  }
}
