import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  ownerOf,
  ServiceError,
  type CreateLeafInput,
  type ExtensionHost,
  type ImageRecord,
  type ImageService,
  type Leaf,
  type LeafService,
  type Principal,
  type SessionInfo,
} from "@glade/core";
import {
  ProviderFailure,
  type AgentEnv,
  type Handle,
  type ImageArtifact,
  type LoadedProvider,
  type Providers,
  type Size,
} from "@glade/providers";
import {
  StateConflict,
  type LeafRecord,
  type LeafState,
  type SessionRecord,
  type StopReason,
  type Store,
} from "../store/index.ts";
import { REX_SOCKET } from "../images/tree.ts";
import { getLogger } from "@glade/log";
import type { GatewayNotes } from "@glade/protocol/internal";

const log = getLogger("leaves");

const MAX_HANDLE_BYTES = 4096;
const RECORDED_UP = new Set<LeafState>(["running", "starting", "stopping"]);
const LEAF_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const BAD_NAME = "A leaf's name is 1–64 letters, numbers, spaces, . _ or -.";

/**
 * The leaves' agents, which hold their tunnels at the gateway. The server asks for what a leaf's
 * lifecycle needs and never touches a tunnel's streams.
 */
export interface LeafTunnels {
  /** Whether the leaf's agent holds a control connection. */
  linked(leafId: string): Promise<boolean>;
  /** Whether the agent of a leaf recorded running comes back within `waitMs`. */
  reconnect(leafId: string, waitMs: number): Promise<boolean>;
  /** Keeps opening a starting leaf's stdio channel until its agent answers, for up to `forMs`. */
  dial(leafId: string, forMs: number): void;
  /** Has the agent run its stop hooks; false if it didn't finish in time. */
  prepareStop(leafId: string, timeoutMs: number): Promise<boolean>;
  drop(leafId: string): void;
}

export interface LeafOptions {
  store: Store;
  providers: Providers;
  extensions: ExtensionHost;
  tunnels: LeafTunnels;
  /** GLADE_URL: where dial-home agents reach the gateway. */
  agentUrl: string;
  defaultImage?: string;
  images: ImageService;
  sessions: {
    /** Makes a session on the leaf's Rex: the leaf is running and its agent connected. */
    create(leaf: LeafRecord, label?: string): Promise<SessionInfo>;
    /** Records a session for a leaf that is asleep, for makeMissing to make when it starts. */
    recordWaiting(leaf: LeafRecord, label?: string): Promise<SessionInfo>;
    /** Makes the leaf's recorded sessions its Rex doesn't have: the leaf has just started. */
    makeMissing(leaf: LeafRecord): Promise<void>;
    /** The sessions a destroyed leaf had, already gone from the store. */
    gone(sessions: SessionRecord[]): void;
  };
  /** The gateway that holds the leaves' tunnels, recorded with each start. */
  gatewayId: () => string | null;
}

/** How long a started leaf's agent has to say it is ready. */
const READY_TIMEOUT_MS = 120_000;
/** How long a leaf's stop hooks have before its compute is stopped anyway. */
const PREPARE_STOP_TIMEOUT_MS = 60_000;
/** How long a dial-home agent recorded as up has to reconnect before its leaf is started again. */
const RECONNECT_WAIT_MS = 15_000;

type Waiter = { resolve: () => void; reject: (e: Error) => void };

type HookResult = Omit<GatewayNotes["agent.hookResult"], "leafId">;

export class Leaves implements LeafService {
  readonly changes = new EventEmitter();
  private store: Store;
  private providers: Providers;
  private extensions: ExtensionHost;
  private tunnels: LeafTunnels;
  private opts: LeafOptions;
  private chains = new Map<string, Promise<unknown>>();
  private readyWaiters = new Map<string, Waiter>();
  /** Leaves being created: their image building, then the provider's create. */
  private creating = new Map<string, Promise<void>>();

  constructor(opts: LeafOptions) {
    this.opts = opts;
    this.store = opts.store;
    this.providers = opts.providers;
    this.extensions = opts.extensions;
    this.tunnels = opts.tunnels;
    this.changes.setMaxListeners(0);
  }

