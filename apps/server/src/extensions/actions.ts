import { Denied, type ActionName } from "@glade/core";
import type { HostLogger } from "./log.ts";
import { errorMessage } from "./timeout.ts";

const UNAVAILABLE = "This can't be checked right now. Try again in a few minutes.";

type AnyActionHandler = (c: unknown) => void | Promise<void>;

export interface ActionEntry {
  extension: string;
  handler: AnyActionHandler;
}

export interface ActionOptions {
  action: ActionName;
  failClosed: boolean;
  timeoutMs: number;
  log: HostLogger;
  /** What a handler gets as `c`. Throws when it can't be built, e.g. before the host is started. */
  context: () => unknown;
}

/**
 * Runs an action's handlers one after another, then `perform`. A handler that throws `Denied` stops
 * the action. Any other throw, or a timeout, follows the action's FAIL_CLOSED rule: denied, or
 * logged and skipped.
 */
export async function runAction<T>(
  entries: readonly ActionEntry[],
  opts: ActionOptions,
  perform: () => Promise<T>,
): Promise<T> {
  for (const entry of entries) {
    const failure = await runHandler(entry, opts);
    if (failure === undefined) {
      continue;
    }

    if (failure instanceof Denied) {
      throw failure;
    }

    const closed = opts.failClosed;
    opts.log.error("Extension {extension}: handler on {action} failed, so the action {outcome}: {error}", {
      extension: entry.extension,
      action: opts.action,
      outcome: closed ? "is denied" : "goes ahead",
      error: errorMessage(failure),
    });
    if (closed) {
      throw new Denied(UNAVAILABLE);
    }
  }

  return perform();
}

/** Undefined when the handler returned in time; otherwise what it threw, or a timeout error. */
async function runHandler(entry: ActionEntry, opts: ActionOptions): Promise<unknown> {
  let c: unknown;
  try {
    c = opts.context();
  } catch (error) {
    return error;
  }

  let handle: NodeJS.Timeout | undefined;
  const timedOut = new Promise<Error>((resolve) => {
    handle = setTimeout(() => resolve(new Error(`timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs);
  });

  const ran = Promise.resolve()
    .then(() => entry.handler(c))
    .then(
      () => undefined,
      (error: unknown) => error ?? new Error("threw nothing"),
    );

  try {
    return await Promise.race([ran, timedOut]);
  } finally {
    clearTimeout(handle);
  }
}
