import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Arch, ProviderV1 } from "@glade/providers";
import { runProviderContract } from "../../../packages/providers/test/contract.ts";
import { echoProbe } from "../../../packages/providers/test/helpers.ts";
import dockerProvider from "../index.ts";

// The image here carries a stand-in glade-agent on purpose: this suite tests the provider's verbs
// (create, start, stop, destroy, status, channel) against the Docker engine. The real agent in a
// real leaf is tests/docker-leaf.test.ts.
const tag = `glade-provider-docker-test:${randomBytes(4).toString("hex")}`;
const dockerUp = spawnSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" });
const arch: Arch = dockerUp.stdout?.trim() === "arm64" ? "arm64" : "amd64";

const DOCKERFILE = `FROM alpine:3
RUN mkdir -p /opt/glade/bin && printf '%s\\n' \\
  '#!/bin/sh' \\
  'case "$1" in' \\
  '  daemon) trap "exit 0" TERM; while :; do sleep 1 & wait $!; done ;;' \\
  '  attach) exec cat ;;' \\
  '  *) echo "stand-in glade-agent: $1?" >&2; exit 2 ;;' \\
  'esac' > /opt/glade/bin/glade-agent && chmod 755 /opt/glade/bin/glade-agent
`;

function dockerCli(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function ourContainers(): string[] {
  const filters = ["--filter", "label=dev.glade.leaf", "--filter", "name=glade-leaf-ct-"];
  const out = dockerCli("ps", "-a", ...filters, "--format", "{{.Names}}");
  return out.split("\n").filter(Boolean);
}

function provider(config: Record<string, unknown> = {}): Promise<ProviderV1> {
  return Promise.resolve(dockerProvider.setup({ name: "docker", config }));
}

if (dockerUp.status !== 0) {
  throw new Error(`Docker isn't reachable: ${dockerUp.stderr?.trim() || dockerUp.error?.message}`);
}

before(() => {
  execFileSync("docker", ["build", "--quiet", "-t", tag, "-"], {
    input: DOCKERFILE,
    stdio: ["pipe", "ignore", "inherit"],
  });
});
after(() => {
  for (const name of ourContainers()) {
    dockerCli("rm", "-f", name);
  }
  spawnSync("docker", ["image", "rm", "-f", tag]);
});

for (const channel of ["stdio", "dial-home"] as const) {
  const config = { channel, stopTimeoutS: 2 };
  runProviderContract(() => provider(config), {
    name: `glade-provider-docker (${channel})`,
    image: { kind: "oci", ref: tag, arch },
    config,
    settleMs: 30_000,
    probeChannel: echoProbe,
    async afterStart({ handle, env }) {
      const id = handle.id as string;
      assert.match(dockerCli("inspect", "--format", "{{.Name}}", id), /^\/glade-leaf-ct-/);
      assert.equal(dockerCli("exec", id, "stat", "-c", "%a %u %g", "/run/glade/env").trim(), "600 0 0");
      assert.equal(dockerCli("exec", id, "stat", "-c", "%a %u", "/run/glade").trim(), "700 0");
      const file = dockerCli("exec", id, "cat", "/run/glade/env");
      assert.match(file, new RegExp(`^GLADE_TOKEN=${env.GLADE_TOKEN}$`, "m"));
      assert.match(file, new RegExp(`^GLADE_CHANNEL=${channel}$`, "m"));
      assert.ok(!dockerCli("inspect", id).includes(env.GLADE_TOKEN), "token isn't in docker inspect");
      const processEnv = dockerCli("exec", id, "cat", "/proc/1/environ");
      assert.ok(!processEnv.includes("GLADE_TOKEN"), "token isn't in the agent's process env");
    },
  });
}

describe("glade-provider-docker", () => {
  it("refuses the channel verb when configured for dial-home", async () => {
    const p = await provider();
    const handle = { id: "0123456789ab", name: "glade-leaf-x" };
    await assert.rejects(p.channel!({ handle, config: {} }), { code: "unsupported" });
  });

  it("refuses handles that could smuggle docker flags", async () => {
    const p = await provider();
    const handle = { id: "--help", name: "glade-leaf-x" };
    await assert.rejects(p.status({ handle, config: {} }), { code: "bad_handle" });
  });

  it("closing a channel ends attach inside the container", { timeout: 60_000 }, async () => {
    const config = { channel: "stdio" as const };
    const p = await provider(config);
    const leafId = `ct-close-${randomBytes(3).toString("hex")}`;
    const env = {
      GLADE_URL: "x",
      GLADE_LEAF: leafId,
      GLADE_TOKEN: "t",
      GLADE_REX_SOCKET: "/run/glade/rex.sock",
      GLADE_CHANNEL: "stdio",
    } as const;
    const { handle } = await p.create({
      leafId,
      image: { kind: "oci", ref: tag, arch },
      size: { cpu: 1, memoryMb: 512, diskGb: 1 },
      env,
      config,
    });
    try {
      await p.start({ handle, env, config });
      const ch = await p.channel!({ handle, config });
      await echoProbe(ch);
      const attaches = () => {
        const ps = dockerCli("exec", handle.id as string, "ps", "-o", "args");
        return ps.split("\n").filter((l) => /^cat\b/.test(l.trim()));
      };
      assert.equal(attaches().length, 1, "attach (cat) runs while the channel is open");

      ch.close();
      const deadline = Date.now() + 10_000;
      while (attaches().length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.deepEqual(attaches(), [], "attach is gone after close");
    } finally {
      await p.destroy({ handle, config });
    }
  });

  it("refuses a config it doesn't know at setup", () => {
    assert.throws(() => dockerProvider.setup({ name: "docker", config: { chanel: "stdio" } }), {
      code: "invalid_config",
      message: "unknown config key chanel",
    });
  });

  it("left no containers behind", () => {
    assert.deepEqual(ourContainers(), []);
  });
});
