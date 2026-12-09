/**
 * Disconnects, checked in the installed sources: when the client goes away, @hono/node-server
 * 2.1.11 (`writeFromReadableStreamDefaultReader`) cancels the response body's reader on the
 * outgoing "close" event; hono 4.13.23's StreamingApi (utils/stream.js) turns that cancel into
 * `abort()`, which runs the `onAbort` listeners. streamSSE (helper/streaming/sse.js) closes the
 * stream when its callback returns.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import { asc, gt } from "drizzle-orm";
import { events } from "../store/schema.ts";
import { getLogger } from "@glade/log";
import type { z } from "zod";
import type { AppEnv } from "./app.ts";
import type { Db } from "./db.ts";
import type { Event } from "./schemas.ts";

const log = getLogger("api");

const BATCH = 500;
const BACKLOG = 1000;
const PING_AFTER_MS = 15_000;
const POLL_MS = 1_000;

export interface EventStreams {
  open: Set<() => void>;
}

async function eventsAfter(db: Db, after: number, limit: number): Promise<z.output<typeof Event>[]> {
  const rows = await db
    .select()
    .from(events)
    .where(gt(events.seq, after))
    .orderBy(asc(events.seq))
    .limit(limit);
  return rows.map((r) => ({
    seq: r.seq,
    type: r.type,
    at: r.createdAt.toISOString(),
    data: r.data as Record<string, unknown>,
  }));
}

function sseFrames(evs: { seq: number; type: string }[]): string {
  const frames = evs.map((e) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  return frames.join("");
}

export function cursorOf(lastEventId: string | undefined, after: number | undefined): number {
  const trimmed = lastEventId?.trim();
  if (trimmed !== undefined && /^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  return after ?? 0;
}

export async function eventBacklog(c: Context<AppEnv>, cursor: number) {
  const backlog = await eventsAfter(c.var.services.db, cursor, BACKLOG);
  return c.body(sseFrames(backlog), 200, { "content-type": "text/event-stream" });
}

export function streamEvents(c: Context<AppEnv>, cursor: number) {
  const { db, events: streams } = c.var.services;
  c.header("x-accel-buffering", "no");
  return streamSSE(c, (stream) => pollInto(stream, db, streams, cursor));
}

async function pollInto(stream: SSEStreamingApi, db: Db, streams: EventStreams, start: number) {
  const stopped = new AbortController();
  const stop = () => {
    stopped.abort();
  };
  streams.open.add(stop);
  stream.onAbort(stop);

  let cursor = start;
  let lastWrite = Date.now();
  await stream.write(": glade events\n\n");

  try {
    while (!stopped.signal.aborted) {
      let batch;
      do {
        batch = await eventsAfter(db, cursor, BATCH);
        if (stopped.signal.aborted) {
          return;
        }
        if (batch.length > 0) {
          await stream.write(sseFrames(batch));
          cursor = batch[batch.length - 1]!.seq;
          lastWrite = Date.now();
        }
      } while (batch.length === BATCH);

      const quietFor = Date.now() - lastWrite;
      if (quietFor > PING_AFTER_MS) {
        await stream.write(": ping\n\n");
        lastWrite = Date.now();
      }

      await sleep(POLL_MS, undefined, { signal: stopped.signal }).catch(() => {});
    }
  } catch (error) {
    log.error("event stream failed: {error}", { error });
  } finally {
    streams.open.delete(stop);
  }
}
