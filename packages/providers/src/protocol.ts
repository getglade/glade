/**
 * Provider protocol v1: the contract every provider implements, ProviderV1. A provider is a module
 * that default-exports defineProvider(setup) and runs in the process that loads it. An executable
 * that speaks the same verbs as JSON on stdin and stdout (docs/provider-protocol.md) is driven
 * through `ExecutableProvider`, the adapter for providers written in other languages.
 *
 * Providers only run compute. Only the core starts and stops leaves: a provider never stops a leaf
 * on its own, runs no idle timer and saves no files.
 */

export const PROVIDER_PROTOCOL = "1.0";

export type Arch = "amd64" | "arm64";

/** What a leaf is made from. The image builder produces these; see apps/server/src/images. */
export interface ImageArtifact {
  kind: "oci";
  /**
   * Pullable reference by digest, e.g. registry.example.com/glade/leaf@sha256:…, or with
   * `registry: local` the image's ID in the server's Docker engine.
   */
  ref: string;
  arch: Arch;
}

export interface Size {
  cpu: number;
  memoryMb: number;
  diskGb: number;
}

export interface Capabilities {
  images: "oci"[];
  arch: Arch[];
  channel: "dial-home" | "stdio";
  sizes: Size[];
}

export interface ProviderInfo {
  protocol: string; // "1.x"
  name: string;
  version: string;
  capabilities: Capabilities;
  /** JSON Schema for this provider's `config`. */
  configSchema: Record<string, unknown>;
}

/** What the agent needs. The provider makes these visible to the agent and to nothing else in the leaf. */
export interface AgentEnv {
  /** Gateway base URL the agent dials (dial-home). Present but unused with the stdio channel. */
  GLADE_URL: string;
  GLADE_LEAF: string;
  /** Fresh at every start; revoked when the leaf stops. */
  GLADE_TOKEN: string;
  /** Rex's socket path, fixed for the leaf's life (new leaves: /run/glade/rex.sock). */
  GLADE_REX_SOCKET: string;
  GLADE_CHANNEL: "dial-home" | "stdio";
}

/** Opaque, provider-owned, at most 4 KB of JSON. The core stores it with the leaf. */
export type Handle = Record<string, unknown>;

export type LeafStatus = "running" | "starting" | "stopped" | "missing" | "error";

export interface CreateRequest {
  leafId: string;
  image: ImageArtifact;
  size: Size;
  env: AgentEnv;
  config: Record<string, unknown>;
}
export interface CreateReply {
  handle: Handle;
  /** The size the provider actually chose (rounded up). */
  size: Size;
}

export interface ProviderError {
  code: string;
  message: string;
  retryable: boolean;
}

/** Thrown by a provider module; an executable's error reply becomes one of these. */
export class ProviderFailure extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(e: ProviderError) {
    super(e.message);
    this.code = e.code;
    this.retryable = e.retryable;
  }
}

/** A byte pipe for one connection to the leaf's agent (the stdio channel). */
export interface Channel {
  readable: NodeJS.ReadableStream;
  writable: NodeJS.WritableStream;
  close(): void;
}

/**
 * Every verb is idempotent as the docs say: `create` per leafId, `start` if running, `stop` if
 * stopped, `destroy` if gone. `status` is read-only and never starts anything. `channel` fails with
 * code `not_running` if the compute is stopped; it never starts it.
 *
 * Timeouts are the core's: 10 s for status, 120 s for create, 120 s for start/stop/destroy.
 */
export interface ProviderV1 {
  info(): Promise<ProviderInfo>;
  create(req: CreateRequest): Promise<CreateReply>;
  start(req: { handle: Handle; env: AgentEnv; config: Record<string, unknown> }): Promise<void>;
  stop(req: { handle: Handle; config: Record<string, unknown> }): Promise<void>;
  destroy(req: { handle: Handle; config: Record<string, unknown> }): Promise<void>;
  status(req: {
    handle: Handle;
    config: Record<string, unknown>;
  }): Promise<{ status: LeafStatus; message?: string }>;
  /** Only for providers with `channel: "stdio"`. */
  channel?(req: { handle: Handle; config: Record<string, unknown> }): Promise<Channel>;
}

export const VERB_TIMEOUT_MS = {
  info: 10_000,
  status: 10_000,
  create: 120_000,
  start: 120_000,
  stop: 120_000,
  destroy: 120_000,
  channel: 30_000,
} as const;