  close() {
    for (const w of this.readyWaiters.values()) {
      w.reject(new Error("the server is shutting down"));
    }
    this.readyWaiters.clear();
  }

  async create(caller: Principal, input: CreateLeafInput): Promise<Leaf> {
    const owner = ownerOf(caller);
    const name = String(input.name ?? "").trim();
    if (!LEAF_NAME.test(name)) {
      throw new ServiceError(400, "bad_request", BAD_NAME);
    }

    const lp = input.provider ? this.providers.get(input.provider) : this.providers.default;
    if (!lp) {
      const message = input.provider
        ? `There's no provider "${input.provider}".`
        : "No provider is configured.";
      throw new ServiceError(400, "bad_request", message);
    }
    const caps = lp.info.capabilities;

    const image = await this.imageFor(owner, input);
    const imageId = image.id;
    if (image.status === "failed") {
      const why = image.error ?? "its build failed";
      throw new ServiceError(409, "conflict", `Image ${image.name} didn't build: ${why}`);
    }
    if (image.status === "ready") {
      this.artifactOn(lp, image);
    }

    const size = chooseSize(caps.sizes, input.size);
    if (!size) {
      throw new ServiceError(400, "bad_request", `Provider "${lp.name}" offers no size that large.`);
    }

    const create = { owner, name, provider: lp.name, size, imageId };
    return this.extensions.run("leaf.create", create, () => {
      return this.createOn(lp, owner, { name, image, size });
    });
  }

  private artifactOn(lp: LoadedProvider, image: ImageRecord): ImageArtifact {
    const artifact = this.opts.images.artifactFor(image, lp.info.capabilities);
    if (!artifact) {
      throw new ServiceError(
        409,
        "conflict",
        `Image ${image.name} has no build provider "${lp.name}" can run.`,
      );
    }
    return artifact;
  }

  /** The leaf's image: the one it names by ID or by reference, else the server's default. */
  private async imageFor(owner: string, input: CreateLeafInput): Promise<ImageRecord> {
    if (input.image !== undefined && input.imageId !== undefined) {
      throw new ServiceError(400, "bad_request", "Name an image by its ID or by its reference, not both.");
    }
    if (input.image !== undefined) {
      return this.opts.images.forReference(String(input.image));
    }

    const imageId = input.imageId ?? this.opts.defaultImage;
    if (!imageId) {
      throw new ServiceError(400, "bad_request", "Name an image; this server has no default image.");
    }
    return this.opts.images.get(owner, imageId);
  }

  /** Records the leaf, `creating`, and makes it in the background (finishCreate). */
  private async createOn(
    lp: LoadedProvider,
    owner: string,
    leaf: { name: string; image: ImageRecord; size: Size },
  ): Promise<Leaf> {
    const { name, image, size } = leaf;
    const id = `leaf_${randomUUID()}`;
    let rec: LeafRecord;
    try {
      rec = await this.store.insertLeaf({
        id,
        owner,
        name,
        provider: lp.name,
        imageId: image.id,
        size,
        rexSocket: REX_SOCKET,
      });
    } catch (e) {
      if (e instanceof StateConflict) {
        throw new ServiceError(409, "conflict", e.message);
      }
      throw e;
    }

    const finished = this.finishCreate(rec, lp, image, size).finally(() => {
      this.creating.delete(id);
    });
    this.creating.set(id, finished);
    return toLeaf(rec);
  }

  /** Waits for the leaf's image to build, then has the provider make it; on failure, marks it `error`. */
  private async finishCreate(rec: LeafRecord, lp: LoadedProvider, image: ImageRecord, size: Size) {
    const id = rec.id;
    const t0 = performance.now();
    let built = image;
    try {
      if (built.status !== "ready") {
        built = await this.opts.images.whenReady(image.id);
      }
      if (built.status !== "ready") {
        const why = built.error ?? built.status;
        throw new ServiceError(409, "conflict", `The image ${built.source} didn't build: ${why}`);
      }
      const artifact = this.artifactOn(lp, built);
      const tBuilt = performance.now();

      const handle = await this.providerCreate(rec, lp, artifact, size);
      await this.store.leafCreated(id, handle.handle, handle.size);
      this.changes.emit("state", id, "stopped");
      log.info("Leaf {leafId} ({name}) created on {provider} in {ms}ms (image {imageMs}ms)", {
        leafId: id,
        name: rec.name,
        provider: lp.name,
        owner: rec.owner,
        ms: Math.round(performance.now() - t0),
        imageMs: Math.round(tBuilt - t0),
      });
    } catch (e) {
      const message = (e as Error).message;
      log.warn("Creating leaf {leafId} ({name}) failed: {error}", {
        leafId: id,
        name: rec.name,
        owner: rec.owner,
        error: message,
      });
      const failed = await this.store.leafCreateFailed(id, message).catch(() => undefined);
      if (failed) {
        this.changes.emit("state", id, "error");
      }
    }
  }

