import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { ConfigError, loadGatewayConfig, publicListeners, type GatewayConfig } from "@glade/config";
import { Gateway } from "./gateway.ts";
import { getLogger, setupLogging } from "@glade/log";
import { Providers } from "@glade/providers";
import { startSsh } from "./ssh.ts";

setupLogging();
const log = getLogger("gateway");

function fatal(msg: string): never {
  log.fatal("{message}", { message: msg });
  process.exit(1);
}

function fail(what: string) {
  return (e: Error) => {
    const message = e instanceof ConfigError ? e.message : `${what}: ${e.message}`;
    return fatal(message);
  };
}

async function loadConfigOrExit(): Promise<GatewayConfig> {
  try {
    return await loadGatewayConfig();
  } catch (e) {
    const message =
      e instanceof ConfigError ? e.message : `Couldn't load the config: ${(e as Error).message}`;
    return fatal(message);
  }
}

const config = await loadConfigOrExit();
log.info("Config from {file}", { file: config.file });

mkdirSync(config.dataDir, { recursive: true });

const hostKeyPath = join(config.dataDir, "host_ed25519");
if (!existsSync(hostKeyPath)) {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "glade", "-f", hostKeyPath]);
  log.info("Generated host key {path}", { path: hostKeyPath });
}

function rexVersion(): Record<string, unknown> {
  try {
    return JSON.parse(execFileSync("rex", ["version", "--json"], { encoding: "utf8" }));
  } catch {
    return fatal("rex isn't installed or isn't on PATH. Install Rex first: https://www.superlogical.com/rex");
  }
}

const version = rexVersion();

const providers = await Providers.load(config.providers, {
  verbs: "channel",
}).catch(fail("Couldn't load the providers"));

const hostIdPath = join(config.dataDir, "host-id");
if (!existsSync(hostIdPath)) {
  writeFileSync(hostIdPath, randomUUID());
}

let record: ((e: Record<string, unknown>) => void) | undefined;
if (config.record) {
  const dir = join(config.dataDir, "recordings");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `${stamp}.jsonl`);
  record = (e) => {
    const line = JSON.stringify({ t: new Date().toISOString(), ...e });
    appendFileSync(file, line + "\n");
  };
  log.info("Recording control messages to {path}", { path: file });
}

const gateway = new Gateway({
  providers,
  server: {
    version,
    apiRevision: Number(version.api_revision),
    instanceId: randomUUID(),
    hostId: readFileSync(hostIdPath, "utf8").trim(),
    startedAt: new Date().toISOString(),
    virtualSocketPath: "/run/glade/control.sock",
  },
  internal: config.internal,
  idle: {
    stopMs: config.idle.stopSeconds * 1000,
    inputMs: config.idle.inputSeconds * 1000,
    busyMs: config.idle.busySeconds * 1000,
  },
  agentListen: config.listen.agent,
  agent: {
    activityIntervalS: config.agent.activityIntervalSeconds,
  },
  record,
});
await gateway.start().catch(fail("Couldn't start the gateway"));

const { host, port } = config.listen.ssh;
const shownHost = config.publicHost ?? (host === "127.0.0.1" ? "localhost" : host);
const address = `ssh://${shownHost}:${config.publicPort}`;
const ssh = await startSsh(gateway, { host, port, hostKey: readFileSync(hostKeyPath), address });
for (const { name, host: listenHost, port: listenPort } of publicListeners(config.listen)) {
  log.warn(
    "listen.{name} is on a public address ({host}:{port}). Any SSH key that reaches it can create leaves; keep it on a private network",
    { name, host: listenHost, port: listenPort },
  );
}

log.info("Ready: in Rex, add {address} as a remote host", {
  address,
  server: config.internal.url,
  idleStopSeconds: config.idle.stopSeconds,
  idleInputSeconds: config.idle.inputSeconds,
  rexVersion: version.rex_version,
});

// Last resort. A rejection nobody handled is a bug to log, not a reason to drop every connection;
// an uncaught exception may have left state half-changed, so the process logs it and exits.
process.on("unhandledRejection", (error) => {
  log.error("A promise failed and nothing handled it: {error}", { error });
});
process.on("uncaughtException", (error) => {
  log.fatal("Exiting after an uncaught exception: {error}", { error });
  process.exit(1);
});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) {
      return process.exit(1);
    }
    stopping = true;
    log.info("Stopping ({signal}); leaves keep running", { signal });
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();

    try {
      await new Promise((r) => ssh.close(r));
      await gateway.close();
    } catch (error) {
      log.error("Stopping failed: {error}", { error });
    }
    process.exit(0);
  });
}
