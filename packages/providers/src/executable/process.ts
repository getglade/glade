import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Logger } from "@glade/log";

export function cleanEnv(from: NodeJS.ProcessEnv, secrets: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME"]) {
    const v = from[k];
    if (v !== undefined) {
      env[k] = v;
    }
  }
  for (const k of secrets) {
    const v = from[k];
    if (v === undefined) {
      throw new Error(`provider secret ${k} is not set`);
    }
    env[k] = v;
  }
  return env;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {}
}

export interface Spawned {
  child: ChildProcessWithoutNullStreams;
  terminate(): void;
}

const KILL_GRACE_MS = 2000;

export function spawnProvider(path: string, env: Record<string, string>, log: Logger): Spawned {
  const child = spawn(path, [], { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let exited = false;
  child.on("exit", () => {
    exited = true;
    killGroup(child.pid, "SIGKILL");
  });
  child.stdin.on("error", () => {}); // EPIPE if the provider exits without reading its request

  let partial = "";
  const logLine = (line: string) => {
    if (!line) {
      return;
    }
    const shown = line.length > 4096 ? line.slice(0, 4096) + "…" : line;
    log.info("{line}", { line: shown });
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    if (partial.length > 65536) {
      logLine(partial);
      partial = "";
    }
    lines.forEach(logLine);
  });
  child.stderr.on("end", () => logLine(partial));

  const terminate = () => {
    if (child.pid === undefined || exited) {
      return;
    }
    killGroup(child.pid, "SIGTERM");
    setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS).unref();
  };
  return { child, terminate };
}