  private async providerCreate(
    rec: LeafRecord,
    lp: LoadedProvider,
    artifact: ImageArtifact,
    size: Size,
  ): Promise<{ handle: Handle; size: Size }> {
    try {
      const reply = await lp.impl.create({
        leafId: rec.id,
        image: artifact,
        size,
        env: this.agentEnv(rec, lp, newToken()),
        config: lp.config,
      });
      if (Buffer.byteLength(JSON.stringify(reply.handle)) > MAX_HANDLE_BYTES) {
        await lp.impl.destroy({ handle: reply.handle, config: lp.config }).catch(() => {});
        throw new ProviderFailure({
          code: "bad_handle",
          message: "the provider's handle is over 4 KB",
          retryable: false,
        });
      }
      return { handle: reply.handle, size: reply.size ?? size };
    } catch (e) {
      throw providerError(lp.name, "create", e);
    }
  }

  /** Settles when a leaf being created is made or has failed; at once for any other leaf. */
  private async whenCreated(leafId: string): Promise<void> {
    await this.creating.get(leafId);
  }

  async list(caller: Principal): Promise<Leaf[]> {
    return (await this.store.leavesOf(ownerOf(caller))).map(toLeaf);
  }

  async get(caller: Principal, leafId: string): Promise<Leaf> {
    return toLeaf(await this.owned(caller, leafId));
  }

  async rename(caller: Principal, leafId: string, name: string): Promise<Leaf> {
    await this.owned(caller, leafId);
    name = String(name ?? "").trim();
    if (!LEAF_NAME.test(name)) {
      throw new ServiceError(400, "bad_request", BAD_NAME);
    }

    try {
      const rec = await this.store.renameLeaf(leafId, name);
      if (!rec) {
        throw new ServiceError(404, "not_found", "No such leaf.");
      }
      return toLeaf(rec);
    } catch (e) {
      if (e instanceof StateConflict) {
        throw new ServiceError(409, "conflict", e.message);
      }
      throw e;
    }
  }

  async destroy(caller: Principal, leafId: string): Promise<void> {
    await this.owned(caller, leafId);
    await this.destroyLeaf(leafId);
  }

  async start(caller: Principal, leafId: string): Promise<Leaf> {
    await this.owned(caller, leafId);
    return toLeaf(await this.serial(leafId, () => this.doStart(leafId, "user")));
  }

  async stop(caller: Principal, leafId: string): Promise<Leaf> {
    await this.owned(caller, leafId);
    return toLeaf(await this.stopLeaf(leafId, "user"));
  }

  async sessions(caller: Principal, leafId: string): Promise<SessionInfo[]> {
    await this.owned(caller, leafId);
    const sessions = await this.store.sessionsOn(leafId);
    return sessions.map(sessionInfo);
  }

  async createSession(caller: Principal, leafId: string, input: { label?: string }): Promise<SessionInfo> {
    const leaf = await this.owned(caller, leafId);
    refuseFailed(leaf);

    const label = input.label?.trim() || undefined;
    if (leaf.state === "creating") {
      return this.opts.sessions.recordWaiting(leaf, label);
    }
    try {
      return await this.serial(leafId, () => this.openSession(leafId, label));
    } catch (e) {
      if (e instanceof ServiceError) {
        throw e;
      }
      const message = `Couldn't open a session on the leaf: ${(e as Error).message}`;
      throw new ServiceError(502, "session_failed", message);
    }
  }

