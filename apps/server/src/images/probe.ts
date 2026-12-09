import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Arch } from "@glade/providers";
import { exec, mustExec } from "./exec.ts";
import type { Libc } from "./rex.ts";

const GLIBC_MIN: [number, number] = [2, 26];

export interface AgentConfig {
  user?: string;
  uid?: number;
  shell?: string;
  startCommand?: string;
}
const CONFIG_LABEL = "dev.glade.config";

export interface ProbeResult {
  arch: Arch;
  /** The image's repository digest, or its ID when it has none (an image built here, never pushed). */
  pinned: string;
  /** The image's ID in the local engine: what the builder runs and builds from. */
  id: string;
  libc: Libc;
  libcDetail: string;
  os: { id?: string; versionId?: string; codename?: string };
  config?: AgentConfig;
  /** ENTRYPOINT then CMD, as `docker run` would run them; undefined when the image sets neither. */
  command?: string[];
}

/**
 * When the probe pulls: `always` refreshes the reference from its registry, and uses the local
 * image only when the pull fails (an image built here and never pushed); `missing` uses the local
 * image when there is one and pulls otherwise, as `docker run` does.
 */
export type PullPolicy = "always" | "missing";

interface Inspected {
  Os?: string;
  Architecture?: string;
  RepoDigests?: string[];
  Config?: {
    Labels?: Record<string, string> | null;
    Entrypoint?: string[] | null;
    Cmd?: string[] | null;
  };
}

export class ContractError extends Error {
  readonly arch: Arch;
  constructor(arch: Arch, message: string) {
    super(`${arch}: ${message}`);
    this.arch = arch;
  }
}

const PROBE = `
for f in /lib/ld-musl-*; do [ -e "$f" ] && echo "musl=$f"; done
for f in /lib/libc.so.6 /lib64/libc.so.6 /lib/*/libc.so.6 /usr/lib/libc.so.6 /usr/lib64/libc.so.6 /usr/lib/*/libc.so.6; do
  if [ -e "$f" ]; then echo "libc=$f"; "$f" 2>/dev/null | { IFS= read -r l; echo "libcv=$l"; }; break; fi
done
if [ -r /etc/os-release ]; then
  while IFS= read -r l; do case "$l" in ID=*|VERSION_ID=*|VERSION_CODENAME=*) echo "os.$l" ;; esac; done < /etc/os-release
fi
echo probe=ok
`;

function parseGlibc(text: string): [number, number] | undefined {
  const m = /release version (\d+)\.(\d+)/.exec(text) ?? /GLIBC (\d+)\.(\d+)/.exec(text);
  if (m) {
    return [Number(m[1]), Number(m[2])];
  }

  let best: [number, number] | undefined;
  for (const v of text.matchAll(/GLIBC_(\d+)\.(\d+)/g)) {
    const cur: [number, number] = [Number(v[1]), Number(v[2])];
    if (!best || cur[0] > best[0] || (cur[0] === best[0] && cur[1] > best[1])) {
      best = cur;
    }
  }
  return best;
}

function unquote(s: string): string {
  return s.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
}

