import { mock } from "node:test";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;
const RealTimeout = realSetTimeout(() => {}, 0).constructor;

/** How long each step waits on the real clock, so Postgres, child processes and sockets can answer. */
const REAL_PAUSE_MS = 4;

export interface PassOptions {
  /** How far each step moves the fake clock. Default 100 ms. */
  stepMs?: number;
  /** Stops early once this holds. */
  until?: () => boolean | Promise<boolean>;
}

/**
 * Puts setTimeout, setInterval and Date on a clock that only passTime moves, starting at the real
 * time. Timers made before this stay on the real clock.
 *
 * Clearing is routed by where a timer came from, which the mock alone gets wrong: it would leave a
 * real timer running, and would take a timer left over from an earlier fake clock for a new one
 * with the same number (a pg pool keeps such timers for its idle connections).
 */
export function fakeTime(): void {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

  const made = new WeakSet<object>();
  const fake = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
  };

  const remember = (timer: NodeJS.Timeout): NodeJS.Timeout => {
    made.add(timer);
    return timer;
  };
  const clearWith = (
    clearFake: (timer: NodeJS.Timeout) => void,
    clearReal: (timer: NodeJS.Timeout) => void,
  ) => {
    return (timer?: unknown) => {
      if (timer instanceof RealTimeout) {
        clearReal(timer as NodeJS.Timeout);
        return;
      }
      if (typeof timer === "object" && timer !== null && made.has(timer)) {
        clearFake(timer as NodeJS.Timeout);
      }
    };
  };

  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    return remember(fake.setTimeout(...args));
  }) as typeof setTimeout;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    return remember(fake.setInterval(...args));
  }) as typeof setInterval;
  globalThis.clearTimeout = clearWith(fake.clearTimeout, realClearTimeout) as typeof clearTimeout;
  globalThis.clearInterval = clearWith(fake.clearInterval, realClearInterval) as typeof clearInterval;
}

/**
 * Back to the real clock. A timer still waiting on the fake clock never fires, so stop whatever
 * made one (a host, a provider call) before this.
 */
export function realTime(): void {
  mock.timers.reset();
}

/** Waits on the real clock, whichever clock setTimeout is on. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

/**
 * Moves the fake clock forward by `ms`, a step at a time, with a short real wait after each step
 * so real I/O goes on. Returns whether `until` held (true with no `until`).
 */
export async function passTime(ms: number, options: PassOptions = {}): Promise<boolean> {
  const stepMs = options.stepMs ?? 100;
  const until = options.until;
  let passed = 0;

  while (passed < ms) {
    if (until && (await until())) {
      return true;
    }
    const step = Math.min(stepMs, ms - passed);
    mock.timers.tick(step);
    passed += step;
    await pause(REAL_PAUSE_MS);
  }

  if (until) {
    return until();
  }
  return true;
}

/**
 * Moves the fake clock until the promise settles, and gives its outcome. Fails if it hasn't
 * settled after `limitMs` of fake time.
 */
export async function whileTimePasses<T>(pending: Promise<T>, limitMs: number, stepMs?: number): Promise<T> {
  let settled = false;
  const done = () => {
    settled = true;
  };
  pending.then(done, done);

  const options: PassOptions = { until: () => settled };
  if (stepMs !== undefined) {
    options.stepMs = stepMs;
  }
  const inTime = await passTime(limitMs, options);
  if (!inTime) {
    throw new Error(`still pending after ${limitMs} ms on the fake clock`);
  }
  return pending;
}
