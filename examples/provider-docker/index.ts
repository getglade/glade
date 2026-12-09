import { spawn } from "node:child_process";
import { once } from "node:events";
import { getLogger } from "@glade/log";
import {
  defineProvider,
  ProviderFailure,
  type AgentEnv,
  type Arch,
  type Channel,
  type CreateReply,
  type CreateRequest,
  type Handle,
  type LeafStatus,
  type ProviderInfo,
  type ProviderV1,
  type Size,
} from "@glade/providers";

export default defineProvider(({ name, config }) => {
  return new DockerProvider(name, parseConfig(config));
});

const VERSION = "0.1.0";
const PREFIX = "glade-leaf-";
const AGENT = "/opt/glade/bin/glade-agent";
const ENV_FILE = "/run/glade/env";
const SIZES: Size[] = [
  { cpu: 1, memoryMb: 1024, diskGb: 10 },
  { cpu: 2, memoryMb: 2048, diskGb: 20 },
  { cpu: 4, memoryMb: 4096, diskGb: 40 },
  { cpu: 8, memoryMb: 8192, diskGb: 80 },
];
const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    channel: {
      enum: ["dial-home", "stdio"],
      default: "dial-home",
      description: "How the gateway reaches the agent.",
    },
    network: {
      type: "string",
      description: "Docker network for leaves. Default: Docker's default bridge.",
    },
    stopTimeoutS: {
      type: "integer",
      minimum: 0,
      default: 10,
      description: "Seconds `docker stop` waits before SIGKILL.",
    },
  },
};
const ENV_KEYS = ["GLADE_URL", "GLADE_LEAF", "GLADE_TOKEN", "GLADE_REX_SOCKET", "GLADE_CHANNEL"] as const;

const DOCKER_UNAVAILABLE = /Cannot connect to the Docker daemon|error during connect|can't run docker/i;
const IMAGE_UNAVAILABLE =
  /pull access denied|manifest unknown|not found: manifest|No such image|repository does not exist|invalid reference format/i;

interface DockerConfig {
  channel: "dial-home" | "stdio";
  network: string | undefined;
  stopTimeoutS: number;
}

interface DockerHandle {
  id: string;
  name: string;
}

interface ContainerState {
  Status: string;
  Restarting?: boolean;
}

interface Container {
  state: ContainerState;
  labels: Record<string, string>;
  id: string;
}

interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

function fail(code: string, message: string, retryable = false): ProviderFailure {
  return new ProviderFailure({ code, message, retryable });
}

function parseConfig(config: Record<string, unknown>): DockerConfig {
  for (const key of Object.keys(config)) {
    if (!(key in CONFIG_SCHEMA.properties)) {
      throw fail("invalid_config", `unknown config key ${key}`);
    }
  }

  const channel = config.channel ?? "dial-home";
  if (channel !== "dial-home" && channel !== "stdio") {
    throw fail("invalid_config", "channel is dial-home or stdio");
  }

  const network = config.network;
  if (network !== undefined) {
    const valid = typeof network === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network);
    if (!valid) {
      throw fail("invalid_config", "network is not a Docker network name");
    }
  }

  const stopTimeoutS = config.stopTimeoutS ?? 10;
  if (typeof stopTimeoutS !== "number" || !Number.isInteger(stopTimeoutS) || stopTimeoutS < 0) {
    throw fail("invalid_config", "stopTimeoutS is not a non-negative integer");
  }
  return { channel, network, stopTimeoutS };
}

function docker(args: string[], input?: Buffer): Promise<DockerResult> {
  return new Promise((resolve) => {
    const p = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => {
      out.push(b);
    });
    p.stderr.on("data", (b: Buffer) => {
      err.push(b);
    });
    p.stdin.on("error", () => {});
    p.on("error", (e) => {
      resolve({ code: 127, stdout: "", stderr: `can't run docker: ${e.message}` });
    });
    p.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      });
    });
    p.stdin.end(input);
  });
}

function dockerFailure(what: string, r: DockerResult): ProviderFailure {
  const message = r.stderr.trim() || `exit ${r.code}`;
  if (DOCKER_UNAVAILABLE.test(message)) {
    return fail("docker_unavailable", `${what}: ${message}`, true);
  }
  if (IMAGE_UNAVAILABLE.test(message)) {
    return fail("image_unavailable", `${what}: ${message}`, false);
  }
  return fail("docker_failed", `${what}: ${message}`, true);
}

async function mustDocker(what: string, args: string[], input?: Buffer): Promise<DockerResult> {
  const r = await docker(args, input);
  if (r.code !== 0) {
    throw dockerFailure(what, r);
  }
  return r;
}

