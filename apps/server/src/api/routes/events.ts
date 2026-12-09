import { createRouter } from "../app.ts";
import { cursorOf, eventBacklog, streamEvents } from "../events.ts";
import { defineRoute, E400, E403 } from "../route.ts";
import * as S from "../schemas.ts";

export const events = createRouter().openapi(
  defineRoute({
    method: "get",
    path: "/",
    operationId: "streamEvents",
    summary: "Server-sent events from the outbox, after a cursor (query `after` or the Last-Event-ID header)",
    tags: ["events"],
    callers: ["operator"],
    request: { query: S.EventsQuery },
    responses: {
      200: {
        description: "A text/event-stream of Event objects",
        content: { "text/event-stream": { schema: S.Event } },
      },
      400: E400,
      403: E403,
    },
  }),
  (c) => {
    const { after } = c.req.valid("query");
    const cursor = cursorOf(c.req.header("last-event-id"), after);

    const wantsStream = c.env.evidence.via === "http" && c.req.method === "GET";
    if (!wantsStream) {
      return eventBacklog(c, cursor);
    }
    return streamEvents(c, cursor);
  },
);