  /** In the leaf's queue: on a leaf that is up, now; on one that is asleep, when it next starts. */
  private async openSession(leafId: string, label?: string): Promise<SessionInfo> {
    const leaf = await this.store.leaf(leafId);
    if (!leaf) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }

    if (leaf.state === "running" && (await this.tunnels.linked(leafId))) {
      return this.opts.sessions.create(leaf, label);
    }
    return this.opts.sessions.recordWaiting(leaf, label);
  }

  /**
   * The leaf, running with its agent ready: started unless it already runs with its tunnel up.
   * `linked`: the gateway has just seen the tunnel up, so it isn't asked again.
   */
  async ensureAwake(leafId: string, linked: boolean): Promise<LeafRecord> {
    const quick = await this.store.leaf(leafId);
    if (!quick) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }

    this.provider(quick);
    const up = quick.state === "running" && (linked || (await this.tunnels.linked(leafId)));
    if (up) {
      return quick;
    }
    return this.serial(leafId, () => this.doStart(leafId, "wake"));
  }

  stopLeaf(leafId: string, reason: StopReason): Promise<LeafRecord> {
    return this.serial(leafId, () => this.doStop(leafId, reason));
  }

  /**
   * Stops the leaf, with the reason "idle", once its last session has ended. The leaf and its record
   * are kept: only an explicit destroy removes a leaf. The sessions are counted
   * in the leaf's queue, so a session opened since the last one ended keeps the leaf running, and a
   * leaf already stopped (by the gateway's idle stop, say) is left as it is. A failure is logged.
   */
  async stopIfEmpty(leafId: string): Promise<void> {
    try {
      await this.serial(leafId, async () => {
        const leaf = await this.store.leaf(leafId);
        if (!leaf) {
          return;
        }
        const sessions = await this.store.sessionsOn(leafId);
        if (sessions.length > 0) {
          return;
        }
        await this.doStop(leafId, "idle");
      });
    } catch (error) {
      log.error("Couldn't stop leaf {leafId} after its last session ended: {error}", { leafId, error });
    }
  }

  destroyLeaf(leafId: string): Promise<void> {
    return this.serial(leafId, async () => {
      await this.whenCreated(leafId);
      const leaf = await this.store.leaf(leafId);
      if (!leaf) {
        return;
      }

      const lp = this.providers.get(leaf.provider);
      if (leaf.state !== "stopped" && leaf.state !== "creating" && leaf.state !== "error") {
        await this.doStop(leafId, "user").catch((error) => {
          log.warn("Stopping {leafId} before destroying it failed: {error}", { leafId, error });
        });
      }
      this.tunnels.drop(leafId);

      if (lp && leaf.handle) {
        try {
          await lp.impl.destroy({ handle: leaf.handle, config: lp.config });
        } catch (e) {
          throw providerError(lp.name, "destroy", e);
        }
      }

      const sessions = await this.store.sessionsOn(leafId);
      await this.store.leafDestroyed(leafId);
      this.changes.emit("state", leafId, "destroyed");
      this.opts.sessions.gone(sessions);
      log.info("Leaf {leafId} ({name}) destroyed", { leafId, name: leaf.name, owner: leaf.owner });
    });
  }

  async reconcile(): Promise<void> {
    for (const leaf of await this.store.leavesIn(["creating"])) {
      if (!this.creating.has(leaf.id)) {
        log.warn("Leaf {leafId} was being created when the server stopped: marking it failed", {
          leafId: leaf.id,
        });
        await this.store.leafCreateFailed(leaf.id, "The server restarted while the leaf was being created.");
      }
    }
    for (const leaf of await this.store.leavesIn(["starting", "running", "stopping"])) {
      await this.serial(leaf.id, () => this.reconcileLeaf(leaf));
    }
  }

  private async reconcileLeaf(leaf: LeafRecord): Promise<void> {
    const lp = this.providers.get(leaf.provider);
    if (!lp || !leaf.handle) {
      log.error("Leaf {leafId} uses provider {provider}, which isn't configured: marking it stopped", {
        leafId: leaf.id,
        provider: leaf.provider,
      });
      await this.markStopped(leaf.id, "reconciled", `provider ${leaf.provider} isn't configured`);
      return;
    }

    const status = await lp.impl.status({ handle: leaf.handle, config: lp.config }).catch((e) => ({
      status: "error" as const,
      message: String(e?.message ?? e),
    }));
    const ctx = { leafId: leaf.id, recorded: leaf.state, status: status.status };

    if (status.status === "running" && leaf.state === "running") {
      log.info("Leaf {leafId} is still running: the gateway resumes its idle stop", ctx);
      return;
    }

    if (status.status === "stopped" || status.status === "missing") {
      log.info("Leaf {leafId} was recorded {recorded} but is {status}: marking it stopped", ctx);
      const error = status.status === "missing" ? "the provider has no record of this leaf" : undefined;
      await this.markStopped(leaf.id, "reconciled", error);
      return;
    }

    log.info("Leaf {leafId} was recorded {recorded} and is {status}: stopping it", ctx);
    await this.doStop(leaf.id, "reconciled").catch(async (error) => {
      log.error("Couldn't stop {leafId} while reconciling: {error}", { leafId: leaf.id, error });
    });
  }

  private async doStart(leafId: string, reason: "user" | "wake"): Promise<LeafRecord> {
    const leaf = await this.startOrReconnect(leafId, reason);

    try {
      await this.opts.sessions.makeMissing(leaf);
    } catch (error) {
      log.warn("Couldn't make the sessions {leafId}'s Rex is missing: {error}", { leafId, error });
    }
    return leaf;
  }

  private async startOrReconnect(leafId: string, reason: "user" | "wake"): Promise<LeafRecord> {
    await this.whenCreated(leafId);
    let leaf = await this.store.leaf(leafId);
    if (!leaf) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }
    refuseFailed(leaf);
    if (leaf.state === "creating" || !leaf.handle) {
      throw new ServiceError(409, "conflict", "The leaf is still being created.");
    }
    const lp = this.provider(leaf);

    if (RECORDED_UP.has(leaf.state)) {
      if (leaf.state === "running" && (await this.agentReconnects(leaf, lp))) {
        return leaf;
      }
      leaf = await this.stopAgentBeforeItsTokenIsReplaced(leaf);
    }

    const input = { leaf: toLeaf(leaf), reason };
    return this.extensions.run("leaf.start", input, () => this.boot(leafId, lp, reason));
  }

  private async boot(leafId: string, lp: LoadedProvider, reason: "user" | "wake"): Promise<LeafRecord> {
    const stdio = lp.info.capabilities.channel === "stdio";
    const t0 = performance.now();
    const token = newToken();
    this.tunnels.drop(leafId);
    let leaf = await this.store.leafStarting(leafId, sha256(token), this.opts.gatewayId());
    this.changes.emit("state", leafId, "starting");
    const ready = this.expectReady(leafId, READY_TIMEOUT_MS);

    try {
      try {
        await lp.impl.start({ handle: leaf.handle!, env: this.agentEnv(leaf, lp, token), config: lp.config });
      } catch (e) {
        throw providerError(lp.name, "start", e);
      }
      const t1 = performance.now();
      if (stdio) {
        this.tunnels.dial(leafId, READY_TIMEOUT_MS);
      }
      await ready.promise;

      leaf = await this.store.leafRunning(leafId);
      this.changes.emit("state", leafId, "running");
      log.info(
        "Leaf {leafId} running in {ms}ms (provider start {startMs}ms, agent ready {readyMs}ms; {reason})",
        {
          leafId,
          reason,
          ms: Math.round(performance.now() - t0),
          startMs: Math.round(t1 - t0),
          readyMs: Math.round(performance.now() - t1),
        },
      );
      return leaf;
    } catch (e) {
      ready.cancel();
      const message = (e as Error).message;
      log.warn("Starting {leafId} failed: {error}", { leafId, error: message });
      this.tunnels.drop(leafId);
      await lp.impl.stop({ handle: leaf.handle!, config: lp.config }).catch((error) => {
        log.error("Couldn't stop {leafId} after a failed start: {error}", { leafId, error });
      });
      await this.markStopped(leafId, "user", message);
      throw e instanceof ServiceError ? e : new ServiceError(502, "start_failed", message);
    }
  }

  /**
   * Whether the agent of a leaf recorded running comes back. An agent only comes back when its
   * compute still runs, so a leaf whose compute is gone isn't waited for: the person waking it is
   * waiting too, and Rex gives a request 10 seconds.
   */
  private async agentReconnects(leaf: LeafRecord, lp: LoadedProvider): Promise<boolean> {
    const computeRuns = await this.computeRuns(leaf, lp);
    if (!computeRuns) {
      return false;
    }

    const stdio = lp.info.capabilities.channel === "stdio";
    const waitMs = stdio ? 2_000 : RECONNECT_WAIT_MS;
    return this.tunnels.reconnect(leaf.id, waitMs);
  }

  private async computeRuns(leaf: LeafRecord, lp: LoadedProvider): Promise<boolean> {
    if (leaf.handle === null) {
      return false;
    }

    try {
      const status = await lp.impl.status({ handle: leaf.handle, config: lp.config });
      return status.status === "running";
    } catch (error) {
      log.warn("Couldn't read {leafId}'s status from its provider: {error}", { leafId: leaf.id, error });
      return true;
    }
  }

  private async stopAgentBeforeItsTokenIsReplaced(leaf: LeafRecord): Promise<LeafRecord> {
    log.warn(
      "Leaf {leafId} is recorded {state} but its agent isn't connected: stopping it before starting it again",
      { leafId: leaf.id, state: leaf.state },
    );
    return this.doStop(leaf.id, "reconciled");
  }

  private async doStop(leafId: string, reason: StopReason): Promise<LeafRecord> {
    const leaf = await this.store.leaf(leafId);
    if (!leaf) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }
    if (leaf.state === "stopped" || leaf.state === "creating" || leaf.state === "error") {
      return leaf;
    }

    const lp = this.provider(leaf);
    await this.store.leafStopping(leafId);
    this.changes.emit("state", leafId, "stopping");

    const t0 = performance.now();
    if (await this.tunnels.linked(leafId)) {
      const ok = await this.tunnels.prepareStop(leafId, PREPARE_STOP_TIMEOUT_MS);
      if (!ok) {
        log.warn("Leaf {leafId}'s agent didn't finish its stop hooks; stopping it anyway", { leafId });
      }
    }
    try {
      await lp.impl.stop({ handle: leaf.handle!, config: lp.config });
    } catch (e) {
      this.tunnels.drop(leafId);
      throw providerError(lp.name, "stop", e);
    }

    this.tunnels.drop(leafId);
    const rec = await this.markStopped(leafId, reason);
    const ms = Math.round(performance.now() - t0);
    log.info("Leaf {leafId} stopped ({reason}) in {ms}ms", { leafId, reason, ms });
    return rec;
  }

  private async markStopped(leafId: string, reason: StopReason, error?: string): Promise<LeafRecord> {
    const rec = await this.store.leafStopped(leafId, reason, error);
    this.changes.emit("state", leafId, "stopped");
    return rec;
  }

  private expectReady(leafId: string, timeoutMs: number) {
    this.readyWaiters.get(leafId)?.reject(new Error("superseded by a newer start"));

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const promise = new Promise<void>((resolve, reject) => {
      const finish = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.readyWaiters.get(leafId) === waiter) {
          this.readyWaiters.delete(leafId);
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };
      const waiter: Waiter = { resolve: () => finish(), reject: (e) => finish(e) };
      this.readyWaiters.set(leafId, waiter);
      timer = setTimeout(() => {
        const message = `The leaf's agent wasn't ready within ${timeoutMs / 1000}s.`;
        finish(new ServiceError(504, "start_timeout", message));
      }, timeoutMs);
    });
    promise.catch(() => {});

    return {
      promise,
      cancel: () => this.readyWaiters.get(leafId)?.reject(new Error("cancelled")),
    };
  }

  /** The leaf's agent says it is ready: the start waiting for it goes on, or a starting leaf is running. */
  ready(leafId: string) {
    const w = this.readyWaiters.get(leafId);
    if (w) {
      return w.resolve();
    }

    this.store
      .leaf(leafId)
      .then(async (l) => {
        if (l?.state !== "starting") {
          return;
        }
        await this.store.leafRunning(leafId);
        this.changes.emit("state", leafId, "running");
      })
      .catch((error) => {
        log.error("Couldn't record {leafId} as running: {error}", { leafId, error });
      });
  }

  /** A boot hook failed in the leaf: the start waiting for it fails with the hook's output. */
  bootFailed(leafId: string, m: { hook: string; exitCode: number; output: string }) {
    const message = `Boot hook ${m.hook} failed (exit ${m.exitCode}): ${String(m.output).slice(-4096)}`;
    log.warn("Leaf {leafId}: {message}", { leafId, message });
    this.readyWaiters.get(leafId)?.reject(new ServiceError(502, "boot_failed", message));
  }

  hookResult(leafId: string, r: HookResult) {
    const props = { leafId, phase: r.phase, hook: r.hook, exitCode: r.exitCode };
    if (r.ok) {
      log.info("Leaf {leafId}: {phase} hook {hook} ran", props);
      return;
    }

    log.error("Leaf {leafId}: {phase} hook {hook} failed with exit code {exitCode}", {
      ...props,
      output: r.output,
    });
  }

  private agentEnv(leaf: LeafRecord, lp: LoadedProvider, token: string): AgentEnv {
    return {
      GLADE_URL: this.opts.agentUrl,
      GLADE_LEAF: leaf.id,
      GLADE_TOKEN: token,
      GLADE_REX_SOCKET: leaf.rexSocket,
      GLADE_CHANNEL: lp.info.capabilities.channel,
    };
  }

  private provider(leaf: LeafRecord): LoadedProvider {
    const lp = this.providers.get(leaf.provider);
    if (!lp) {
      throw new ServiceError(
        502,
        "provider_error",
        `Provider "${leaf.provider}" isn't configured on this server.`,
      );
    }
    return lp;
  }

  private async owned(caller: Principal, leafId: string): Promise<LeafRecord> {
    const leaf = await this.store.leaf(leafId);
    if (!leaf || leaf.owner !== ownerOf(caller)) {
      throw new ServiceError(404, "not_found", "No such leaf.");
    }
    return leaf;
  }

  private serial<T>(leafId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(leafId) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => {});
    this.chains.set(leafId, tail);
    tail.then(() => {
      if (this.chains.get(leafId) === tail) {
        this.chains.delete(leafId);
      }
    });
    return next;
  }
}

