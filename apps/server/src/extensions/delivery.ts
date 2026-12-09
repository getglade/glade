import type pg from "pg";
import type { EventName, GladeEvent } from "@glade/core";
import type { HostLogger } from "./log.ts";
import { errorMessage, withTimeout } from "./timeout.ts";

/**
 * Sequence numbers are handed out when an event is inserted, not when its transaction commits, so
 * seq 11 can become visible before seq 10 (a rolled-back transaction leaves a permanent gap).
 */
const POLL_MS = 500;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const HANDLER_TIMEOUT_MS = 30_000;
const GAP_WAIT_MS = 10_000;
const BATCH_SIZE = 100;

interface Consumer {
  id: string;
  extension: string;
  event: EventName;
  handler: (e: GladeEvent, signal: AbortSignal) => void | Promise<void>;
  cursor: number;
  saved: number;
  attempts: number;
  gap?: { after: number; since: number };
  timer?: NodeJS.Timeout;
  running?: Promise<void>;
}

export class EventDelivery {
  private consumers: Consumer[] = [];
  private stopped = true;
  private pool: pg.Pool;
  private log: HostLogger;

  constructor(pool: pg.Pool, log: HostLogger) {
    this.pool = pool;
    this.log = log;
  }

  add(extension: string, event: EventName, index: number, handler: Consumer["handler"]): void {
    this.consumers.push({
      id: `${extension}:${event}:${index}`,
      extension,
      event,
      handler,
      cursor: 0,
      saved: 0,
      attempts: 0,
    });
  }

  async init(): Promise<void> {
    if (this.consumers.length === 0) {
      return;
    }

    const ids = this.consumers.map((c) => c.id);
    await this.pool.query(
      `INSERT INTO event_cursors (consumer, seq)
       SELECT id, (SELECT coalesce(max(seq), 0) FROM events) FROM unnest($1::text[]) AS id
       ON CONFLICT (consumer) DO NOTHING`,
      [ids],
    );

    const { rows } = await this.pool.query<{ consumer: string; seq: string }>(
      "SELECT consumer, seq FROM event_cursors WHERE consumer = ANY($1::text[])",
      [ids],
    );
    const bySeq = new Map(rows.map((r) => [r.consumer, Number(r.seq)]));
    for (const c of this.consumers) {
      const seq = bySeq.get(c.id) ?? 0;
      c.cursor = seq;
      c.saved = seq;
    }
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    for (const c of this.consumers) {
      this.schedule(c, 0);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const c of this.consumers) {
      clearTimeout(c.timer);
    }
    await Promise.all(this.consumers.map((c) => c.running));
  }

  private schedule(c: Consumer, delay: number): void {
    if (this.stopped) {
      return;
    }
    c.timer = setTimeout(() => {
      c.running = this.tick(c).then((next) => {
        c.running = undefined;
        this.schedule(c, next);
      });
    }, delay);
  }

  private async tick(c: Consumer): Promise<number> {
    try {
      return await this.drain(c);
    } catch (error) {
      this.log.warn("Extension {extension}: reading events for {consumer} failed: {error}", {
        extension: c.extension,
        consumer: c.id,
        error: errorMessage(error),
      });
      return POLL_MS;
    } finally {
      await this.save(c).catch(() => {});
    }
  }

  private async drain(c: Consumer): Promise<number> {
    const { rows } = await this.pool.query<{ seq: string; type: string; data: unknown; created_at: Date }>(
      `SELECT seq, type, CASE WHEN type = $2 THEN data END AS data, created_at
       FROM events WHERE seq > $1 ORDER BY seq LIMIT $3`,
      [c.cursor, c.event, BATCH_SIZE],
    );

    for (const row of rows) {
      if (this.stopped) {
        return 0;
      }

      const seq = Number(row.seq);
      if (seq !== c.cursor + 1) {
        if (c.gap?.after !== c.cursor) {
          c.gap = { after: c.cursor, since: Date.now() };
        }
        if (Date.now() - c.gap.since < GAP_WAIT_MS) {
          return POLL_MS;
        }
        this.log.warn(
          "Extension {extension}: {consumer} skips event seq {from}..{to}, which never committed",
          {
            extension: c.extension,
            consumer: c.id,
            from: c.cursor + 1,
            to: seq - 1,
          },
        );
      }
      c.gap = undefined;

      if (row.type !== c.event) {
        c.cursor = seq;
        continue;
      }

      const event: GladeEvent = {
        seq,
        type: c.event,
        at: row.created_at.toISOString(),
        data: row.data as GladeEvent["data"],
      };
      try {
        const signal = AbortSignal.timeout(HANDLER_TIMEOUT_MS);
        await withTimeout(() => c.handler(event, signal), HANDLER_TIMEOUT_MS, `handler ${c.id}`);
      } catch (error) {
        c.attempts++;
        const delay = Math.min(RETRY_BASE_MS * 2 ** (c.attempts - 1), RETRY_MAX_MS);
        this.log.error(
          "Extension {extension}: event handler {consumer} failed on seq {seq} (attempt {attempt}, retrying in {delayMs} ms): {error}",
          {
            extension: c.extension,
            consumer: c.id,
            seq,
            event: c.event,
            attempt: c.attempts,
            delayMs: delay,
            error: errorMessage(error),
          },
        );
        return delay;
      }
      c.attempts = 0;
      c.cursor = seq;
      await this.save(c);
    }

    return rows.length === BATCH_SIZE ? 0 : POLL_MS;
  }

  private async save(c: Consumer): Promise<void> {
    if (c.cursor === c.saved) {
      return;
    }
    const seq = c.cursor;
    await this.pool.query(
      "INSERT INTO event_cursors (consumer, seq) VALUES ($1, $2) ON CONFLICT (consumer) DO UPDATE SET seq = excluded.seq",
      [c.id, seq],
    );
    c.saved = seq;
  }
}
