import { spawn, type ChildProcess } from "node:child_process";
import { Socket } from "node:net";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command to completion and collect its output. Never throws for a non-zero exit. */
export function run(cmd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => {
      stdout += d;
    });
    p.stderr.on("data", (d) => {
      stderr += d;
    });
    p.on("error", reject);
    p.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Run a command and throw with its stderr if it fails. */
export async function mustRun(cmd: string, args: string[]): Promise<RunResult> {
  const r = await run(cmd, args);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr.trim()}`);
  }
  return r;
}

/**
 * POSIX sh: async lists get /dev/null as stdin unless redirected, hence fd 3.
 */
const TIE = `exec 3<&0
"$@" </dev/null & c=$!
{ while read -r _ <&3; do :; done; kill -TERM "$c" 2>/dev/null; } & w=$!
trap 'kill -TERM "$c" 2>/dev/null' TERM INT HUP
while :; do wait "$c"; s=$?; kill -0 "$c" 2>/dev/null || break; done
kill "$w" 2>/dev/null
exit $s`;

export interface TiedProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<number>;
  stop(graceMs?: number): Promise<number>;
}

export function spawnTied(
  argv: string[],
  opts: {
    prefix?: string[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    stderr?: "pipe" | "ignore" | "inherit";
  } = {},
): TiedProcess {
  const full = [...(opts.prefix ?? []), "/bin/sh", "-c", TIE, "sh", ...argv];
  const child = spawn(full[0]!, full.slice(1), {
    env: opts.env,
    cwd: opts.cwd,
    stdio: ["pipe", "ignore", opts.stderr ?? "pipe"],
  });

  const tie = child.stdin;
  if (!(tie instanceof Socket)) {
    throw new Error("spawnTied: the child's stdin isn't a pipe");
  }
  tie.on("error", () => {});
  tie.unref();

  const exited = new Promise<number>((resolve) => {
    child.once("close", (code, signal) => {
      resolve(code ?? (signal ? 128 : 1));
    });
  });

  return {
    child,
    exited,
    async stop(graceMs = 10_000) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return exited;
      }
      child.kill("SIGTERM");
      const t = setTimeout(() => child.kill("SIGKILL"), graceMs);
      const code = await exited;
      clearTimeout(t);
      return code;
    },
  };
}
