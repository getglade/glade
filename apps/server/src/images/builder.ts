import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger } from "@glade/log";
import type { Arch, ImageArtifact } from "@glade/providers";
import { gladeTree, WELCOME_LINK, WELCOME_PROFILE } from "./tree.ts";
import { ContractError, Docker, type AgentConfig, type ProbeResult, type PullPolicy } from "./probe.ts";
import { fetchRexRelease, rexBinary, type RexRelease } from "./rex.ts";
import { tarGz, type TarEntry } from "./tar.ts";

const log = getLogger("image-builder");

export interface BuilderOptions {
  /** Where OCI images are pushed: host[:port]/path. */
  registry?: string;
  /**
   * Keep OCI images in this Docker engine instead of pushing them: each artifact's ref is the
   * image's ID, which only a provider on the same engine can run. Ignored when `registry` is set.
   */
  keepLocal?: boolean;
  agent: Partial<Record<Arch, string>>;
  agentVersion?: string;
  arches?: Arch[];
  workDir?: string;
  /** Put the welcome screen in images: /etc/profile.d/90-glade-welcome.sh and `welcome`. Default true. */
  welcome?: boolean;
}

export interface ArchReport {
  arch: Arch;
  pinned: string;
  libc: "musl" | "glibc";
  libcDetail: string;
  rex: string;
  config?: AgentConfig;
  command?: string[];
  oci?: { ref: string };
}
export interface BuildResult {
  source: string;
  rexVersion: string;
  artifacts: ImageArtifact[];
  /** The source's ENTRYPOINT then CMD, which sessions on the image run; undefined for a shell. */
  command?: string[];
  arches: ArchReport[];
}

export interface BuildOptions {
  name: string;
  tag: string;
  /** Default `always`: see PullPolicy. */
  pull?: PullPolicy;
  /** Pull without the operator's registry logins: for an image an owner registered. */
  anonymous?: boolean;
}

export class BuildError extends Error {}

export function slug(s: string): string {
  const dashed = s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const single = dashed.replace(/[._-]{2,}/g, "-");
  const trimmed = single.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return trimmed.slice(0, 64) || "image";
}

function derivedImageContext(opts: {
  source: string;
  probe: Pick<ProbeResult, "arch" | "pinned" | "libc">;
  tree: TarEntry[];
  rexVersion: string;
  agentVersion: string | undefined;
}): Buffer {
  const { source, probe, tree, rexVersion, agentVersion } = opts;
  const welcome = tree.some((e) => e.path === WELCOME_PROFILE);
  const labels = [
    `dev.glade.source=${JSON.stringify(source)}`,
    `dev.glade.rex=${JSON.stringify(rexVersion)}`,
    `dev.glade.libc=${probe.libc}`,
  ];
  if (agentVersion) {
    labels.push(`dev.glade.agent=${JSON.stringify(agentVersion)}`);
  }

  const copies = [`COPY opt/glade /opt/glade`, `COPY usr /usr`];
  const usr: TarEntry[] = [
    { type: "symlink", path: "usr/local/bin/glade", target: "/opt/glade/bin/glade-agent" },
  ];
  if (welcome) {
    copies.push(`COPY ${WELCOME_PROFILE} /${WELCOME_PROFILE}`);
    usr.push({ type: "symlink", path: WELCOME_LINK, target: "/opt/glade/bin/glade-agent" });
  }

  const dockerfile = [
    `FROM --platform=linux/${probe.arch} ${probe.pinned}`,
    ...copies,
    `USER 0:0`,
    `LABEL ${labels.join(" ")}`,
    `ENTRYPOINT ["/opt/glade/bin/glade-agent", "daemon"]`,
    `CMD []`,
    "",
  ].join("\n");

  return tarGz([
    { type: "file", path: "Dockerfile", mode: 0o644, data: Buffer.from(dockerfile) },
    ...tree,
    ...usr,
  ]);
}

export class ImageBuilder {
  private readonly opts: BuilderOptions;
  private readonly docker = new Docker();
  private readonly workDir: string;
  private release?: { at: number; value: RexRelease };

