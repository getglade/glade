import type { Capabilities, ImageArtifact, Size } from "@glade/providers";

/**
 * Who a leaf belongs to. The core never reads it: it takes it from the caller and compares it. For
 * a Rex client it is the fingerprint of the SSH key the client connected with, so the same key on
 * two machines is the same owner.
 */
export type Owner = string;

/**
 * Who is calling. A call from inside a leaf acts for the leaf's owner. For everyone else, an
 * extension's API middleware says who they are. With none, the core has no accounts and no
 * sign-in: a Rex client is the owner its key names, and everyone who reaches the HTTP API is the
 * operator.
 */
export type Principal =
  | { kind: "owner"; owner: Owner }
  | { kind: "leaf"; owner: Owner; leafId: string }
  | { kind: "operator" };

export type LeafPrincipal = Extract<Principal, { kind: "leaf" }>;

export class ServiceError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The owner whose leaves a caller acts on. The operator owns no leaves: its actions go through the
 * AdminService, which names its target.
 */
export function ownerOf(caller: Principal): Owner {
  if (caller.kind === "operator") {
    throw new ServiceError(
      403,
      "owner_only",
      "The operator owns no leaves. Use the admin service, which names the leaf.",
    );
  }
  return caller.owner;
}

export type LeafState = "creating" | "starting" | "running" | "stopping" | "stopped" | "error";

export interface Leaf {
  id: string;
  owner: Owner;
  name: string;
  provider: string;
  imageId: string;
  size: Size;
  state: LeafState;
  rexSocket: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface SessionInfo {
  sessionId: string;
  leafId: string;
  label: string;
  /**
   * True while the session waits for its leaf to wake: it was created while the leaf was asleep,
   * and the leaf's Rex makes it when the leaf next starts. Its label may be empty until then.
   */
  waiting: boolean;
  createdAt: string;
}

/**
 * A leaf and its sessions, as a caller sees them: each method takes the caller and acts only on the
 * leaves its owner has (ownerOf). Passing a principal is a convention for trusted code such as extensions, not enforcement.
 */
export interface LeafService {
  /**
   * Records the leaf and returns it at once, `creating`: building its image (on first use of a
   * reference) and the provider's create go on in the background. Starting it, or opening a session
   * on it, waits for them. If either fails, the leaf is left in `error`, with why in `error`, until
   * it is destroyed.
   */
  create(caller: Principal, input: CreateLeafInput): Promise<Leaf>;
  list(caller: Principal): Promise<Leaf[]>;
  get(caller: Principal, leafId: string): Promise<Leaf>;
  rename(caller: Principal, leafId: string, name: string): Promise<Leaf>;
  destroy(caller: Principal, leafId: string): Promise<void>;
  start(caller: Principal, leafId: string): Promise<Leaf>;
  /** Stops a leaf the caller owns; the stop is recorded with the reason "user". */
  stop(caller: Principal, leafId: string): Promise<Leaf>;
  sessions(caller: Principal, leafId: string): Promise<SessionInfo[]>;
  /**
   * Opens a Rex session on the leaf, running the leaf's image's program (its ENTRYPOINT then CMD,
   * as `docker run` runs them), or a shell when the image sets neither. A leaf that is asleep, or
   * still being created, isn't woken: the session is recorded, waiting, and the leaf's Rex makes it
   * when the leaf next starts, as when a client opens the session.
   */
  createSession(caller: Principal, leafId: string, input: { label?: string }): Promise<SessionInfo>;
}

/**
 * A new leaf. Its image is `imageId` (a registered image), or `image` (an OCI reference, such as
 * `ghcr.io/org/tool:1` or a local `tool:dev`), which the core builds on first use and reuses while
 * the reference names the same image; or else the server's default image. Not both.
 */
export interface CreateLeafInput {
  name: string;
  provider?: string;
  imageId?: string;
  image?: string;
  size?: Partial<Size>;
}

/** What the operator does. Each method names its target: none takes a caller. */
export interface AdminService {
  /** Every owner's leaves, newest first. */
  leaves(): Promise<Leaf[]>;
  /** Stops any leaf, recorded as the operator's stop, or an extension's (billing's cutoff). */
  stopLeaf(leafId: string, reason?: "operator" | "extension"): Promise<Leaf>;
}

export interface ImageRecord {
  id: string;
  /** Whose image it is; null for the operator's, which every owner may use. */
  owner: Owner | null;
  name: string;
  source: string;
  status: "pending" | "building" | "ready" | "failed";
  artifacts: ImageArtifact[];
  /** The source's ENTRYPOINT then CMD, which sessions on the image run; absent for a shell. */
  command?: string[];
  error?: string;
  createdAt: string;
}

export interface ImageService {
  register(owner: Owner | null, input: { name: string; source: string }): Promise<ImageRecord>;
  list(owner: Owner): Promise<ImageRecord[]>;
  /** An image the owner may use: its own or the operator's. With null, the operator's only. */
  get(owner: Owner | null, imageId: string): Promise<ImageRecord>;
  /**
   * The operator's build of the image an OCI reference names: registered on first use and reused
   * while the reference names the same image. It doesn't wait for the build: the record may be
   * `pending` or `building` (see whenReady). A failed build is tried again on the next use.
   */
  forReference(source: string): Promise<ImageRecord>;
  /** The image once its build has finished: `ready`, or `failed` with `error`. */
  whenReady(imageId: string): Promise<ImageRecord>;
  artifactFor(image: ImageRecord, caps: Capabilities): ImageArtifact | undefined;
}

export interface ProviderSummary {
  name: string;
  version: string;
  capabilities: Capabilities;
}

export interface ApiRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}
export interface ApiResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}
export interface ApiDispatch {
  /** A call from inside a leaf: the core vouches for which leaf it is. */
  dispatch(req: ApiRequest, leaf: LeafPrincipal): Promise<ApiResponse>;
}
