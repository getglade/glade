import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgent } from "../../src/images/setup.ts";

test("an agent built ahead of time is used as it is, with its version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "glade-agent-dist-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "glade-agent-linux-amd64"), "");
  writeFileSync(join(dir, "glade-agent-linux-arm64"), "");
  writeFileSync(join(dir, "VERSION"), "abc1234\n");

  const agent = buildAgent(["amd64", "arm64"], dir);

  assert.deepEqual(agent.binaries, {
    amd64: join(dir, "glade-agent-linux-amd64"),
    arm64: join(dir, "glade-agent-linux-arm64"),
  });
  assert.equal(agent.version, "abc1234");
});

test("an agent built ahead of time without a binary for an arch fails, naming it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "glade-agent-dist-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "glade-agent-linux-amd64"), "");
  writeFileSync(join(dir, "VERSION"), "abc1234\n");

  assert.throws(() => buildAgent(["amd64", "arm64"], dir), /glade-agent-linux-arm64/);
});

test("an agent built ahead of time without a VERSION fails", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "glade-agent-dist-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "glade-agent-linux-amd64"), "");

  assert.throws(() => buildAgent(["amd64"], dir), /VERSION/);
});
