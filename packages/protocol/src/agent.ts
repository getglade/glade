import { z } from "zod";

export const AGENT_PROTOCOL = "1";
export const AGENT_SUBPROTOCOL = "glade.agent.v1";
export const AGENT_PATH = "/agent/v1";

export const HOOK_TIMEOUT_EXIT_CODE = 124;

/** The longest hostname label DNS allows (RFC 1035). */
const HOSTNAME_LABEL_MAX = 63;

export function hostnameLabel(name: string): string {
  let mapped = "";
  for (const ch of name) {
    if (ch >= "A" && ch <= "Z") {
      mapped += ch.toLowerCase();
    } else if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      mapped += ch;
    } else {
      mapped += "-";
    }
  }

  let label = trimHyphens(mapped.replace(/-+/g, "-"));
  label = trimHyphens(label.slice(0, HOSTNAME_LABEL_MAX));
  if (label === "") {
    return "leaf";
  }
  return label;
}

function trimHyphens(s: string): string {
  return s.replace(/^-+/, "").replace(/-+$/, "");
}

const anyJson = z.unknown().meta({
  goJSONSchema: { type: "json.RawMessage", imports: ["encoding/json"] },
});

const int = z.number().int();

export const HookPhase = z.enum(["boot", "ready", "stop"]);
export type HookPhase = z.infer<typeof HookPhase>;

const ControlPreamble = z
  .object({
    t: z.literal("control"),
    leaf: z.string().optional(),
    protocol: z.string(),
  })
  .meta({ title: "ControlPreamble" });

const StreamPreamble = z
  .object({
    t: z.literal("stream"),
    leaf: z.string().optional(),
    stream: z.string(),
  })
  .meta({ title: "StreamPreamble" });

export const Preamble = z.discriminatedUnion("t", [ControlPreamble, StreamPreamble]);
export type Preamble = z.infer<typeof Preamble>;

const StreamOk = z
  .object({
    t: z.literal("stream.ok"),
  })
  .meta({ title: "StreamOk" });

const StreamError = z
  .object({
    t: z.literal("stream.error"),
    message: z.string(),
  })
  .meta({ title: "StreamError" });

export const StreamReply = z.discriminatedUnion("t", [StreamOk, StreamError]);
export type StreamReply = z.infer<typeof StreamReply>;

const Hello = z
  .object({
    t: z.literal("hello"),
    protocol: z.string(),
    agent: z.string(),
    rex: z.string(),
    leaf: z.string(),
    rexSocket: z.string(),
    state: z.enum(["booting", "ready"]),
  })
  .meta({ title: "Hello" });

const Ready = z
  .object({
    t: z.literal("ready"),
  })
  .meta({ title: "Ready" });

/** The agent keeps the last this many bytes of a hook's output. */
export const HOOK_OUTPUT_MAX = 4096;

const HookOutput = z.string().max(HOOK_OUTPUT_MAX);

const BootFailed = z
  .object({
    t: z.literal("boot.failed"),
    hook: z.string(),
    exitCode: int,
    output: HookOutput,
  })
  .meta({ title: "BootFailed" });

const Activity = z
  .object({
    t: z.literal("activity"),
    cpuMs: int,
    streamBytes: int,
    intervalMs: int,
  })
  .meta({ title: "Activity" });

const OpenError = z
  .object({
    t: z.literal("open.error"),
    stream: z.string(),
    message: z.string(),
  })
  .meta({ title: "OpenError" });

const HookResult = z
  .object({
    t: z.literal("hook.result"),
    phase: HookPhase,
    hook: z.string(),
    ok: z.boolean(),
    exitCode: int,
    output: HookOutput,
    durationMs: int,
  })
  .meta({ title: "HookResult" });

const PrepareStopDone = z
  .object({
    t: z.literal("prepareStop.done"),
    id: z.string(),
    ok: z.boolean(),
  })
  .meta({ title: "PrepareStopDone" });

const Api = z
  .object({
    t: z.literal("api"),
    id: z.string(),
    method: z.string(),
    path: z.string(),
    body: anyJson.optional(),
  })
  .meta({ title: "Api" });

const Credentials = z
  .object({
    t: z.literal("credentials"),
    id: z.string(),
    name: z.string(),
  })
  .meta({ title: "Credentials" });

const Pong = z
  .object({
    t: z.literal("pong"),
    id: z.string(),
  })
  .meta({ title: "Pong" });

