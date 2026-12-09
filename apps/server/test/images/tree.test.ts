import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gladeTree, REX_SOCKET, REX_WRAPPER, REX_WRAPPER_SH } from "../../src/images/tree.ts";

test("the tree puts `rex` on PATH, defaulting to the leaf's Rex server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glade-tree-"));
  try {
    const agentPath = join(dir, "glade-agent");
    const rexPath = join(dir, "rex-binary");
    writeFileSync(agentPath, "agent");
    writeFileSync(rexPath, "rex");

    const tree = await gladeTree({ agentPath, rexPath });
    const paths = tree.map((e) => e.path);
    for (const dirPath of ["usr", "usr/local", "usr/local/bin"]) {
      assert.ok(paths.indexOf(dirPath) < paths.indexOf(REX_WRAPPER), `${dirPath} comes before the wrapper`);
    }
    const wrapper = tree.find((e) => e.path === REX_WRAPPER);
    assert.ok(wrapper?.type === "file");
    assert.equal(wrapper.mode, 0o755);
    assert.equal(wrapper.data.toString(), REX_WRAPPER_SH);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rex wrapper sets REX_SERVER only when it is unset, and passes every argument on", () => {
  const dir = mkdtempSync(join(tmpdir(), "glade-rex-wrapper-"));
  try {
    const fakeRex = join(dir, "rex");
    const wrapper = join(dir, "wrapper.sh");
    writeFileSync(fakeRex, '#!/bin/sh\nprintf "%s|" "$REX_SERVER" "$@"\n', { mode: 0o755 });
    writeFileSync(wrapper, REX_WRAPPER_SH.replaceAll("/opt/glade/rex/rex", fakeRex), { mode: 0o755 });

    const run = (args: string[], env: Record<string, string> = {}) => {
      const options = { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" as const };
      return execFileSync(wrapper, args, options);
    };

    const leafServer = `unix://${REX_SOCKET}`;
    assert.equal(leafServer, "unix:///run/glade/rex.sock");
    assert.equal(run(["ls"]), `${leafServer}|ls|`);
    assert.equal(run(["ls"], { REX_SERVER: "" }), `${leafServer}|ls|`);
    assert.equal(run(["ls"], { REX_SERVER: "devbox" }), "devbox|ls|");
    assert.equal(
      run(["-S", "devbox", "run", "--", "echo", "a b"]),
      `${leafServer}|-S|devbox|run|--|echo|a b|`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
