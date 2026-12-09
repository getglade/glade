import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { BuildError, ImageBuilder } from "../../../src/images/index.ts";
import { agentBinary } from "./agent.ts";

const REPO = `gtest-ib-${randomBytes(4).toString("hex")}`;
const PROGRAM = `${REPO}:program`;
const BARE = `${REPO}:bare`;
const AS_ROOT = `${REPO}:as-root`;
const WORK = join(tmpdir(), `glade-ib-local-${process.pid}`);

function docker(args: string[], input?: string): string {
  return execFileSync("docker", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const engine = spawnSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" });
const arch = engine.stdout?.trim() === "amd64" ? "amd64" : "arm64";
if (engine.status !== 0) {
  throw new Error(`Docker isn't reachable: ${engine.stderr || engine.error?.message}`);
}

describe("images built here and never pushed", () => {
  let builder: ImageBuilder;

  before(() => {
    docker(["build", "-q", "-t", PROGRAM, "-"], 'FROM alpine:3.23\nENTRYPOINT ["/bin/echo"]\nCMD ["hi"]\n');
    docker(["build", "-q", "-t", BARE, "-"], "FROM alpine:3.23\nCMD []\n");
    const asRoot = `FROM alpine:3.23\nLABEL dev.glade.config='{"user":"root"}'\n`;
    docker(["build", "-q", "-t", AS_ROOT, "-"], asRoot);
    builder = builderWith({});
  });

  after(() => {
    const built = docker(["image", "ls", "-q", "--filter", `reference=glade-local/${REPO}*`]);
    const ids = [...new Set(built.split("\n").filter(Boolean))];
    spawnSync("docker", ["image", "rm", "-f", PROGRAM, BARE, AS_ROOT, ...ids]);
    rmSync(WORK, { recursive: true, force: true });
  });

  function builderWith(opts: { welcome?: boolean }): ImageBuilder {
    return new ImageBuilder({
      keepLocal: true,
      agent: { [arch]: agentBinary(arch) },
      arches: [arch],
      workDir: WORK,
      ...opts,
    });
  }

  /** Whether a path exists in the image, and where it points if it is a link. */
  function inImage(ref: string, path: string): { exists: boolean; link: string } {
    const script = `test -e ${path} || test -L ${path} || exit 3; readlink ${path} || true`;
    const run = spawnSync("docker", ["run", "--rm", "--entrypoint", "/bin/sh", ref, "-c", script], {
      encoding: "utf8",
    });
    return { exists: run.status === 0, link: run.stdout.trim() };
  }

  function builtRef(r: Awaited<ReturnType<ImageBuilder["build"]>>): string {
    const [artifact] = r.artifacts;
    assert.equal(artifact?.kind, "oci");
    return artifact!.ref;
  }

  test("record no program when the image sets neither, so sessions get a shell", async () => {
    const r = await builder.build(BARE, { name: BARE, tag: "img_bare", pull: "missing" });

    assert.equal(r.command, undefined);
  });

  test("build when registered too: a pull that fails falls back to the engine's copy", async () => {
    const r = await builder.build(PROGRAM, { name: PROGRAM, tag: "img_registered" });

    assert.deepEqual(r.command, ["/bin/echo", "hi"]);
  });

  test("get the welcome screen by default, and none from a builder with welcome: false", async () => {
    const withWelcome = await builder.build(BARE, { name: BARE, tag: "img_welcome", pull: "missing" });
    const on = builtRef(withWelcome);
    assert.equal(inImage(on, "/etc/profile.d/90-glade-welcome.sh").exists, true);
    assert.equal(inImage(on, "/usr/local/bin/welcome").link, "/opt/glade/bin/glade-agent");

    const plain = builderWith({ welcome: false });
    const without = await plain.build(BARE, { name: BARE, tag: "img_plain", pull: "missing" });
    const off = builtRef(without);
    assert.equal(inImage(off, "/etc/profile.d/90-glade-welcome.sh").exists, false);
    assert.equal(inImage(off, "/usr/local/bin/welcome").exists, false);
    assert.equal(inImage(off, "/usr/local/bin/glade").link, "/opt/glade/bin/glade-agent");
  });

  test("put a `rex` on PATH that talks to the leaf's Rex server", async () => {
    const r = await builder.build(BARE, { name: BARE, tag: "img_rex", pull: "missing" });
    const script = "command -v rex && rex --autostart=false ls 2>&1 || true";
    const run = spawnSync("docker", ["run", "--rm", "--entrypoint", "/bin/sh", builtRef(r), "-c", script], {
      encoding: "utf8",
    });
    assert.match(run.stdout, /^\/usr\/local\/bin\/rex$/m);
    assert.match(run.stdout, /no Rex server is running at \/run\/glade\/rex\.sock/);
  });

  test("are refused when their dev.glade.config label would run Rex as root", async () => {
    const asRoot = builder.build(AS_ROOT, { name: AS_ROOT, tag: "img_root", pull: "missing" });

    await assert.rejects(asRoot, (e: unknown) => {
      return e instanceof BuildError && /user must not be root/.test(e.message);
    });
  });
});
