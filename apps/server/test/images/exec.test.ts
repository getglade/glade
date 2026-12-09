import { test } from "node:test";
import assert from "node:assert/strict";
import { exec } from "../../src/images/exec.ts";

test("a child that writes without end is stopped, not held in memory", async () => {
  const r = await exec("sh", ["-c", "yes"], { timeoutMs: 30_000 });
  assert.notEqual(r.code, 0);
  assert.equal(r.stdout, "");
});

test("a child that exits before reading its input doesn't end the process", async () => {
  const r = await exec("sh", ["-c", "exit 3"], { input: Buffer.alloc(16 * 1024 * 1024) });
  assert.equal(r.code, 3);
});
