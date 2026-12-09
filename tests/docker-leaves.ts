import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { after, before } from "node:test";
import { createExtensionHost } from "../apps/server/src/extensions/host.ts";
import { ImageBuilder } from "../apps/server/src/images/index.ts";
import type { Arch, RunResult } from "@glade/providers";
import extension, { failBootFlag } from "./fixtures/e2e-extension.ts";
import { Harness, until, type ConfigExtension, type HarnessOptions, type LogLine } from "./harness.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PROVIDER = join(ROOT, "examples/provider-docker/index.ts");
const SOURCE = "docker.io/library/alpine:3.23";
const LEAF_SOURCE = `glade-agent-e2e:${randomBytes(4).toString("hex")}`;
/** Where the image builder keeps what it builds (`registry: local`). */
const builds = (source: string) => `glade-local/${source.replace(":", "-")}`;

interface DockerRun {
  input?: string;
  timeoutMs?: number;
}

function runDocker(args: string[], opts: DockerRun = {}): Promise<RunResult> {
  return new Promise((done, reject) => {
    const stdin = opts.input === undefined ? "ignore" : "pipe";
    const child = spawn("docker", args, { stdio: [stdin, "pipe", "pipe"], timeout: opts.timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => {
      stdout += d;
    });
    child.stderr!.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    child.stdin?.end(opts.input);
  });
}

/** The Docker CLI: `run` returns whatever it exits with, `must` throws on a failure. */
export const docker = {
  run: runDocker,
  async must(args: string[], opts: DockerRun = {}): Promise<RunResult> {
    const r = await runDocker(args, opts);
    if (r.code !== 0) {
      throw new Error(`docker ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return r;
  },
};
/** The extensions every Docker suite runs with, as a config file names them: by path. */
/** The e2e extension's flag files: how a test tells the extension, in the server's process, what to do. */
const FLAGS = mkdtempSync("/tmp/rsv-flags-");
export const CONFIG_EXTENSIONS: ConfigExtension[] = [
  { module: join(ROOT, "tests/fixtures/e2e-extension.ts"), config: { flags: FLAGS } },
];

export const USER = "dev";
export const IMAGE_CONFIG = {
  user: USER,
  uid: 1001,
  startCommand: `echo "start command ran as $(id -un) in $PWD" > /tmp/start-command`,
};

let arch: Arch = "arm64";
let image: Promise<string> | undefined;

export function useDocker() {
  before(async () => {
    const v = await docker.run(["version", "--format", "{{.Server.Arch}}"]).catch((e: Error) => {
      return { code: 127, stdout: "", stderr: e.message };
    });
    if (v.code !== 0) {
      const why = v.stderr.trim() || v.stdout.trim();
      throw new Error(`can't reach Docker (${why}); start Docker`);
    }
    arch = v.stdout.trim() === "arm64" ? "arm64" : "amd64";
  });
  after(async () => {
    await removeImage(LEAF_SOURCE);
    rmSync(FLAGS, { recursive: true, force: true });
  });
}

/** Removes a source image and the leaf images built from it. */
async function removeImage(source: string): Promise<void> {
  const built = await docker.run(["image", "ls", "-q", "--filter", `reference=${builds(source)}`]);
  const ids = [...new Set(built.stdout.split("\n").filter(Boolean))];
  await docker.run(["image", "rm", "-f", source, ...ids]);
}

/** The welcome example's image, built from its folder as its image:build script does. */
export const WELCOME_IMAGE = `glade-welcome-e2e:${randomBytes(4).toString("hex")}`;
const WELCOME_DATA = mkdtempSync("/tmp/rsv-welcome-");
/** The welcome example as a config file names it, with its users in a file of this run's own. */
export const WELCOME_EXTENSION: ConfigExtension = {
  module: join(ROOT, "examples/extensions/welcome/index.ts"),
  config: { image: WELCOME_IMAGE, database: join(WELCOME_DATA, "users.sqlite") },
};

export async function buildWelcomeImage(): Promise<void> {
  const folder = join(ROOT, "examples/extensions/welcome/image");
  await docker.must(["build", "--quiet", "-t", WELCOME_IMAGE, folder], { timeoutMs: 600_000 });
}

export async function removeWelcomeImage(): Promise<void> {
  await removeImage(WELCOME_IMAGE);
  rmSync(WELCOME_DATA, { recursive: true, force: true });
}

/** The server's image builder, keeping its builds in this engine for the Docker provider. */
function localBuilder(): ImageBuilder {
  return new ImageBuilder({
    keepLocal: true,
    agent: { [arch]: join(ROOT, `agent/dist/glade-agent-linux-${arch}`) },
    arches: [arch],
  });
}

function leafImage(): Promise<string> {
  image ??= buildLeafImage();
  return image;
}

/** Builds the leaf image as the server builds any image: from a source, with its `dev.glade.config` label. */
async function buildLeafImage(): Promise<string> {
  const agentPath = join(ROOT, `agent/dist/glade-agent-linux-${arch}`);
  if (!existsSync(agentPath)) {
    throw new Error(`${agentPath} is missing: run agent/build.sh first (pnpm test:docker does)`);
  }

  const dockerfile = [`FROM ${SOURCE}`, "RUN apk add --no-cache socat", "COPY . /opt/glade/hooks.d/", ""];
  const label = `dev.glade.config=${JSON.stringify(IMAGE_CONFIG)}`;
  const platform = `linux/${arch}`;
  const hooks = join(ROOT, "tests/fixtures/leaf-hooks");
  const args = [
    "build",
    "--quiet",
    "--platform",
    platform,
    "--label",
    label,
    "-t",
    LEAF_SOURCE,
    "-f",
    "-",
    hooks,
  ];
  await docker.must(args, {
    input: dockerfile.join("\n"),
    timeoutMs: 600_000,
  });

  const built = await localBuilder().build(LEAF_SOURCE, {
    name: LEAF_SOURCE,
    tag: "leaf",
    pull: "missing",
  });
  const [artifact] = built.artifacts;
  if (!artifact) {
    throw new Error(`building ${LEAF_SOURCE} made no image`);
  }
  return artifact.ref;
}

export interface HookRun {
  leafId: string;
  phase: string;
  hook: string;
  ok: boolean;
  exitCode: number;
  output: string;
}

export const container = (leafId: string) => `glade-leaf-${leafId}`;

export async function inLeaf(leafId: string, cmd: string[], opts: { user?: string; input?: string } = {}) {
  const interactive = opts.input === undefined ? [] : ["-i"];
  const args = ["exec", ...interactive, "-u", opts.user ?? "root", container(leafId), ...cmd];
  return docker.run(args, { input: opts.input, timeoutMs: 360_000 });
}

export async function inLeafOk(leafId: string, cmd: string[], opts: { user?: string } = {}): Promise<string> {
  const r = await inLeaf(leafId, cmd, opts);
  if (r.code !== 0) {
    const output = r.stderr.trim() || r.stdout.trim();
    throw new Error(`${cmd.join(" ")} in ${leafId} exited ${r.code}: ${output}`);
  }
  return r.stdout;
}

export async function leafFile(leafId: string, path: string): Promise<string> {
  const r = await docker.must(["cp", `${container(leafId)}:${path}`, "-"]);
  const tar = Buffer.from(r.stdout, "latin1");
  const sizeField = tar.subarray(124, 136).toString().replace(/\0.*$/s, "").trim();
  const size = parseInt(sizeField, 8);
  return tar.subarray(512, 512 + size).toString("utf8");
}

export async function agentEnv(leafId: string): Promise<Record<string, string>> {
  const text = await leafFile(leafId, "/run/glade/env");
  const lines = text.split("\n").filter((l) => l.includes("="));
  const pairs = lines.map((l) => {
    const i = l.indexOf("=");
    return [l.slice(0, i), l.slice(i + 1)];
  });
  return Object.fromEntries(pairs);
}

export async function containerState(leafId: string): Promise<{ Status: string; StartedAt: string }> {
  const r = await docker.must(["inspect", "--format", "{{json .State}}", container(leafId)]);
  return JSON.parse(r.stdout);
}

export function containersOf(leafIds: Set<string>): string[] {
  const args = ["ps", "-a", "--filter", "label=dev.glade.leaf", "--format", '{{.Label "dev.glade.leaf"}}'];
  const out = execFileSync("docker", args, { encoding: "utf8" });
  return out.split("\n").filter((id) => id && leafIds.has(id));
}

function providerProcesses(): string[] {
  const out = execFileSync("ps", ["-axww", "-o", "ppid=,pid=,command="], { encoding: "utf8" });
  return out.split("\n").filter((l) => {
    const ppid = Number(l.trim().split(/\s+/)[0]);
    return ppid === process.pid && l.includes("docker exec -i") && l.includes("glade-agent attach");
  });
}

/** Has the leaf's boot hook fail (true) or work again (false), from its next start on. */
export function failBootOf(leafId: string, fail: boolean) {
  const flag = failBootFlag(FLAGS, leafId);
  if (fail) {
    writeFileSync(flag, "");
  } else {
    rmSync(flag, { force: true });
  }
}

export async function dockerHarness(
  channel: "dial-home" | "stdio",
  extra: Partial<HarnessOptions> = {},
): Promise<Harness> {
  return Harness.start({
    noAutostart: true,
    providers: [{ name: "docker", provider: PROVIDER, config: { channel, stopTimeoutS: 5 } }],
    agentUrl: "http://host.docker.internal:{port}",
    extensions: async ({ store, publicUrl }) => {
      return createExtensionHost({
        db: store.db,
        extensions: [{ module: extension, config: { flags: FLAGS } }],
        publicUrl,
      });
    },
    image: async () => {
      const ref = await leafImage();
      return { source: LEAF_SOURCE, artifacts: [{ kind: "oci", ref, arch }] };
    },
    builder: localBuilder,
    ...extra,
  });
}

const fromFixture = (l: LogLine, what: string) => l.logger === "glade.ext.e2e" && l.message === what;

/** Each leaf.start the e2e extension saw, from its log. */
export function startsSeen(h: Harness, leafId: string): string[] {
  const lines = h.log.filter((l) => fromFixture(l, "Saw leaf.start") && l.leafId === leafId);
  return lines.map((l) => String(l.reason));
}

const isHookResult = (l: LogLine) => {
  return l.logger === "glade.leaves" && typeof l.hook === "string" && typeof l.phase === "string";
};

export function hookRuns(h: Harness, leafId: string, from = 0): HookRun[] {
  const lines = h.log.slice(from).filter((l) => isHookResult(l) && l.leafId === leafId);
  return lines.map((l) => ({
    leafId,
    phase: String(l.phase),
    hook: String(l.hook),
    ok: l.level === "info",
    exitCode: Number(l.exitCode),
    output: typeof l.output === "string" ? l.output : "",
  }));
}

function leavesCreated(h: Harness): Set<string> {
  const created = h.log.filter((l) => l.logger === "glade.leaves" && /created on/.test(l.message));
  return new Set(created.map((l) => String(l.leafId)));
}

export async function stopAndCheck(h: Harness) {
  const ids = leavesCreated(h);
  await h.stop();
  await until(
    async () => providerProcesses().length === 0,
    10_000,
    () => `provider processes outlived the harness:\n${providerProcesses().join("\n")}`,
  );

  const left = containersOf(ids);
  for (const id of left) {
    await docker.run(["rm", "-f", container(id)]);
  }
  assert.deepEqual(left, [], "the harness left containers behind");
}
