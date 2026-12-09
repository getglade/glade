import type { AgentMessage } from "@glade/protocol/agent";
import { getLogger } from "@glade/log";

const log = getLogger("idle");

export interface IdleOptions {
  stopMs: number;
  inputMs: number;
  busyMs: number;
}

/** A report counts as busy from this share of a CPU, or this many stream bytes, over its interval. */
const BUSY_CPU_FRACTION = 0.05;
const BUSY_STREAM_BYTES = 4096;

/**
 * Sleep for leaves nobody uses. The gateway sees everything it goes by: the streams open to each
 * leaf, people's input and the agents' activity reports. The server says which leaves run
 * (started, stopped), and stops one when this asks it to.
 */
export class Idle {
  private stop: (leafId: string) => Promise<unknown>;
  private opts: IdleOptions;
  private refs = new Map<string, number>();
  private timers = new Map<string, NodeJS.Timeout>();
  private lastInput = new Map<string, number>();
  private lastBusy = new Map<string, number>();
  private holds = new Map<string, number>();
  private ticker: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(stop: (leafId: string) => Promise<unknown>, opts: IdleOptions) {
    this.stop = stop;
    this.opts = opts;
    if (this.opts.inputMs > 0) {
      const shortest = Math.min(this.opts.inputMs, this.opts.busyMs || this.opts.inputMs);
      const tick = Math.min(30_000, Math.max(500, shortest / 4));
      this.ticker = setInterval(() => this.check(), tick);
      this.ticker.unref();
    }
  }

  close() {
    clearInterval(this.ticker);
    for (const t of this.timers.values()) {
      clearTimeout(t);
    }
    this.timers.clear();
  }

  /** Whether the server has said the leaf runs. */
  running(leafId: string): boolean {
    return this.lastInput.has(leafId);
  }

  started(leafId: string) {
    const now = Date.now();
    this.lastInput.set(leafId, now);
    this.lastBusy.set(leafId, now);
    if (!this.refs.get(leafId)) {
      this.schedule(leafId);
    }
  }

  stopped(leafId: string) {
    this.clearTimer(leafId);
    this.lastInput.delete(leafId);
    this.lastBusy.delete(leafId);
  }

  acquire(leafId: string) {
    this.refs.set(leafId, (this.refs.get(leafId) ?? 0) + 1);
    this.clearTimer(leafId);
  }

  release(leafId: string) {
    const n = Math.max(0, (this.refs.get(leafId) ?? 0) - 1);
    if (n) {
      this.refs.set(leafId, n);
    } else {
      this.refs.delete(leafId);
    }
    if (!n) {
      this.schedule(leafId);
    }
  }

  input(leafId: string) {
    this.lastInput.set(leafId, Date.now());
  }

  activity(leafId: string, a: Extract<AgentMessage, { t: "activity" }>) {
    if (!this.lastBusy.has(leafId)) {
      return;
    }

    const busyCpu = a.cpuMs >= BUSY_CPU_FRACTION * Math.max(1, a.intervalMs);
    const busyStreams = a.streamBytes >= BUSY_STREAM_BYTES;
    const busy = busyCpu || busyStreams;
    if (busy) {
      this.lastBusy.set(leafId, Date.now());
    }
    log.trace("Activity from {leafId}: {cpuMs}ms CPU, {streamBytes} bytes in {intervalMs}ms ({busy})", {
      leafId,
      cpuMs: a.cpuMs,
      streamBytes: a.streamBytes,
      intervalMs: a.intervalMs,
      busy: busy ? "busy" : "idle",
    });
  }

  hold(leafId: string, until: number) {
    if (until > Date.now()) {
      this.holds.set(leafId, until);
    } else {
      this.holds.delete(leafId);
    }
  }

  heldUntil(leafId: string): number | undefined {
    const until = this.holds.get(leafId);
    return until && until > Date.now() ? until : undefined;
  }

  private schedule(leafId: string) {
    if (this.opts.stopMs <= 0) {
      return;
    }

    this.clearTimer(leafId);
    const timer = setTimeout(() => {
      this.timers.delete(leafId);
      if (this.refs.get(leafId) || this.heldUntil(leafId) || !this.running(leafId)) {
        return;
      }

      log.info("Leaf {leafId} idle for {idleSeconds}s with nothing connected, stopping it", {
        leafId,
        idleSeconds: this.opts.stopMs / 1000,
      });
      this.stop(leafId).catch((error) => {
        log.error("Couldn't stop {leafId}: {error}", { leafId, error });
      });
    }, this.opts.stopMs);
    this.timers.set(leafId, timer);
  }

  private clearTimer(leafId: string) {
    clearTimeout(this.timers.get(leafId));
    this.timers.delete(leafId);
  }

  private check() {
    if (this.checking) {
      return;
    }

    this.checking = true;
    try {
      const now = Date.now();
      for (const id of [...this.lastInput.keys()]) {
        if (this.heldUntil(id)) {
          continue;
        }
        const quietFor = now - (this.lastInput.get(id) ?? now);
        const idleFor = now - (this.lastBusy.get(id) ?? now);
        if (quietFor < this.opts.inputMs || idleFor < this.opts.busyMs) {
          continue;
        }

        log.info(
          "Leaf {leafId}: no input for {quietSeconds}s and not busy for {idleSeconds}s, putting it to sleep",
          {
            leafId: id,
            quietSeconds: Math.round(quietFor / 1000),
            idleSeconds: Math.round(idleFor / 1000),
          },
        );
        this.stopped(id);
        this.stop(id).catch((error) => {
          log.error("Couldn't put {leafId} to sleep: {error}", { leafId: id, error });
        });
      }
    } catch (error) {
      log.error("Idle check failed: {error}", { error });
    } finally {
      this.checking = false;
    }
  }
}
