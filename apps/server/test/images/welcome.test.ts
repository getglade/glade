import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WELCOME_PROFILE_SH } from "../../src/images/tree.ts";

test("the profile script shows the welcome once, only in interactive shells, and never fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "glade-welcome-"));
  const glade = join(dir, "glade");
  const profile = join(dir, "profile.sh");
  writeFileSync(profile, WELCOME_PROFILE_SH.replaceAll("/usr/local/bin/glade", glade));
  writeFileSync(glade, '#!/bin/sh\necho "glade $*"\n', { mode: 0o755 });

  const shell = (flags: string, env: Record<string, string>) => {
    const script = `. "${profile}"; echo "status $?"`;
    const options = { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" as const };
    return execFileSync("sh", [flags, script], { ...options, stdio: ["ignore", "pipe", "ignore"] });
  };

  try {
    const home = { HOME: join(dir, "home") };
    assert.equal(shell("-c", home), "status 0\n");
    assert.equal(shell("-ic", home), "glade welcome\nstatus 0\n");
    assert.equal(shell("-ic", home), "status 0\n");

    const xdg = { HOME: join(dir, "home2"), XDG_CACHE_HOME: join(dir, "xdg") };
    assert.equal(shell("-ic", xdg), "glade welcome\nstatus 0\n");
    assert.ok(existsSync(join(dir, "xdg", "glade-welcomed")));
    assert.ok(!existsSync(join(dir, "home2")));

    rmSync(glade);
    assert.equal(shell("-ic", { HOME: join(dir, "home3") }), "status 0\n");
    assert.equal(shell("-ic", {}), "status 0\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