async function inspect(ref: string): Promise<Container | undefined> {
  const format = "{{json .State}}\t{{json .Config.Labels}}\t{{.Id}}";
  const r = await docker(["container", "inspect", "--format", format, ref]);
  if (r.code !== 0) {
    if (/No such (container|object)/i.test(r.stderr)) {
      return undefined;
    }
    throw dockerFailure("inspect", r);
  }

  const [state = "{}", labels = "null", id = ""] = r.stdout.trim().split("\t");
  return {
    state: JSON.parse(state) as ContainerState,
    labels: (JSON.parse(labels) as Record<string, string> | null) ?? {},
    id,
  };
}

function safeDockerHandle(handle: Handle): DockerHandle {
  const id = handle.id;
  const name = handle.name;
  const validId = typeof id === "string" && /^[0-9a-f]{12,64}$/.test(id);
  const validName = typeof name === "string" && name.startsWith(PREFIX);
  if (!validId || !validName) {
    throw fail("bad_handle", "not a glade-provider-docker handle");
  }
  return { id, name };
}

async function container(handle: DockerHandle): Promise<Container | undefined> {
  const c = await inspect(handle.id);
  if (!c || c.labels["dev.glade.leaf"] === undefined) {
    return undefined;
  }
  return c;
}

function statusOf(state: ContainerState): LeafStatus {
  switch (state.Status) {
    case "running": {
      if (state.Restarting) {
        return "starting";
      }
      return "running";
    }
    case "restarting": {
      return "starting";
    }
    case "created":
    case "exited":
    case "removing": {
      return "stopped";
    }
    default: {
      return "error";
    }
  }
}

function tarEntry(path: string, mode: number, type: "0" | "5", data = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(512);
  const put = (text: string, offset: number, length: number) => {
    header.write(text, offset, length, "utf8");
  };
  const octal = (n: number, length: number) => {
    return n.toString(8).padStart(length - 1, "0") + "\0";
  };

  put(path, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(data.length, 12), 124, 12);
  put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  put("root", 265, 32);
  put("root", 297, 32);

  let sum = 0;
  for (const b of header) {
    sum += b;
  }
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);

  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

/**
 * Writes AgentEnv to /run/glade/env (root-only, 0600) through `docker cp` with a tar on stdin. This
 * works on a stopped container, so the file is there before the agent starts, and the token never
 * shows in `docker inspect` or in the container's process environment.
 */
async function writeEnv(id: string, env: AgentEnv): Promise<void> {
  let body = "";
  for (const key of ENV_KEYS) {
    const value: unknown = env[key];
    if (typeof value !== "string" || /[\n\r\0]/.test(value)) {
      throw fail("invalid_request", `env.${key} is missing or has a line break`);
    }
    body += `${key}=${value}\n`;
  }

  const tar = Buffer.concat([
    tarEntry("run/glade/", 0o700, "5"),
    tarEntry("run/glade/env", 0o600, "0", Buffer.from(body)),
    Buffer.alloc(1024),
  ]);
  await mustDocker("write env", ["cp", "-", `${id}:/`], tar);
}

class DockerProvider implements ProviderV1 {
  private readonly settings: DockerConfig;
  private readonly log;
  private arch: Arch | undefined;

  constructor(name: string, settings: DockerConfig) {
    this.settings = settings;
    this.log = getLogger("providers", "docker").with({ provider: name });
  }

  async info(): Promise<ProviderInfo> {
    return {
      protocol: "1.0",
      name: "docker",
      version: VERSION,
      capabilities: {
        images: ["oci"],
        arch: [await this.engineArch()],
        channel: this.settings.channel,
        sizes: SIZES,
      },
      configSchema: CONFIG_SCHEMA,
    };
  }

  async create(req: CreateRequest): Promise<CreateReply> {
    const { leafId, image, size } = req;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(leafId)) {
      throw fail("invalid_request", "leafId must be 1-63 of [a-zA-Z0-9_.-], starting with a letter or digit");
    }
    if (image.kind !== "oci" || image.ref.startsWith("-")) {
      throw fail("invalid_request", "this provider takes oci images only");
    }
    if (image.arch !== "amd64" && image.arch !== "arm64") {
      throw fail("invalid_request", "image.arch is amd64 or arm64");
    }
    const chosen = SIZES.find((s) => {
      return s.cpu >= size.cpu && s.memoryMb >= size.memoryMb && s.diskGb >= size.diskGb;
    });
    if (!chosen) {
      throw fail("size_unavailable", "no size is that large");
    }
    const name = PREFIX + leafId;

