import type { PrebuiltImage } from "@glade/config";
import { setupLogging } from "@glade/log";
import { ImageBuilder } from "./images/builder.ts";
import { parseBuildArgs, USAGE, UsageError, type BuildArgs } from "./images/prebuild.ts";
import { buildAgent } from "./images/setup.ts";

setupLogging({ to: "stderr" });

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function argsOrExit(): BuildArgs {
  try {
    return parseBuildArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      return fail(`${e.message}\n\n${USAGE}`);
    }
    throw e;
  }
}

function buildTag(): string {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

const args = argsOrExit();

let builder: ImageBuilder;
try {
  const agent = buildAgent(args.arches);
  builder = new ImageBuilder({
    registry: args.registry,
    keepLocal: args.local,
    agent: agent.binaries,
    agentVersion: agent.version,
    arches: args.arches,
    welcome: args.welcome,
  });
} catch (e) {
  fail((e as Error).message);
}

try {
  const result = await builder.build(args.source, { name: args.name, tag: buildTag() });
  const entry: PrebuiltImage = { name: args.name, artifacts: result.artifacts };
  if (result.command) {
    entry.command = result.command;
  }
  console.log(JSON.stringify(entry, null, 2));
} catch (e) {
  fail(`Building ${args.source} failed: ${(e as Error).message}`);
}
