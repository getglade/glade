import { isAbsolute } from "node:path";
import { PassThrough } from "node:stream";
import { getLogger } from "@glade/log";
import {
  PROVIDER_PROTOCOL,
  ProviderFailure,
  VERB_TIMEOUT_MS,
  type AgentEnv,
  type Channel,
  type CreateReply,
  type CreateRequest,
  type Handle,
  type LeafStatus,
  type ProviderInfo,
  type ProviderV1,
} from "./protocol.ts";
import { cleanEnv, spawnProvider } from "./executable/process.ts";
import {
  asErrorReply,
  checkCreateReply,
  checkEmptyReply,
  checkInfo,
  checkStatusReply,
} from "./executable/validate.ts";

export type Verb = keyof typeof VERB_TIMEOUT_MS;

const MAX_REPLY_BYTES = 1024 * 1024;

export interface ExecutableProviderOptions {
  name: string;
  path: string;
  secrets?: string[];
  env: NodeJS.ProcessEnv;
  config?: Record<string, unknown>;
}

function fail(code: string, message: string, retryable: boolean): ProviderFailure {
  return new ProviderFailure({ code, message, retryable });
}

export class ExecutableProvider implements ProviderV1 {
  readonly name: string;
  private readonly path: string;
  private readonly env: Record<string, string>;
  private readonly config: Record<string, unknown> | undefined;
  private readonly log;

  constructor(opts: ExecutableProviderOptions) {
    if (!isAbsolute(opts.path)) {
      throw new Error(`provider ${opts.name}: ${opts.path} is not an absolute path`);
    }
    this.name = opts.name;
    this.path = opts.path;
    this.env = cleanEnv(opts.env, opts.secrets ?? []);
    this.config = opts.config;
    this.log = getLogger("providers", "executable").with({ provider: opts.name });
  }

  async info(): Promise<ProviderInfo> {
    return checkInfo(await this.run("info", this.config ? { config: this.config } : {}));
  }

  async create(req: CreateRequest): Promise<CreateReply> {
    return checkCreateReply(await this.run("create", { ...req }));
  }

  async start(req: { handle: Handle; env: AgentEnv; config: Record<string, unknown> }): Promise<void> {
    checkEmptyReply(await this.run("start", { ...req }), "start");
  }

  async stop(req: { handle: Handle; config: Record<string, unknown> }): Promise<void> {
    checkEmptyReply(await this.run("stop", { ...req }), "stop");
  }

  async destroy(req: { handle: Handle; config: Record<string, unknown> }): Promise<void> {
    checkEmptyReply(await this.run("destroy", { ...req }), "destroy");
  }

  async status(req: {
    handle: Handle;
    config: Record<string, unknown>;
  }): Promise<{ status: LeafStatus; message?: string }> {
    return checkStatusReply(await this.run("status", { ...req }));
  }

  private run(verb: Exclude<Verb, "channel">, body: Record<string, unknown>): Promise<unknown> {
    const log = this.log.with({ verb });
    const timeoutMs = VERB_TIMEOUT_MS[verb];
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const { child, terminate } = spawnProvider(this.path, this.env, log);
      let timedOut = false;
      let overflow = false;
      let spawnError: Error | undefined;
      const chunks: Buffer[] = [];
      let size = 0;

      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);

      child.stdout.on("data", (b: Buffer) => {
        size += b.length;
        if (size > MAX_REPLY_BYTES) {
          if (!overflow) {
            terminate();
          }
          overflow = true;
          return;
        }
        chunks.push(b);
      });
      child.on("error", (e) => {
        spawnError = e;
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const ms = Date.now() - started;
        if (spawnError) {
          return reject(fail("spawn_failed", `can't run ${this.path}: ${spawnError.message}`, false));
        }
        if (timedOut) {
          return reject(fail("timeout", `${verb} timed out after ${timeoutMs} ms`, true));
        }
        if (overflow) {
          return reject(fail("bad_reply", `${verb} wrote more than ${MAX_REPLY_BYTES} bytes`, false));
        }

        const out = Buffer.concat(chunks).toString("utf8").trim();
        let reply: unknown;
        let parsed = false;
        try {
          reply = JSON.parse(out);
          parsed = true;
        } catch {}
        const error = parsed ? asErrorReply(reply) : undefined;
        log.debug("{verb} exited {code} in {ms} ms", { code: code ?? signal, ms });

        if (error) {
          return reject(new ProviderFailure(error));
        }
        if (code !== 0) {
          const message = `${verb} exited with ${code ?? signal} and no error reply`;
          return reject(fail("provider_failed", message, true));
        }
        if (!parsed) {
          return reject(fail("bad_reply", `${verb} reply is not JSON`, false));
        }
        resolve(reply);
      });

      child.stdin.end(JSON.stringify({ protocol: PROVIDER_PROTOCOL, verb, ...body }) + "\n");
    });
  }

  channel(req: { handle: Handle; config: Record<string, unknown> }): Promise<Channel> {
    const log = this.log.with({ verb: "channel" });
    const timeoutMs = VERB_TIMEOUT_MS.channel;
    return new Promise((resolve, reject) => {
      const { child, terminate } = spawnProvider(this.path, this.env, log);
      let settled = false;
      let spawnError: Error | undefined;
      let head = Buffer.alloc(0);

      const settle = (e: ProviderFailure) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.stdin.end();
        terminate();
        reject(e);
      };
      const timer = setTimeout(() => {
        settle(fail("timeout", `channel gave no status line within ${timeoutMs} ms`, true));
      }, timeoutMs);

      const onData = (b: Buffer) => {
        head = Buffer.concat([head, b]);
        const nl = head.indexOf(0x0a);
        if (nl < 0) {
          if (head.length > MAX_REPLY_BYTES) {
            settle(fail("bad_reply", "channel status line is too long", false));
          }
          return;
        }

        const line = head.subarray(0, nl).toString("utf8");
        const rest = head.subarray(nl + 1);
        let reply: unknown;
        try {
          reply = JSON.parse(line);
        } catch {
          return settle(fail("bad_reply", "channel status line is not JSON", false));
        }
        const error = asErrorReply(reply);
        if (error) {
          return settle(new ProviderFailure(error));
        }
        const ok = typeof reply === "object" && reply !== null && (reply as { ok?: unknown }).ok === true;
        if (!ok) {
          return settle(fail("bad_reply", 'channel status line is neither {"ok":true} nor an error', false));
        }

        settled = true;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.stdout.pause();
        const readable = new PassThrough();
        if (rest.length) {
          readable.write(rest);
        }
        child.stdout.pipe(readable);

        let closed = false;
        resolve({
          readable,
          writable: child.stdin,
          close: () => {
            if (closed) {
              return;
            }
            closed = true;
            child.stdin.end();
            terminate();
          },
        });
      };
      child.stdout.on("data", onData);
      child.on("error", (e) => {
        spawnError = e;
      });
      child.on("close", (code, signal) => {
        if (spawnError) {
          return settle(fail("spawn_failed", `can't run ${this.path}: ${spawnError.message}`, false));
        }
        let error;
        try {
          error = asErrorReply(JSON.parse(head.toString("utf8")));
        } catch {}
        if (error) {
          return settle(new ProviderFailure(error));
        }
        settle(fail("provider_failed", `channel exited with ${code ?? signal} before its status line`, true));
      });

      child.stdin.write(JSON.stringify({ protocol: PROVIDER_PROTOCOL, verb: "channel", ...req }) + "\n");
    });
  }
}