export function toLeaf(r: LeafRecord): Leaf {
  const l: Leaf = {
    id: r.id,
    owner: r.owner,
    name: r.name,
    provider: r.provider,
    imageId: r.imageId,
    size: r.size,
    state: r.state,
    rexSocket: r.rexSocket,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  if (r.error) {
    l.error = r.error;
  }
  return l;
}

export function sessionInfo(r: SessionRecord): SessionInfo {
  return {
    sessionId: r.sessionId,
    leafId: r.leafId,
    label: r.label,
    waiting: r.rexSessionId === null,
    createdAt: r.createdAt,
  };
}

/** A leaf whose create failed can't start or take sessions: its owner sees why, and destroys it. */
function refuseFailed(leaf: LeafRecord): void {
  if (leaf.state === "error" && !leaf.handle) {
    const why = leaf.error ?? "it failed";
    throw new ServiceError(409, "create_failed", `The leaf couldn't be created: ${why}`);
  }
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function providerError(provider: string, verb: string, e: unknown): ServiceError {
  if (e instanceof ServiceError) {
    return e;
  }

  const err = e as Error & { code?: string };
  const message = err?.message ?? String(e);
  log.error("Provider {provider} failed {verb}: {error}", { provider, verb, error: message });
  return new ServiceError(
    502,
    "provider_error",
    `Provider "${provider}" couldn't ${verb} the leaf: ${message}`,
  );
}

function chooseSize(sizes: Size[], want: Partial<Size> = {}): Size | undefined {
  const fits = sizes.filter((s) => {
    return s.cpu >= (want.cpu ?? 0) && s.memoryMb >= (want.memoryMb ?? 0) && s.diskGb >= (want.diskGb ?? 0);
  });
  if (!Object.keys(want).length) {
    return sizes[0];
  }
  return fits.sort((a, b) => a.cpu - b.cpu || a.memoryMb - b.memoryMb || a.diskGb - b.diskGb)[0];
}
