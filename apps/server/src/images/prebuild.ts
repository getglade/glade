import { parseArgs } from "node:util";
import { IMAGE_NAME } from "@glade/config";
import type { Arch } from "@glade/providers";
import { slug } from "./builder.ts";

export const USAGE = [
  "Usage: pnpm image:build <source> [--name N] [--arch amd64,arm64] (--registry host/path | --local)",
  "                        [--no-welcome]",
  "",
  "  <source>          the OCI reference to build from, e.g. alpine:3.23",
  "  --name N          the image's name in the config; default the source, e.g. alpine-3.23",
  "  --arch A[,B]      amd64, arm64 or both; default this machine's",
  "  --registry R      push to R (host[:port]/path) and name each artifact by digest",
  "  --local           keep the images in this Docker engine, for another tool to push",
  "  --no-welcome      leave out the welcome screen",
].join("\n");

export class UsageError extends Error {}

export interface BuildArgs {
  source: string;
  name: string;
  arches: Arch[];
  registry: string | undefined;
  local: boolean;
  welcome: boolean;
}

function hostArch(): Arch {
  if (process.arch === "arm64") {
    return "arm64";
  }
  if (process.arch === "x64") {
    return "amd64";
  }
  throw new UsageError(`This machine is ${process.arch}: name an arch with --arch amd64 or --arch arm64`);
}

function archesOf(value: string | undefined): Arch[] {
  if (value === undefined) {
    return [hostArch()];
  }
  const arches: Arch[] = [];
  for (const part of value.split(",")) {
    const arch = part.trim();
    if (arch !== "amd64" && arch !== "arm64") {
      throw new UsageError(`--arch takes amd64, arm64 or both, not "${arch}"`);
    }
    if (!arches.includes(arch)) {
      arches.push(arch);
    }
  }
  return arches;
}

export function parseBuildArgs(argv: string[]): BuildArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        arch: { type: "string" },
        registry: { type: "string" },
        local: { type: "boolean", default: false },
        "no-welcome": { type: "boolean", default: false },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }

  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    throw new UsageError("Name one source image, e.g. alpine:3.23");
  }
  const source = positionals[0]!;

  if (values.registry !== undefined && values.local) {
    throw new UsageError("Give --registry or --local, not both");
  }
  if (values.registry === undefined && !values.local) {
    throw new UsageError(
      "Say where the image goes: --registry host/path, or --local to keep it in this engine",
    );
  }
  if (values.registry !== undefined && !values.registry.trim()) {
    throw new UsageError("--registry needs a value: host[:port]/path");
  }

  const name = values.name ?? slug(source);
  if (!IMAGE_NAME.test(name)) {
    throw new UsageError(
      `--name "${name}" must be 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit`,
    );
  }

  return {
    source,
    name,
    arches: archesOf(values.arch),
    registry: values.registry,
    local: values.local,
    welcome: !values["no-welcome"],
  };
}
