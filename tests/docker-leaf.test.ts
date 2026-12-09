import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Harness, sleep, until, type TestKey } from "./harness.ts";
import {
  CONFIG_EXTENSIONS,
  IMAGE_CONFIG,
  agentEnv,
  USER,
  container,
  containerState,
  containersOf,
  docker,
  dockerHarness,
  failBootOf,
  hookRuns,
  inLeaf,
  inLeafOk,
  leafFile,
  stopAndCheck,
  useDocker,
} from "./docker-leaves.ts";

const ESC = "\u001b";
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const WELCOME_TOOLS = join(import.meta.dirname, "fixtures/welcome-tools.sh");
const WELCOME_LISTS_TOOLS = [
  "git",
  "gh",
  "rg",
  "fd",
  "jq",
  "yq",
  "fzf",
  "sqlite3",
  "make",
  "curl",
  "wget",
  "tmux",
  "vim",
  "nvim",
  "nano",
  "emacs",
  "htop",
  "docker",
];

useDocker();

interface ApiAnswer {
  status: number;
  body: any;
}

async function leafEvents(h: Harness, leafId: string, from = 0): Promise<string[]> {
  const all = await h.events();
  const mine = all.slice(from).filter((e) => e.leafId === leafId);
  return mine.map((e) => {
    const reason = e.data.reason;
    return reason ? `${e.type}:${reason}` : e.type;
  });
}

/**
 * The server and the gateway run as two processes from a config file, as an install runs them. The
 * suite sees what a person or an operator could: the API over HTTP, Rex over SSH, the database, the
 * processes' logs, and Docker.
 */
