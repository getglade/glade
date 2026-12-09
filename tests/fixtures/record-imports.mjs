// Records every module the process resolves, and writes their URLs to RECORD_IMPORTS_TO as it exits.
// Load with `node --import`: ESM resolves and loads a program's whole static import graph before
// running any of it, so the record is complete even when the program exits at once.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const seen = new Set();

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    seen.add(resolved.url);
    return resolved;
  },
});

process.on("exit", () => {
  writeFileSync(process.env.RECORD_IMPORTS_TO, JSON.stringify([...seen]));
});
