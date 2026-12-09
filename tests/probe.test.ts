/**
 * The status probes stock Rex clients send over SSH, as recorded from real clients. Add each new
 * form here when a client changes it (the gateway logs each exec as `Exec {command}: …` at debug, and one it doesn't know as `Unsupported exec {command}`).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { run } from "@glade/providers";
import { Harness, type TestKey } from "./harness.ts";

const APP_PATH =
  '~/"Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"';

function wrapped(rex: string, echo: boolean): string {
  const prefix = echo ? "echo; " : "";
  const start = `GODEBUG= ${rex} server start --json`;
  const status = `GODEBUG= ${rex} server status --json`;
  return `sh -c '${prefix}case "\${REX_AUTOSTART-}" in ""|1|t|T|true|TRUE|True) ${start};; *) ${status};; esac'`;
}

describe("the status probe over SSH", () => {
  let h: Harness;
  let key: TestKey;
  const ssh = (command: string) => {
    return run(join(key.bin, "ssh"), ["-p", String(h.port), "localhost", command]);
  };

  before(async () => {
    h = await Harness.start({});
    key = await h.key("prober");
  });
  after(async () => {
    await h?.stop();
  });

  it("answers every recorded probe with the gateway's status", async () => {
    const probes: { command: string; blankLine: boolean }[] = [
      // CLI 1.0.1, --autostart=false
      { command: "rex server status --json", blankLine: false },
      { command: "~/.local/bin/rex server status --json", blankLine: false },
    ];
    for (const rex of ["rex", "~/.local/bin/rex", APP_PATH]) {
      // CLI 1.0.1, autostart on
      probes.push({ command: wrapped(rex, false), blankLine: false });
      // Rex.app 1.0.0
      probes.push({ command: wrapped(rex, true), blankLine: true });
    }

    for (const probe of probes) {
      const r = await ssh(probe.command);

      assert.equal(r.code, 0, `${probe.command}: ${r.stderr}`);
      assert.equal(r.stdout.startsWith("\n"), probe.blankLine, probe.command);
      const status = JSON.parse(r.stdout);
      assert.equal(status.endpoint, "unix:///run/glade/control.sock", probe.command);
      assert.equal(status.started, false, probe.command);
    }
  });

  it("runs nothing else", async () => {
    const others = [
      "sh -c 'echo; rm -rf ~'",
      "rex server stop",
      "sh -c 'case x in *) rex server status --json;; esac'",
    ];
    for (const command of others) {
      const r = await ssh(command);

      assert.equal(r.code, 127, command);
      assert.equal(r.stdout, "", command);
    }
  });
});
