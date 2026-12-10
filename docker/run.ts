/**
 * Runs the server and the gateway in the glade container (start.sh execs this as user glade). The
 * server starts first; the gateway starts once the server's internal API takes connections. If
 * either exits, the other is stopped and this exits with a failure, so Docker restarts the
 * container. SIGTERM and SIGINT go to both, and this exits once both have.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const INTERNAL = { host: "127.0.0.1", port: 8724 };
const SERVER_START_TIMEOUT_MS = 180_000;
const POLL_MS = 500;
const STOP_TIMEOUT_MS = 15_000;

const children = new Map<string, ChildProcess>();
let stopping = false;

function say(message: string): void {
  console.log(
    JSON.stringify({ "@timestamp": new Date().toISOString(), level: "INFO", logger: "run", message }),
  );
}

function start(name: string, entry: string): void {
  const child = spawn(process.execPath, [join(repo, entry)], { cwd: repo, stdio: "inherit" });
  children.set(name, child);
  child.on("exit", (code, signal) => {
    children.delete(name);
    say(`${name} exited (code ${code}, signal ${signal})`);
    if (!stopping) {
      stopAll(1);
      return;
    }
    if (children.size === 0) {
      process.exit(process.exitCode ?? 0);
    }
  });
}

function stopAll(code: number): void {
  stopping = true;
  process.exitCode = code;
  if (children.size === 0) {
    process.exit(code);
  }
  for (const child of children.values()) {
    child.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    process.exit(code === 0 ? 1 : code);
  }, STOP_TIMEOUT_MS);
  timer.unref();
}

function listening(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(INTERNAL.port, INTERNAL.host);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(): Promise<boolean> {
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (stopping) {
      return false;
    }
    if (await listening()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return false;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    say(`${signal}: stopping the server and the gateway`);
    stopAll(0);
  });
}

start("server", "apps/server/src/main.ts");
if (await waitForServer()) {
  start("gateway", "apps/gateway/src/main.ts");
} else if (!stopping) {
  say(
    `The server's internal API wasn't up on ${INTERNAL.host}:${INTERNAL.port} after ${SERVER_START_TIMEOUT_MS / 1000} s`,
  );
  stopAll(1);
}