  constructor(opts: BuilderOptions) {
    if (opts.registry !== undefined && (!opts.registry || /\s|:\/\//.test(opts.registry))) {
      throw new Error("image builder: `registry` is host[:port]/path, with no scheme");
    }
    this.opts = opts;
    this.workDir = opts.workDir ?? join(tmpdir(), "glade-image-builder");
  }

  get arches(): Arch[] {
    return this.opts.arches ?? (Object.keys(this.opts.agent) as Arch[]);
  }

  /**
   * The ID of the image a reference names, for the first architecture this builder builds: the
   * engine's own copy when it has one, else the one it pulls, as `docker run` finds an image.
   */
  async resolve(source: string): Promise<string> {
    const arch = this.arches[0];
    if (!arch) {
      throw new Error("image builder: no architectures to build for");
    }
    const { id } = await this.docker.fetch(source, arch, "missing");
    return id;
  }

  private async rexRelease(): Promise<RexRelease> {
    if (!this.release || Date.now() - this.release.at > 10 * 60_000) {
      const at = Date.now();
      const value = await fetchRexRelease();
      this.release = { at, value };
    }
    return this.release.value;
  }

  async build(source: string, opts: BuildOptions): Promise<BuildResult> {
    const release = await this.rexRelease();
    const reports: ArchReport[] = [];
    const errors: string[] = [];
    for (const arch of this.arches) {
      try {
        reports.push(await this.buildArch(source, arch, release, opts));
      } catch (e) {
        if (!(e instanceof ContractError)) {
          throw e;
        }
        errors.push(e.message);
      }
    }
    if (errors.length) {
      throw new BuildError(`${source} does not meet the image contract: ${errors.join("; ")}`);
    }

    const artifacts: ImageArtifact[] = [];
    for (const r of reports) {
      if (r.oci) {
        artifacts.push({ kind: "oci", ref: r.oci.ref, arch: r.arch });
      }
    }
    const command = reports[0]?.command;
    return {
      source,
      rexVersion: release.version,
      artifacts,
      ...(command ? { command } : {}),
      arches: reports,
    };
  }

  private async check(
    source: string,
    arch: Arch,
    release?: RexRelease,
    pull?: PullPolicy,
    anonymous?: boolean,
  ) {
    release ??= await this.rexRelease();
    const probe = await this.docker.probe(source, arch, pull, anonymous);
    const rex = await rexBinary(release, arch, probe.libc, join(this.workDir, "cache"));
    const rexOut = await this.docker.checkRex(probe.id, arch, rex.path);
    log.info("{source} {arch}: {libc} {detail}, {rex}", {
      source,
      arch,
      libc: probe.libc,
      detail: probe.libcDetail,
      rex: rexOut,
    });
    return { probe, rex, rexOut };
  }

  private async buildArch(
    source: string,
    arch: Arch,
    release: RexRelease,
    opts: BuildOptions,
  ): Promise<ArchReport> {
    const agentPath = this.opts.agent[arch];
    if (!agentPath || !existsSync(agentPath)) {
      throw new Error(`image builder: no glade-agent binary for ${arch}`);
    }

    const { probe, rex, rexOut } = await this.check(source, arch, release, opts.pull, opts.anonymous);
    const tree = await gladeTree({
      agentPath,
      rexPath: rex.path,
      config: probe.config,
      welcome: this.opts.welcome,
    });
    const report: ArchReport = {
      arch,
      pinned: probe.pinned,
      libc: probe.libc,
      libcDetail: probe.libcDetail,
      rex: rexOut,
      config: probe.config,
      ...(probe.command ? { command: probe.command } : {}),
    };

    if (this.opts.registry || this.opts.keepLocal) {
      const ref = await this.ociImage(source, probe, tree, release.version, opts);
      report.oci = { ref };
    }
    return report;
  }

  /**
   * Builds the derived image from the probed image's ID, through a tag of its own: BuildKit looks a
   * tag up in the engine first but takes a digest as a registry reference, so an image built here
   * and never pushed can only be named by a tag. Then pushes it, or keeps it here (`keepLocal`).
   */
  private async ociImage(
    source: string,
    probe: ProbeResult,
    tree: TarEntry[],
    rexVersion: string,
    opts: BuildOptions,
  ): Promise<string> {
    const registry = this.opts.registry?.replace(/\/+$/, "");
    const repo = `${registry ?? "glade-local"}/${slug(opts.name)}`;
    const tagged = `${repo}:${slug(opts.tag)}-${probe.arch}`;
    const from = `glade-build-from:${randomBytes(6).toString("hex")}`;

    await this.docker.must(["tag", probe.id, from]);
    try {
      const context = derivedImageContext({
        source,
        probe: { ...probe, pinned: from },
        tree,
        rexVersion,
        agentVersion: this.opts.agentVersion,
      });
      const buildArgs = [
        "build",
        "--quiet",
        "--platform",
        `linux/${probe.arch}`,
        "--provenance=false",
        "--sbom=false",
        "-t",
        tagged,
        "-",
      ];
      await this.docker.must(buildArgs, { input: context, timeoutMs: 600_000 });
    } finally {
      await this.docker.run(["image", "rm", from]);
    }

    if (!registry) {
      const inspect = await this.docker.must(["image", "inspect", "--format", "{{.Id}}", tagged]);
      const id = inspect.stdout.trim();
      log.info("built {tagged} ({id}), kept in this engine", { tagged, id });
      return id;
    }

    try {
      const push = await this.docker.must(["push", tagged], { timeoutMs: 600_000 });
      const digest = /digest: (sha256:[0-9a-f]{64})/.exec(push.stdout)?.[1];
      if (!digest) {
        throw new Error(`docker push ${tagged}: no digest in its output: ${push.stdout.trim()}`);
      }
      log.info("pushed {ref}", { ref: `${repo}@${digest}` });
      return `${repo}@${digest}`;
    } finally {
      await this.docker.run(["image", "rm", tagged]);
    }
  }
}
