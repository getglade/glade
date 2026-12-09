import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentJsonSchemaText } from "../src/agent-schema.ts";

const REGENERATE = "run `pnpm gen:protocol` at the repo root and commit the result";

const schemaFile = fileURLToPath(new URL("../schema/agent.json", import.meta.url));
const goPackage = fileURLToPath(new URL("../../../agent/src/protocol/", import.meta.url));
const goGenerated = join(goPackage, "agent.gen.go");

function goGenerateArgs(): string[] {
  const source = readFileSync(join(goPackage, "decode.go"), "utf8");
  const line = source.split("\n").find((l) => l.startsWith("//go:generate "));
  if (!line) {
    throw new Error("decode.go has no //go:generate line");
  }
  return line.slice("//go:generate ".length).trim().split(/\s+/);
}

describe("generated protocol files", () => {
  it("schema/agent.json matches the zod schemas", () => {
    const committed = readFileSync(schemaFile, "utf8");
    assert.ok(
      committed === agentJsonSchemaText(),
      `packages/protocol/schema/agent.json is stale: ${REGENERATE}`,
    );
  });

  it("the agent's Go types match the zod schemas", () => {
    const dir = mkdtempSync(join(tmpdir(), "glade-protocol-"));
    try {
      const freshSchema = join(dir, "agent.json");
      writeFileSync(freshSchema, agentJsonSchemaText());

      const freshGo = join(dir, "agent.gen.go");
      const [command, ...args] = goGenerateArgs();
      const output = args.indexOf("-o");
      args[output + 1] = freshGo;
      args[args.length - 1] = freshSchema;
      execFileSync(command!, args, { cwd: goPackage, stdio: ["ignore", "ignore", "inherit"] });

      const committed = readFileSync(goGenerated, "utf8");
      const fresh = readFileSync(freshGo, "utf8");
      assert.ok(committed === fresh, `agent/src/protocol/agent.gen.go is stale: ${REGENERATE}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
