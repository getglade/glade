import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { defineExtension, Denied, type Principal } from "@glade/core";
import { startHarness, type Harness } from "../../../../apps/server/test/api/harness.ts";
import {
  Canceled,
  PLAIN,
  welcomeFlow,
  type ApiCall,
  type ApiReply,
  type WelcomeUI,
} from "../image/welcome/flow.ts";
import welcome from "../index.ts";

type KeyCaller = Extract<Principal, { kind: "owner" }>;

const dir = mkdtempSync(join(tmpdir(), "glade-welcome-program-"));
const CONFIG = { image: "registry.test/welcome:1", database: join(dir, "users.sqlite") };

let leafDenial: string | undefined;

/** Loaded after welcome, so it only sees what welcome let through. */
const plans = defineExtension("plans", (glade) => {
  glade.on("leaf.create", async (c) => {
    if (leafDenial && c.input.name !== "welcome") {
      throw new Denied(leafDenial);
    }
  });
});

let h: Harness;

before(async () => {
  h = await startHarness({ extensions: () => [{ module: welcome, config: CONFIG }, plans] });
});

after(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

function newKey(): KeyCaller {
  return { kind: "owner", owner: h.owner().id };
}

/** The program's calls as they reach the API from the key's welcome leaf: the server names the leaf. */
function callsFrom(key: KeyCaller): ApiCall {
  const fromLeaf = { kind: "leaf", owner: key.owner, leafId: "leaf_welcome" } as const;
  return async (method, path, body) => {
    const answer = await h.api.dispatch({ method, path, headers: {}, body }, fromLeaf);
    const reply: ApiReply = { status: answer.status };
    if (answer.body !== undefined && answer.body !== null) {
      reply.body = answer.body;
    }
    return reply;
  };
}

/** Answers questions in order, then ends the input as a closed terminal does, and keeps what was shown. */
class ScriptedTerminal implements WelcomeUI {
  private answers: string[];
  asked = 0;
  lines: string[] = [];
  secrets: string[] = [];

  constructor(answers: string[] = []) {
    this.answers = answers;
  }

  async ask(question: string): Promise<string> {
    this.lines.push(question);
    return this.next();
  }

  async askSecret(question: string): Promise<string> {
    this.secrets.push(question);
    return this.next();
  }

  say(line: string): void {
    this.lines.push(line);
  }

  status(): void {}

  shown(text: string): number {
    return this.lines.filter((line) => line.includes(text)).length;
  }

  private next(): string {
    if (this.asked >= this.answers.length) {
      throw new Canceled();
    }
    return this.answers[this.asked++]!;
  }
}

async function ready(key: KeyCaller, name: string): Promise<void> {
  const leaves = await h.leaves.list(key);
  const leaf = leaves.find((l) => l.name === name);
  assert.equal(leaf?.state, "running", `${name}: ${leaf?.state}`);
  const sessions = await h.leaves.sessions(key, leaf!.id);
  assert.deepEqual(
    sessions.map((session) => session.label),
    [name],
  );
}

describe("the welcome program", () => {
  test("makes an account from a new username and password, then the first leaf, started, with a session", async () => {
    const key = newKey();
    const ui = new ScriptedTerminal(["grace", "hopper-1906", "", ""]);

    const username = await welcomeFlow(callsFrom(key), ui, PLAIN);

    assert.equal(username, "grace");
    assert.equal(ui.shown(key.owner), 1, "it shows the key it is signing in");
    assert.deepEqual(ui.secrets, ["Password: "], "the password is asked for without echo");
    assert.equal(ui.shown("✓ Account created for grace."), 1);
    assert.equal(ui.shown('✓ "dev" is ready'), 1);
    await ready(key, "dev");
  });

  test("asks again after a wrong password, and signs a second key in to the account", async () => {
    const first = newKey();
    await welcomeFlow(callsFrom(first), new ScriptedTerminal(["linus", "torvalds-1969", "n"]), PLAIN);
    const second = newKey();
    const ui = new ScriptedTerminal(["linus", "wrong-password", "linus", "torvalds-1969", "n"]);

    await welcomeFlow(callsFrom(second), ui, PLAIN);

    assert.equal(ui.shown("That username is taken, and this isn't its password."), 1);
    assert.equal(ui.shown("✓ Signed in as linus."), 1);
    assert.equal(ui.shown("To create a leaf later"), 1);
    assert.deepEqual(await h.leaves.list(second), []);
  });

  test("a key that has signed in is greeted, and nothing is asked or created", async () => {
    const key = newKey();
    await welcomeFlow(callsFrom(key), new ScriptedTerminal(["margaret", "hamilton-1936", "n"]), PLAIN);
    const ui = new ScriptedTerminal();

    const username = await welcomeFlow(callsFrom(key), ui, PLAIN);

    assert.equal(username, "margaret");
    assert.equal(ui.shown("Signed in as margaret."), 1);
    assert.equal(ui.asked, 0);
    assert.deepEqual(await h.leaves.list(key), []);
  });

  test("asks for another leaf name when the API refuses one, and not when the leaf is denied", async () => {
    const key = newKey();
    const ui = new ScriptedTerminal(["barbara", "liskov-1939", "y", "../bad", "work"]);

    await welcomeFlow(callsFrom(key), ui, PLAIN);

    assert.equal(ui.shown("Leaf name"), 2);
    await ready(key, "work");

    const other = newKey();
    leafDenial = "No more leaves on your plan.";
    try {
      const denied = new ScriptedTerminal(["frances", "allen-1932", "y", "dev"]);
      await welcomeFlow(callsFrom(other), denied, PLAIN);
      assert.equal(denied.shown("No more leaves on your plan."), 1);
      assert.equal(denied.shown("Leaf name"), 1);
    } finally {
      leafDenial = undefined;
    }
  });

  test("ends as cancelled when the terminal closes at a question", async () => {
    const ui = new ScriptedTerminal(["ken"]);
    await assert.rejects(welcomeFlow(callsFrom(newKey()), ui, PLAIN), Canceled);
  });
});