    const found = await this.existing(name, leafId, chosen);
    if (found) {
      return found;
    }

    const args = ["container", "create", "--name", name, "--label", `dev.glade.leaf=${leafId}`];
    args.push("--platform", `linux/${image.arch}`);
    args.push("--cpus", String(chosen.cpu), "--memory", `${chosen.memoryMb}m`);
    if (this.settings.network) {
      args.push("--network", this.settings.network);
    }
    args.push("--restart", "no", "--entrypoint", AGENT, image.ref, "daemon", "--env-file", ENV_FILE);

    const r = await docker(args);
    if (r.code !== 0) {
      if (/already in use/i.test(r.stderr)) {
        const raced = await this.existing(name, leafId, chosen);
        if (raced) {
          return raced;
        }
      }
      throw dockerFailure("create", r);
    }
    this.log.info("Created {container}", { container: name });
    return { handle: { id: r.stdout.trim(), name }, size: chosen };
  }

  private async existing(name: string, leafId: string, size: Size): Promise<CreateReply | undefined> {
    const c = await inspect(name);
    if (!c) {
      return undefined;
    }
    if (c.labels["dev.glade.leaf"] !== leafId) {
      throw fail("conflict", `container ${name} exists and isn't this leaf's`);
    }
    return { handle: { id: c.id, name }, size };
  }

  async start(req: { handle: Handle; env: AgentEnv }): Promise<void> {
    const h = safeDockerHandle(req.handle);
    const c = await container(h);
    if (!c) {
      throw fail("not_found", `container ${h.name} is gone`);
    }
    await writeEnv(h.id, req.env);
    if (c.state.Status !== "running") {
      await mustDocker("start", ["container", "start", h.id]);
    }
  }

  async stop(req: { handle: Handle }): Promise<void> {
    const h = safeDockerHandle(req.handle);
    const c = await container(h);
    if (!c || statusOf(c.state) === "stopped") {
      return;
    }
    const r = await docker(["container", "stop", "--time", String(this.settings.stopTimeoutS), h.id]);
    if (r.code !== 0 && !/No such container/i.test(r.stderr)) {
      throw dockerFailure("stop", r);
    }
  }

  async destroy(req: { handle: Handle }): Promise<void> {
    const h = safeDockerHandle(req.handle);
    if (!(await container(h))) {
      return;
    }
    const r = await docker(["container", "rm", "--force", "--volumes", h.id]);
    if (r.code !== 0 && !/No such container|is already in progress/i.test(r.stderr)) {
      throw dockerFailure("destroy", r);
    }
    this.log.info("Destroyed {container}", { container: h.name });
  }

  async status(req: { handle: Handle }): Promise<{ status: LeafStatus; message?: string }> {
    const c = await container(safeDockerHandle(req.handle));
    if (!c) {
      return { status: "missing" };
    }
    const status = statusOf(c.state);
    if (status === "error") {
      return { status, message: `container is ${c.state.Status}` };
    }
    return { status };
  }

  async channel(req: { handle: Handle }): Promise<Channel> {
    if (this.settings.channel !== "stdio") {
      throw fail("unsupported", "channel is off: this provider is configured for dial-home");
    }
    const h = safeDockerHandle(req.handle);
    const c = await container(h);
    if (!c || c.state.Status !== "running") {
      throw fail("not_running", `container ${h.name} is not running`);
    }

    const attach = spawn("docker", ["exec", "-i", "-u", "root", h.id, AGENT, "attach"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await once(attach, "spawn");
    } catch (e) {
      throw fail("docker_unavailable", `can't run docker: ${(e as Error).message}`, true);
    }

    attach.stdin.on("error", () => {});
    attach.stderr.setEncoding("utf8");
    attach.stderr.on("data", (chunk: string) => {
      this.log.info("docker exec {container}: {output}", { container: h.name, output: chunk.trimEnd() });
    });

    let closed = false;
    return {
      readable: attach.stdout,
      writable: attach.stdin,
      close: () => {
        if (closed) {
          return;
        }
        closed = true;
        attach.stdin.end();
        if (attach.exitCode === null && attach.signalCode === null) {
          attach.kill("SIGTERM");
        }
      },
    };
  }

  private async engineArch(): Promise<Arch> {
    if (this.arch) {
      return this.arch;
    }
    const r = await docker(["version", "--format", "{{.Server.Arch}}"]);
    if (r.code !== 0) {
      return archOf(process.arch);
    }
    this.arch = archOf(r.stdout.trim());
    return this.arch;
  }
}

function archOf(engine: string): Arch {
  if (engine === "arm64" || engine === "aarch64") {
    return "arm64";
  }
  return "amd64";
}