export const AgentMessage = z.discriminatedUnion("t", [
  Hello,
  Ready,
  BootFailed,
  Activity,
  OpenError,
  HookResult,
  PrepareStopDone,
  Api,
  Credentials,
  Pong,
]);
export type AgentMessage = z.infer<typeof AgentMessage>;

const Welcome = z
  .object({
    t: z.literal("welcome"),
    activityIntervalS: z.number(),
    hookTimeoutsS: z.object({
      boot: z.number(),
      ready: z.number(),
      stop: z.number(),
    }),
    hostname: z.string().optional(),
  })
  .meta({ title: "Welcome" });

const Open = z
  .object({
    t: z.literal("open"),
    stream: z.string(),
  })
  .meta({ title: "Open" });

const PrepareStop = z
  .object({
    t: z.literal("prepareStop"),
    id: z.string(),
  })
  .meta({ title: "PrepareStop" });

const ApiResult = z
  .object({
    t: z.literal("api.result"),
    id: z.string(),
    status: int,
    body: anyJson,
  })
  .meta({ title: "ApiResult" });

const CredentialsResult = z
  .object({
    t: z.literal("credentials.result"),
    id: z.string(),
    ok: z.boolean(),
    value: anyJson.optional(),
    error: z.string().optional(),
  })
  .meta({ title: "CredentialsResult" });

const Ping = z
  .object({
    t: z.literal("ping"),
    id: z.string(),
  })
  .meta({ title: "Ping" });

export const GatewayMessage = z.discriminatedUnion("t", [
  Welcome,
  Open,
  PrepareStop,
  ApiResult,
  CredentialsResult,
  Ping,
]);
export type GatewayMessage = z.infer<typeof GatewayMessage>;

const LocalCredentialsRequest = z
  .object({
    t: z.literal("credentials"),
    name: z.string(),
  })
  .meta({ title: "LocalCredentialsRequest" });

const LocalApiRequest = z
  .object({
    t: z.literal("api"),
    method: z.string(),
    path: z.string(),
    body: anyJson.optional(),
  })
  .meta({ title: "LocalApiRequest" });

export const LocalRequest = z.discriminatedUnion("t", [LocalCredentialsRequest, LocalApiRequest]);
export type LocalRequest = z.infer<typeof LocalRequest>;

export const LocalCredentialsReply = z
  .object({
    ok: z.boolean(),
    value: anyJson.optional(),
    error: z.string().optional(),
  })
  .meta({ title: "LocalCredentialsReply" });
export type LocalCredentialsReply = z.infer<typeof LocalCredentialsReply>;

export const LocalApiReply = z
  .object({
    status: int,
    body: anyJson.optional(),
    error: z.string().optional(),
  })
  .meta({ title: "LocalApiReply" });
export type LocalApiReply = z.infer<typeof LocalApiReply>;

export const wireKinds = {
  Preamble,
  StreamReply,
  AgentMessage,
  GatewayMessage,
  LocalRequest,
  LocalCredentialsReply,
  LocalApiReply,
};
export type WireKind = keyof typeof wireKinds;

export type ReadResult<T> =
  | { kind: "message"; message: T }
  | { kind: "unknown"; t: string }
  | { kind: "invalid"; error: z.ZodError; problem: string };

const knownTypes = new Map<WireKind, ReadonlySet<string>>();
for (const [kind, schema] of Object.entries(wireKinds)) {
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const types = schema.options.map((option) => option.shape.t.value);
    knownTypes.set(kind as WireKind, new Set(types));
  }
}

export function readWire<K extends WireKind>(
  kind: K,
  value: unknown,
): ReadResult<z.infer<(typeof wireKinds)[K]>> {
  const known = knownTypes.get(kind);
  const t = (value as { t?: unknown } | null)?.t;
  if (known && typeof t === "string" && t !== "" && !known.has(t)) {
    return { kind: "unknown", t };
  }

  const parsed = wireKinds[kind].safeParse(value);
  if (!parsed.success) {
    return { kind: "invalid", error: parsed.error, problem: describeIssues(parsed.error) };
  }
  return { kind: "message", message: parsed.data as z.infer<(typeof wireKinds)[K]> };
}

function describeIssues(error: z.ZodError): string {
  const described = error.issues.map((issue) => {
    if (issue.path.length === 0) {
      return issue.message;
    }
    return `${issue.path.join(".")}: ${issue.message}`;
  });
  return described.join("; ");
}