function parseAgentConfig(raw: string): AgentConfig {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error(`${CONFIG_LABEL} label is not JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`${CONFIG_LABEL} label must be a JSON object`);
  }

  const o = v as Record<string, unknown>;
  const out: AgentConfig = {};
  for (const k of Object.keys(o)) {
    if (!["user", "uid", "shell", "startCommand"].includes(k)) {
      throw new Error(`${CONFIG_LABEL}: unknown key "${k}"`);
    }
  }

  if (o.user !== undefined) {
    if (typeof o.user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(o.user)) {
      throw new Error(`${CONFIG_LABEL}: user must be a POSIX user name`);
    }
    if (o.user === "root") {
      throw new Error(`${CONFIG_LABEL}: user must not be root (Rex never runs as root)`);
    }
    out.user = o.user;
  }
  if (o.uid !== undefined) {
    if (typeof o.uid !== "number" || !Number.isInteger(o.uid) || o.uid < 1 || o.uid > 2 ** 31 - 1) {
      throw new Error(`${CONFIG_LABEL}: uid must be a positive integer (not 0: Rex never runs as root)`);
    }
    out.uid = o.uid;
  }
  if (o.shell !== undefined) {
    if (typeof o.shell !== "string" || !o.shell.startsWith("/")) {
      throw new Error(`${CONFIG_LABEL}: shell must be an absolute path`);
    }
    out.shell = o.shell;
  }
  if (o.startCommand !== undefined) {
    if (typeof o.startCommand !== "string") {
      throw new Error(`${CONFIG_LABEL}: startCommand must be a string`);
    }
    out.startCommand = o.startCommand;
  }
  return out;
}

export class Docker {
  readonly bin: string;
  constructor(bin = "docker") {
    this.bin = bin;
  }

  run(args: string[], opts?: Parameters<typeof exec>[2]) {
    return exec(this.bin, args, opts);
  }

  /**
   * An environment for pulling without the operator's registry logins: an empty Docker config, and
   * the current context's engine named outright, since the context lives in the config too.
   */
  private async anonymousEnv(): Promise<NodeJS.ProcessEnv> {
    this.anonymous ??= this.makeAnonymousEnv();
    return this.anonymous;
  }

  private anonymous: Promise<NodeJS.ProcessEnv> | undefined;

  private async makeAnonymousEnv(): Promise<NodeJS.ProcessEnv> {
    const host = await this.run(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    const config = await mkdtemp(join(tmpdir(), "glade-docker-anonymous-"));
    const env: NodeJS.ProcessEnv = { ...process.env, DOCKER_CONFIG: config };
    if (host.code === 0 && host.stdout.trim()) {
      env.DOCKER_HOST = host.stdout.trim();
    }
    return env;
  }
  must(args: string[], opts?: Parameters<typeof exec>[2]) {
    return mustExec(this.bin, args, opts);
  }

  async withContainer<T>(createArgs: string[], fn: (id: string) => Promise<T>): Promise<T> {
    const id = (await this.must(["create", ...createArgs])).stdout.trim();
    try {
      return await fn(id);
    } finally {
      await this.run(["rm", "-f", id]);
    }
  }

  /** The image as the local engine has it for this platform; undefined when it has none. */
  async inspect(source: string, arch: Arch): Promise<Inspected | undefined> {
    const r = await this.run(["image", "inspect", "--platform", `linux/${arch}`, source]);
    if (r.code !== 0) {
      return undefined;
    }
    const [img] = JSON.parse(r.stdout) as Inspected[];
    return img;
  }

  /**
   * Pulls the image as `pull` says, and returns it as the local engine has it for this platform,
   * with the ID that names it in the engine. That ID comes from inspecting it without a platform:
   * with the containerd image store, the ID inspect gives for one platform names no image.
   */
  async fetch(
    source: string,
    arch: Arch,
    pull: PullPolicy = "always",
    anonymous = false,
  ): Promise<{ image: Inspected; id: string }> {
    const platform = `linux/${arch}`;
    let image = pull === "missing" ? await this.inspect(source, arch) : undefined;
    if (!image) {
      const env = anonymous ? await this.anonymousEnv() : undefined;
      const pulled = await this.run(["pull", "-q", "--platform", platform, source], {
        timeoutMs: 600_000,
        env,
      });
      image = await this.inspect(source, arch);
      if (!image) {
        const why = pulled.code === 0 ? "the engine has no image after pulling it" : pulled.stderr.trim();
        throw new ContractError(arch, `cannot pull ${source} for ${platform}: ${why}`);
      }
    }

    const named = await this.run(["image", "inspect", "--format", "{{.Id}}", source]);
    const id = named.stdout.trim();
    if (named.code !== 0 || !id) {
      throw new ContractError(arch, `docker image inspect gave ${source} no ID`);
    }
    return { image, id };
  }

  async probe(
    source: string,
    arch: Arch,
    pull: PullPolicy = "always",
    anonymous = false,
  ): Promise<ProbeResult> {
    const platform = `linux/${arch}`;
    const { image: img, id: imageId } = await this.fetch(source, arch, pull, anonymous);
    if (img.Os !== "linux") {
      throw new ContractError(arch, `image OS is ${img.Os}, not linux`);
    }
    if (img.Architecture !== arch) {
      throw new ContractError(arch, `image architecture is ${img.Architecture}, not ${arch}`);
    }
    const pinned = img.RepoDigests?.[0] ?? imageId;
    const command = imageCommand(img.Config);

    let config: AgentConfig | undefined;
    const label = img.Config?.Labels?.[CONFIG_LABEL];
    if (label !== undefined) {
      try {
        config = parseAgentConfig(label);
      } catch (e) {
        throw new ContractError(arch, (e as Error).message);
      }
    }

    const createArgs = [
      "--platform",
      platform,
      "--network",
      "none",
      "--user",
      "0:0",
      "--entrypoint",
      "/bin/sh",
      imageId,
      "-c",
      PROBE,
    ];
    return this.withContainer(createArgs, async (id) => {
      const r = await this.run(["start", "-a", id], { timeoutMs: 60_000 });
      if (!r.stdout.includes("probe=ok")) {
        let why: string;
        if (/no such file|not found|ENOENT/i.test(r.stderr)) {
          why = "/bin/sh is missing";
        } else {
          const detail = r.stderr.trim() || `exit ${r.code}`;
          why = `/bin/sh failed: ${detail}`;
        }
        throw new ContractError(arch, why);
      }

      const kv = new Map<string, string>();
      for (const line of r.stdout.split("\n")) {
        const i = line.indexOf("=");
        if (i > 0 && !kv.has(line.slice(0, i))) {
          kv.set(line.slice(0, i), line.slice(i + 1));
        }
      }
      const os = {
        id: kv.has("os.ID") ? unquote(kv.get("os.ID")!) : undefined,
        versionId: kv.has("os.VERSION_ID") ? unquote(kv.get("os.VERSION_ID")!) : undefined,
        codename: kv.get("os.VERSION_CODENAME") ? unquote(kv.get("os.VERSION_CODENAME")!) : undefined,
      };

      const musl = kv.get("musl");
      if (musl) {
        return { arch, pinned, id: imageId, libc: "musl" as const, libcDetail: musl, os, config, command };
      }
      const libcPath = kv.get("libc");
      if (!libcPath) {
        throw new ContractError(arch, "neither musl (/lib/ld-musl-*) nor glibc (libc.so.6) found");
      }

      let ver = parseGlibc(kv.get("libcv") ?? "");
      if (!ver) {
        const dir = await mkdtemp(join(tmpdir(), "glade-libc-"));
        try {
          await this.must(["cp", "-L", `${id}:${libcPath}`, join(dir, "libc.so.6")]);
          const libc = await readFile(join(dir, "libc.so.6"));
          ver = parseGlibc(libc.toString("latin1"));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      if (!ver) {
        throw new ContractError(arch, `cannot tell the glibc version of ${libcPath}`);
      }
      const tooOld = ver[0] < GLIBC_MIN[0] || (ver[0] === GLIBC_MIN[0] && ver[1] < GLIBC_MIN[1]);
      if (tooOld) {
        const message = `glibc ${ver.join(".")} is older than ${GLIBC_MIN.join(".")}, which Rex needs`;
        throw new ContractError(arch, message);
      }
      const libcDetail = ver.join(".");
      return { arch, pinned, id: imageId, libc: "glibc" as const, libcDetail, os, config, command };
    });
  }

  async checkRex(image: string, arch: Arch, rexPath: string): Promise<string> {
    const createArgs = [
      "--platform",
      `linux/${arch}`,
      "--network",
      "none",
      "--user",
      "0:0",
      "--entrypoint",
      "/glade-rex-check",
      image,
      ...REX_CHECK_ARGS,
    ];
    return this.withContainer(createArgs, async (id) => {
      await this.must(["cp", rexPath, `${id}:/glade-rex-check`]);
      const r = await this.run(["start", "-a", id], { timeoutMs: 60_000 });
      const out = `${r.stdout}${r.stderr}`.trim();
      if (r.code !== 0) {
        const command = `rex ${REX_CHECK_ARGS.join(" ")}`;
        throw new ContractError(arch, `${command} failed in the image (exit ${r.code}): ${out}`);
      }
      return out.split("\n")[0] ?? "";
    });
  }
}

/** ENTRYPOINT then CMD: what `docker run` runs when given no command of its own. */
function imageCommand(config: Inspected["Config"]): string[] | undefined {
  const command = [...(config?.Entrypoint ?? []), ...(config?.Cmd ?? [])];
  if (command.length === 0) {
    return undefined;
  }
  return command;
}

// Rex 1.0.1 has no `--version` flag ("unknown flag"); `rex version` only prints the version, as Rex's install script uses it.
const REX_CHECK_ARGS = ["version"];
