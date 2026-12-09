import { spawn } from "node:child_process";

/** The most a child may write to stdout or to stderr before it's stopped: about 1 MiB. */
const MAX_OUTPUT = 1_048_576;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function exec(
  cmd: string,
  args: string[],
  opts: { input?: string | Buffer; cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const stdin = opts.input === undefined ? "ignore" : "pipe";
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: [stdin, "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let overflowed = false;
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => p.kill("SIGKILL"), opts.timeoutMs);
    }

    const overflow = () => {
      overflowed = true;
      p.kill("SIGKILL");
    };
    p.stdout!.on("data", (d) => {
      if (overflowed) {
        return;
      }
      stdout += d;
      if (stdout.length > MAX_OUTPUT) {
        overflow();
      }
    });
    p.stderr!.on("data", (d) => {
      if (overflowed) {
        return;
      }
      stderr += d;
      if (stderr.length > MAX_OUTPUT) {
        overflow();
      }
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (overflowed) {
        resolve({
          code: 1,
          stdout: "",
          stderr: `${cmd} wrote more than ${MAX_OUTPUT} characters; stopped it`,
        });
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (opts.input !== undefined) {
      p.stdin!.on("error", () => {
        // The child exited before reading all its input (EPIPE): its exit code and stderr say why.
      });
      p.stdin!.end(opts.input);
    }
  });
}

export async function mustExec(
  cmd: string,
  args: string[],
  opts: Parameters<typeof exec>[2] = {},
): Promise<ExecResult> {
  const r = await exec(cmd, args, opts);
  if (r.code !== 0) {
    const output = (r.stderr || r.stdout).trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.code}): ${output}`);
  }
  return r;
}
