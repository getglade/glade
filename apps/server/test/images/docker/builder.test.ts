import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { BuildError, ImageBuilder, type BuildResult } from "../../../src/images/index.ts";
import { agentBinary, type Arch } from "./agent.ts";

const REGISTRY = registry();
const ARCHES = (process.env.GLADE_TEST_ARCHES ?? "arm64,amd64").split(",") as Arch[];
const WORK = join(tmpdir(), `glade-ib-test-${process.pid}`);

function registry(): string {
  const value = process.env.GLADE_TEST_REGISTRY;
  if (!value) {
    throw new Error(
      "GLADE_TEST_REGISTRY isn't set: run this suite with `pnpm test:docker`, or through scripts/with-test-registry.sh",
    );
  }
  return value;
}

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("image builder", () => {
  let builder: ImageBuilder;
  const pulled: string[] = [];

  function builderFor(arches: typeof ARCHES): ImageBuilder {
    return new ImageBuilder({
      registry: REGISTRY,
      agent: Object.fromEntries(arches.map((a) => [a, agentBinary(a)])),
      arches,
      workDir: WORK,
    });
  }

  before(() => {
    builder = builderFor(ARCHES);
  });
  after(() => {
    for (const ref of pulled) {
      execFileSync("docker", ["image", "rm", "-f", ref], { stdio: "ignore" });
    }
    rmSync(WORK, { recursive: true, force: true });
  });

  function checkResult(r: BuildResult) {
    for (const arch of ARCHES) {
      const oci = r.artifacts.find((a) => a.kind === "oci" && a.arch === arch);
      assert.ok(
        oci && oci.ref.startsWith(`${REGISTRY}/`) && /@sha256:[0-9a-f]{64}$/.test(oci.ref),
        `oci artifact for ${arch}`,
      );
    }
  }

  /** Boots the image as a leaf would, on the stdio channel, and checks what the builder put in it. */
  async function runImage(ref: string, arch: string) {
    pulled.push(ref);
    const boot = ["-e", "GLADE_LEAF=leaf_built", "-e", "GLADE_CHANNEL=stdio"];
    const id = docker("run", "-d", "--platform", `linux/${arch}`, ...boot, ref);
    try {
      const pid1 = docker("exec", id, "cat", "/proc/1/cmdline").replaceAll("\0", " ").trim();
      const agent = docker("exec", id, "/opt/glade/bin/glade-agent", "version");
      const rex = docker("exec", id, "/opt/glade/rex/rex", "version");
      const hooks = spawnSync("docker", ["exec", id, "test", "-e", "/opt/glade/hooks.d"]);
      assert.match(pid1, /glade-agent daemon/);
      assert.match(agent, /^glade-agent \S+ \(protocol \d+\)$/);
      assert.match(rex, /^rex \d/);
      assert.notEqual(hooks.status, 0, "the builder added hooks: an image has only its source's");
      await agentListens(id);
    } finally {
      docker("rm", "-f", id);
    }
  }

  /** The agent in the image came up and waits for the gateway on its socket. Rex starts once a gateway answers: tests/docker-leaf.test.ts. */
  async function agentListens(id: string) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const probe = spawnSync("docker", ["exec", id, "test", "-S", "/run/glade/agent.sock"]);
      if (probe.status === 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.fail(`the agent never listened in ${id}:\n${docker("logs", id)}`);
  }

  it("accepts alpine:3 (musl), builds an image per arch, and the image runs", async () => {
    const r = await builder.build("alpine:3", { name: "alpine", tag: "t1" });
    checkResult(r);
    for (const rep of r.arches) {
      assert.equal(rep.libc, "musl");
    }
    for (const a of r.artifacts) {
      if (a.kind === "oci") {
        await runImage(a.ref, a.arch);
      }
    }
  });

  it("accepts debian:bookworm-slim (glibc 2.36) and the image runs", async () => {
    const r = await builder.build("debian:bookworm-slim", { name: "debian", tag: "t1" });
    checkResult(r);
    for (const rep of r.arches) {
      assert.equal(rep.libc, "glibc");
    }
    for (const a of r.artifacts) {
      if (a.kind === "oci") {
        await runImage(a.ref, a.arch);
      }
    }
  });

  it("rejects busybox:glibc because Rex does not run in it", async () => {
    await assert.rejects(builder.build("busybox:glibc", { name: "busybox", tag: "t1" }), (e: Error) => {
      assert.ok(e instanceof BuildError);
      assert.match(e.message, /rex version failed in the image/);
      return true;
    });
  });

  it("writes /opt/glade/agent.json from the dev.glade.config label, and rejects a bad label", async () => {
    const good = `${REGISTRY}/labelled:good`;
    const bad = `${REGISTRY}/labelled:bad`;
    const arch = ARCHES[0]!;
    for (const [ref, label] of [
      [good, '{"user":"dev","uid":1001,"shell":"/bin/sh","startCommand":"echo hi"}'],
      [bad, '{"user":"root!","uid":0}'],
    ] as const) {
      const buildArgs = ["build", "-q", "--platform", `linux/${arch}`, "--provenance=false", "-t", ref, "-"];
      execFileSync("docker", buildArgs, {
        input: `FROM alpine:3\nLABEL dev.glade.config='${label}'\n`,
        stdio: ["pipe", "ignore", "inherit"],
      });
      docker("push", "-q", ref);
      pulled.push(ref);
    }

    const b = builderFor([arch]);
    const r = await b.build(good, { name: "labelled", tag: "t1" });
    const oci = r.artifacts.find((a) => a.kind === "oci")!;
    pulled.push(oci.ref);
    const json = docker(
      "run",
      "--rm",
      "--platform",
      `linux/${arch}`,
      "--entrypoint",
      "cat",
      oci.ref,
      "/opt/glade/agent.json",
    );
    assert.deepEqual(JSON.parse(json), { user: "dev", uid: 1001, shell: "/bin/sh", startCommand: "echo hi" });

    await assert.rejects(
      b.build(bad, { name: "labelled", tag: "t2" }),
      /dev\.glade\.config: user must be a POSIX user name/,
    );
  });
});