for (const channel of ["dial-home", "stdio"] as const) {
  describe(`real glade-agent in Docker (${channel})`, { concurrency: false }, () => {
    let h: Harness;
    let ada: TestKey;
    let main: string;
    let mainContainer: string;
    const runsOf = (leafId: string, from = 0) => hookRuns(h, leafId, from);
    /** Acts on Ada's leaves over HTTP, through the e2e extension's routes. */
    const asAda = (method: string, path: string, body?: unknown): Promise<ApiAnswer> => {
      return h.http(method, `/v1/x/e2e/owners/${encodeURIComponent(ada.fingerprint)}${path}`, body);
    };
    const containerId = async (leafId: string) => {
      const inspected = await docker.must(["inspect", "--format", "{{.Id}}", container(leafId)]);
      return inspected.stdout.trim();
    };

    before(async () => {
      h = await dockerHarness(channel, {
        processes: { extensions: CONFIG_EXTENSIONS },
        agent: { activityIntervalS: 1 },
      });
      ada = await h.key("ada");
    });
    after(async () => {
      if (!h) {
        return;
      }
      await stopAndCheck(h);
    });

    it("starts a leaf for a new session; the session runs inside the container", async () => {
      const out = await h.rexOk(["new", "main", "--json"], { key: ada, timeoutMs: 120_000 });
      const created = JSON.parse(out);
      assert.match(created.session_id, /^session:/);
      main = (await h.store.sessionsOf(ada.fingerprint)).find((s) => s.label === "main")!.leafId;
      assert.equal((await h.store.leaf(main))?.state, "running");
      assert.equal((await containerState(main)).Status, "running");
      mainContainer = await containerId(main);

      await h.type(ada, "main", "echo alpine-$(cat /etc/alpine-release) user-$(id -un) host-$(hostname)\r");
      const inspected = await docker.must(["inspect", "--format", "{{.Config.Hostname}}", container(main)]);
      const id = inspected.stdout.trim();
      await h.waitForScreen(ada, "main", new RegExp(`alpine-3\\.23\\.\\d+ user-${USER} host-${id}`));
    });

    if (channel === "dial-home") {
      it("ran the boot and ready hooks as the protocol says", async () => {
        const runs = runsOf(main);
        const bootAndReady = runs.filter((r) => r.phase === "boot" || r.phase === "ready");
        assert.deepEqual(
          bootAndReady.map((r) => `${r.phase}/${r.hook}/${r.ok}`),
          ["boot/10-boot/true", "boot/20-after/true", "ready/ready/true"],
        );
        assert.equal(await leafFile(main, "/var/tmp/e2e/boot-output"), `boot ok for ${main}\n`);

        const env = await leafFile(main, "/var/tmp/e2e/boot-env");
        assert.match(env, /^GLADE_PHASE=boot$/m);
        assert.match(env, new RegExp(`^GLADE_LEAF=${main}$`, "m"));
        assert.match(env, /^HOME=\/root$/m);
        assert.doesNotMatch(env, /GLADE_TOKEN|GLADE_URL/);

        const paths = ["/run/glade", "/run/glade/agent.sock", "/run/glade/cli.sock", "/run/glade/rex.sock"];
        const stat = await inLeafOk(main, ["stat", "-c", "%n %U %a", ...paths]);
        const files = stat.trim().split("\n");
        assert.deepEqual(files.slice(0, 3), [
          "/run/glade root 1775",
          "/run/glade/agent.sock root 600",
          "/run/glade/cli.sock root 666",
        ]);
        assert.match(files[3]!, new RegExp(`^/run/glade/rex\\.sock ${USER} `));

        const ps = await inLeafOk(main, ["ps", "-o", "user,args"]);
        const rexCommand =
          "/opt/glade/rex/rex server run --listen unix:///run/glade/rex\\.sock --state-dir /var/lib/glade/rex";
        assert.match(ps, new RegExp(`${USER}\\s+${rexCommand}`));
        assert.doesNotMatch(ps, /--allow-anonymous/);
      });

      it("follows the image's agent.json: the leaf's user, its uid and its start command", async () => {
        const id = await inLeafOk(main, ["id"], { user: USER });
        assert.equal(id.split(" ")[0], `uid=${IMAGE_CONFIG.uid}(${USER})`);
        await until(
          async () => (await inLeaf(main, ["cat", "/tmp/start-command"])).code === 0,
          10_000,
          () => "the start command never ran",
        );
        const startCommand = await inLeafOk(main, ["cat", "/tmp/start-command"]);
        assert.equal(startCommand, `start command ran as ${USER} in /home/${USER}\n`);
      });

      it("runs `glade` inside the leaf against the real API, as the leaf's owner", async () => {
        const asUser = { user: USER };
        const whoami = await inLeafOk(main, ["glade", "whoami"], asUser);
        assert.equal(whoami, `leaf   main (${main})\nowner  ${ada.fingerprint}\n`);
        const me = JSON.parse(await inLeafOk(main, ["glade", "--json", "whoami"], asUser));
        assert.deepEqual(me, { kind: "leaf", owner: ada.fingerprint, leafId: main, leafName: "main" });
        const ls = await inLeafOk(main, ["glade", "ls"], asUser);
        assert.match(ls, /^NAME\s+STATE\s+PROVIDER\s+ID$/m);
        assert.match(ls, new RegExp(`^main\\s+running\\s+docker\\s+${main}$`, "m"));
        const sessions = await inLeafOk(main, ["glade", "sessions", "main"], asUser);
        assert.match(sessions, /^session:\S+\s+main\s+\S+$/m);

        const created = await inLeafOk(main, ["glade", "new", "other"], asUser);
        const other = /^created other \((leaf_[^)]+)\)\nother: running\n$/.exec(created)?.[1];
        assert.ok(other, created);
        assert.equal((await containerState(other)).Status, "running");
        const opened = await inLeafOk(main, ["glade", "open", "other", "build"], asUser);
        assert.match(opened, /^opened session build on other \(session:\S+\)\n$/);
        assert.ok((await h.store.sessionsOn(other)).some((s) => s.label === "build"));
        assert.equal(await inLeafOk(main, ["glade", "stop", "other"], asUser), "other: stopped\n");
        assert.equal((await h.store.leaf(other))?.state, "stopped");
        const waiting = await inLeafOk(main, ["glade", "open", "other"], asUser);
        assert.match(
          waiting,
          /^opened a session on other \(session:\S+\)\nother is asleep: the session waits/,
        );
        assert.equal(await inLeafOk(main, ["glade", "start", "other"], asUser), "other: running\n");
        assert.equal(await inLeafOk(main, ["glade", "stop", "other"], asUser), "other: stopped\n");
        assert.equal(await inLeafOk(main, ["glade", "rm", "other"], asUser), "removed other\n");
        assert.equal(await h.store.leaf(other), undefined);
        assert.deepEqual(containersOf(new Set([other])), []);

        const missing = await inLeaf(main, ["glade", "stop", "nope"], asUser);
        assert.equal(missing.code, 1);
        assert.match(missing.stderr, /no leaf named "nope"/);
        const bad = await inLeaf(main, ["glade", "new", "bad/name"], asUser);
        assert.equal(bad.code, 1);
        assert.match(bad.stderr, /^glade: HTTP 400: body: name: [^{}]+$/m);
      });

      it("a leaf is its owner, never the operator: operator routes refuse it", async () => {
        const raw = async (req: object) => {
          const line = JSON.stringify({ t: "api", ...req });
          const script = `printf '%s\\n' '${line}' | socat - UNIX-CONNECT:/run/glade/cli.sock`;
          return JSON.parse(await inLeafOk(main, ["sh", "-c", script], { user: USER }));
        };

        const events = await raw({ method: "GET", path: "/v1/events" });
        assert.equal(events.status, 403, JSON.stringify(events));
        assert.equal(events.body.error.code, "operator_only");

        const leaves = await raw({ method: "GET", path: "/v1/leaves" });
        assert.equal(leaves.status, 200, JSON.stringify(leaves));
        assert.equal((await raw({ method: "GET", path: "/admin" })).status, 400);
      });

      it("hands a hook credentials from the extension host, and refuses unknown names", async () => {
        const settings = JSON.parse(await leafFile(main, "/var/tmp/e2e/boot-settings"));
        assert.deepEqual(settings, { leaf: main, fail: false });
        const out = await inLeafOk(main, ["/opt/glade/bin/glade-agent", "credentials", "bucket"]);
        assert.deepEqual(JSON.parse(out), { bucket: "e2e-bucket", leaf: main, owner: ada.fingerprint });

        const unknown = await inLeaf(main, ["/opt/glade/bin/glade-agent", "credentials", "nope"]);
        assert.equal(unknown.code, 1);
        assert.match(unknown.stderr, /credentials nope: no such credentials/);

        const asUser = await inLeaf(main, ["/opt/glade/bin/glade-agent", "credentials", "bucket"], {
          user: USER,
        });
        assert.equal(asUser.code, 1);
        assert.match(asUser.stderr, /permission denied/);
      });
    }

    it("fails a stream at once when the agent can't reach Rex, and recovers", async () => {
      await inLeafOk(main, ["mv", "/run/glade/rex.sock", "/run/glade/rex.sock.away"]);
      const began = Date.now();
      let r;
      try {
        r = await h.rex(["capture", "-s", "main"], { key: ada });
      } finally {
        await inLeafOk(main, ["mv", "/run/glade/rex.sock.away", "/run/glade/rex.sock"]);
      }
      assert.notEqual(r.code, 0, r.stdout);
      assert.match(r.stderr, /couldn't open a stream: rex: dial unix \/run\/glade\/rex\.sock/);
      assert.ok(Date.now() - began < 8_000, `took ${Date.now() - began}ms`);

      await h.type(ada, "main", "echo back-$((7*6))\r");
      await h.waitForScreen(ada, "main", "back-42");
    });

    it("reconnects after a gateway restart: hello says ready, sessions intact", async () => {
      await h.type(ada, "main", "echo before-$((40+2))\r");
      await h.waitForScreen(ada, "main", "before-42");
      const startedAt = (await containerState(main)).StartedAt;

      const events = (await h.events()).length;
      await h.stopServices();
      await h.startServices();
      await until(
        async () => (await inLeaf(main, ["glade", "whoami"], { user: USER })).code === 0,
        60_000,
        () => "the agent never reconnected: `glade whoami` in the leaf still fails",
      );
      assert.equal((await h.store.leaf(main))?.state, "running");

      assert.equal((await containerState(main)).StartedAt, startedAt);
      await h.waitForScreen(ada, "main", "before-42");
      await h.type(ada, "main", "echo after-$((40+3))\r");
      await h.waitForScreen(ada, "main", "after-43");
      assert.deepEqual(await leafEvents(h, main, events), [], "the leaf was restarted");
    });

    it("stops a leaf: stop hooks first, then its compute, and its token is revoked", async () => {
      const token = (await agentEnv(main)).GLADE_TOKEN!;
      const from = h.log.length;
      const r = await h.http("POST", `/v1/leaves/${main}/stop`, {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.state, "stopped");
      assert.equal((await containerState(main)).Status, "exited");

      const runs = runsOf(main, from).map((x) => `${x.phase}/${x.ok}`);
      assert.deepEqual(runs.slice(-1), ["stop/true"], `hook runs: ${runs.join(", ")}`);
      const lines = (await leafFile(main, "/var/tmp/e2e/log")).trim().split("\n");
      assert.equal(lines.at(-1), "stop", `log: ${lines.join(", ")}`);

      assert.equal((await h.store.leaf(main))?.tokenHash, null);
      assert.deepEqual((await leafEvents(h, main)).slice(-1), ["leaf.stopped:operator"]);
      assert.equal(await h.dialAgent(token), 401);
    });

    it("wakes the stopped leaf for its session, with the same container", async () => {
      await h.type(ada, "main", "echo awake-$((50+1))\r");
      await h.waitForScreen(ada, "main", "awake-51", 60_000);
      assert.equal((await h.store.leaf(main))?.state, "running");
      assert.equal(await containerId(main), mainContainer);
    });

    if (channel === "dial-home") {
      const welcome = async (flags: string[]) => {
        const args = ["exec", ...flags, container(main), "/usr/local/bin/welcome"];
        const r = await docker.run(args, { timeoutMs: 60_000 });
        assert.equal(r.code, 0, r.stderr);
        return r.stdout;
      };
      const env = (vars: Record<string, string>) =>
        Object.entries(vars).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const plain = (text: string) => text.replace(ANSI, "");
      const makeWelcomeTools = async () => {
        const made = await inLeaf(main, ["sh", "-s"], { input: readFileSync(WELCOME_TOOLS, "utf8") });
        assert.equal(made.code, 0, made.stderr);
      };
      const drawsLeaf = (text: string) => /[▀▄]/.test(text);

      it("keeps one account for the leaf's user across a wake, locked, owning its home", async () => {
        const passwd = await inLeafOk(main, ["grep", `^${USER}:`, "/etc/passwd"]);
        const [name, , uid, , , home] = passwd.trim().split(":");
        assert.deepEqual(passwd.trim().split("\n").length, 1, passwd);
        assert.deepEqual([name, uid, home], [USER, String(IMAGE_CONFIG.uid), `/home/${USER}`]);

        const shadow = await inLeafOk(main, ["grep", `^${USER}:`, "/etc/shadow"]);
        assert.match(shadow, new RegExp(`^${USER}:!:`));
        const owner = await inLeafOk(main, ["stat", "-c", "%U %F", `/home/${USER}`]);
        assert.equal(owner, `${USER} directory\n`);
      });

      it("`glade` prints its usage: for help, for no command, for an unknown one, for a missing name", async () => {
        const asUser = { user: USER };
        const help = await inLeaf(main, ["glade", "help"], asUser);
        assert.equal(help.code, 0, help.stderr);
        assert.match(help.stdout, /^usage: glade /);

        const none = await inLeaf(main, ["glade"], asUser);
        assert.equal(none.code, 2);
        assert.match(none.stderr, /^usage: glade /);

        const bogus = await inLeaf(main, ["glade", "bogus"], asUser);
        assert.equal(bogus.code, 2);
        assert.match(bogus.stderr, /unknown command "bogus"/);

        for (const command of ["new", "start", "stop", "rm", "sessions"]) {
          const r = await inLeaf(main, ["glade", command], asUser);
          assert.equal(r.code, 2, `glade ${command}`);
          assert.match(r.stderr, new RegExp(`usage: glade ${command} <name>`));
        }
      });

      it("refuses a credentials request on the socket every user can reach", async () => {
        const line = JSON.stringify({ t: "credentials", name: "bucket" });
        const script = `printf '%s\\n' '${line}' | socat - UNIX-CONNECT:/run/glade/cli.sock`;
        const reply = JSON.parse(await inLeafOk(main, ["sh", "-c", script], { user: USER }));
        assert.equal(reply.status, 400, JSON.stringify(reply));
        assert.equal(reply.body, undefined);
        assert.equal(reply.value, undefined);
      });

      it("runs the hooks its image has in /opt/glade/hooks.d, and nothing delivered", async () => {
        const baked = await inLeafOk(main, ["ls", "/opt/glade/hooks.d/boot"]);
        assert.deepEqual(baked.trim().split("\n"), ["10-boot", "20-after"]);
        const delivered = await inLeaf(main, ["test", "-e", "/var/lib/glade/hooks"]);
        assert.notEqual(delivered.code, 0, "the agent fetched hooks into /var/lib/glade/hooks");
      });

      it("`welcome` without a terminal is plain text with the machine's facts", async () => {
        const hostname = (await inLeafOk(main, ["hostname"])).trim();
        const out = await welcome(["-u", USER]);
        assert.ok(!out.includes(ESC), out);
        assert.ok(!drawsLeaf(out), out);
        assert.match(out, new RegExp(`^  Welcome to ${hostname}$`, "m"));
        assert.match(out, /^  OS      Alpine Linux v3\.23 · (aarch64|x86_64)$/m);
        assert.match(out, /^  CPU     1 core · 1\.0 GB memory$/m);
        assert.match(out, /^  Disk    \d+(\.\d)? (GB|MB) free$/m);
        assert.match(out, new RegExp(`^  User    ${USER}$`, "m"));
        assert.match(out, /^  Leaves    glade ls · glade new · glade whoami/m);
      });

      it("`welcome` in a terminal is coloured: 256 colours, 24-bit with COLORTERM, none with NO_COLOR", async () => {
        const inTerminal = ["-t", "-u", USER];
        const colours256 = await welcome(inTerminal);
        assert.ok(drawsLeaf(colours256), colours256);
        assert.ok(colours256.includes(`${ESC}[38;5;`), colours256);
        assert.ok(!colours256.includes(`${ESC}[38;2;`), colours256);

        for (const depth of ["truecolor", "24bit"]) {
          const colours24bit = await welcome([...inTerminal, ...env({ COLORTERM: depth })]);
          assert.ok(colours24bit.includes(`${ESC}[38;2;`), depth);
          assert.ok(!colours24bit.includes(`${ESC}[38;5;`), depth);
        }

        const noColour = await welcome([...inTerminal, ...env({ NO_COLOR: "1", COLORTERM: "truecolor" })]);
        assert.ok(!noColour.includes(ESC), noColour);
        assert.ok(!drawsLeaf(noColour), noColour);
      });

      it("`welcome` draws the leaf from 79 columns, 85 in a condensed font, and keeps lines inside the terminal", async () => {
        await makeWelcomeTools();
        const preview = (vars: Record<string, string>) => {
          return welcome(["-u", USER, ...env({ WELCOME_COLOR: "always", ...vars })]);
        };

        assert.ok(!drawsLeaf(await preview({ COLUMNS: "78" })), "78 columns drew the leaf");
        assert.ok(drawsLeaf(await preview({ COLUMNS: "79" })), "79 columns didn't draw the leaf");
        const condensed = { WELCOME_CELL: "8x20" };
        assert.ok(
          !drawsLeaf(await preview({ ...condensed, COLUMNS: "84" })),
          "84 columns drew the wider leaf",
        );
        assert.ok(
          drawsLeaf(await preview({ ...condensed, COLUMNS: "85" })),
          "85 columns didn't draw the leaf",
        );

        const titleColumn = async (cell: string) => {
          const out = plain(await preview({ WELCOME_CELL: cell, COLUMNS: "100" }));
          const title = out.split("\n").find((l) => l.includes("Welcome to"))!;
          return [...title].indexOf("W");
        };
        const margin = 2;
        const gap = 3;
        assert.equal(await titleColumn("8x16"), margin + 29 + gap);
        assert.equal(await titleColumn("10x22"), margin + 29 + gap);
        assert.equal(await titleColumn("8x18"), margin + 35 + gap);

        const everyTool = "/tmp/welcome-tools/every-tool:/usr/local/bin:/usr/bin:/bin";
        const out = plain(await preview({ WELCOME_CELL: "8x16", COLUMNS: "80", PATH: everyTool }));
        const lines = out.split("\n");
        for (const line of lines) {
          assert.ok([...line].length <= 80, `a line of ${[...line].length} columns: ${line}`);
        }
        const beside = lines.map((l) => [...l].slice(margin + 29 + gap).join(""));
        const first = beside.findIndex((l) => l.startsWith("Tools"));
        const toolLines = [beside[first]!.slice(8)];
        for (const l of beside.slice(first + 1)) {
          if (!/^ {8}\S/.test(l)) {
            break;
          }
          toolLines.push(l.trim());
        }
        assert.ok(toolLines.length > 1, "the tools fit one line");
        assert.equal(toolLines.join(" "), WELCOME_LISTS_TOOLS.join(" "));
      });

      it("`welcome` reads the languages, tools, sudo and package manager on PATH, and doesn't wait for a slow one", async () => {
        await makeWelcomeTools();
        const tools = "/tmp/welcome-tools";
        const withSudo = env({ PATH: `${tools}/bin`, NPM_CONFIG_PREFIX: `/home/${USER}/.local` });
        const noSudo = env({ PATH: `${tools}/bin-no-sudo`, NPM_CONFIG_PREFIX: "/usr/local" });

        const began = Date.now();
        const asUser = await welcome(["-u", USER, ...withSudo]);
        assert.ok(
          Date.now() - began < 3_000,
          `waited ${Date.now() - began} ms: the slow ruby wasn't cut off`,
        );
        assert.match(asUser, /^  Langs   python 3\.12 · node 22\.11 · ruby · gcc 12$/m);
        assert.match(asUser, /^  Tools   git jq$/m);
        assert.match(asUser, new RegExp(`^  User    ${USER} · sudo, no password$`, "m"));
        assert.match(asUser, /^  Install   sudo dnf install <package>\s+\(find one: dnf search <name>\)$/m);
        assert.match(asUser, /npm i -g <package> works without sudo · python3 -m venv \.venv/);

        const asRoot = await welcome(["-u", "root", ...withSudo]);
        assert.match(asRoot, /^  User    root$/m);
        assert.match(asRoot, /^  Install   dnf install <package>/m);

        const locked = await welcome(["-u", USER, ...noSudo]);
        assert.match(locked, new RegExp(`^  User    ${USER}$`, "m"));
        assert.doesNotMatch(locked, /apt-get|dnf|npm i -g/);
        assert.match(locked, /^  Install   python3 -m venv \.venv/m);

        const rootWithApt = await welcome(["-u", "root", ...noSudo]);
        assert.match(rootWithApt, /^  Install   apt-get update && apt-get install <package>$/m);
      });
    }

    it("fails a start whose boot hook fails, with the hook's output, and never starts Rex", async () => {
      const created = await asAda("POST", "/leaves", { name: "broken" });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const broken = created.body.id;
      failBootOf(broken, true);

      const r = await asAda("POST", `/leaves/${broken}/start`);
      assert.equal(r.status, 502, JSON.stringify(r.body));
      const err = r.body.error;
      assert.equal(err.code, "boot_failed");
      assert.match(err.message, /Boot hook 10-boot failed \(exit 3\): .*mount: \/dev\/fuse: no such device/s);
      const leaf = await h.store.leaf(broken);
      assert.equal(leaf?.state, "stopped");
      assert.match(leaf?.error ?? "", /\/dev\/fuse/);
      assert.equal(leaf?.tokenHash, null, "a failed start leaves its token valid");
      const events = (await h.events()).filter((e) => e.leafId === broken);
      assert.ok(!events.some((e) => e.type === "leaf.started"), "a failed start wrote leaf.started");

      const runs = runsOf(broken).map((x) => `${x.phase}/${x.hook}/${x.ok}/${x.exitCode}`);
      assert.deepEqual(runs, ["boot/10-boot/false/3"]);
      const logs = await docker.must(["logs", container(broken)]);
      const output = logs.stderr + logs.stdout;
      assert.match(output, /hook 10-boot failed \(exit 3\); not starting Rex/);
      assert.doesNotMatch(output, /rex: started/);

      failBootOf(broken, false);
      const retried = await asAda("POST", `/leaves/${broken}/start`);
      assert.equal(retried.status, 200, JSON.stringify(retried.body));
      assert.equal(retried.body.state, "running");
      const removed = await asAda("DELETE", `/leaves/${broken}`);
      assert.ok(removed.status < 300, JSON.stringify(removed.body));
      assert.equal(await h.store.leaf(broken), undefined);
      assert.deepEqual(containersOf(new Set([broken])), []);
    });
  });
}

describe("idle stop with the real agent's activity reports", { concurrency: false }, () => {
  const IDLE_MS = 3_000;
  let h: Harness;
  let idler: TestKey;
  let leafId: string;
  const stops = async () => (await leafEvents(h, leafId)).filter((e) => e.startsWith("leaf.stopped"));

  before(async () => {
    h = await dockerHarness("dial-home", {
      processes: { extensions: CONFIG_EXTENSIONS },
      idle: { inputMs: IDLE_MS, busyMs: IDLE_MS },
      agent: { activityIntervalS: 1 },
    });
    idler = await h.key("idler");
  });
  after(async () => {
    if (!h) {
      return;
    }
    await stopAndCheck(h);
  });

  it("keeps a busy leaf awake and stops it once it's quiet", async () => {
    const leaves = `/v1/x/e2e/owners/${encodeURIComponent(idler.fingerprint)}/leaves`;
    const created = await h.http("POST", leaves, { name: "busy" });
    leafId = created.body.id;
    const started = await h.http("POST", `${leaves}/${leafId}/start`);
    assert.equal(started.status, 200, JSON.stringify(started.body));

    const burn = "nohup sh -c 'echo $$ > /tmp/burn.pid; while :; do :; done' >/dev/null 2>&1 &";
    await inLeafOk(leafId, ["sh", "-c", burn], { user: USER });
    await sleep(IDLE_MS * 3);
    assert.equal((await h.store.leaf(leafId))?.state, "running", "a busy leaf was put to sleep");
    assert.deepEqual(await stops(), []);

    await inLeafOk(leafId, ["sh", "-c", "kill $(cat /tmp/burn.pid)"], { user: USER });
    await until(
      async () => (await h.store.leaf(leafId))?.state === "stopped",
      IDLE_MS * 5 + 30_000,
      () => "never stopped",
    );
    assert.deepEqual(await stops(), ["leaf.stopped:idle"]);
    assert.equal((await containerState(leafId)).Status, "exited");
  });
});
