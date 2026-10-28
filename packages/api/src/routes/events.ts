import type { ChangeEvent } from "@watchtower/contract";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ChangeFeed } from "../changes.ts";

// A comment on the stream at this interval, so a proxy does not close an idle stream.
export const EVENT_PING_MS = 15_000;

// GET /events: `ready` first, then a `change` for each table that a transaction changed. The stream
// subscribes before it sends ready, so a change after the load of the client is never lost.
export function eventRoutes(changes: ChangeFeed, { pingMs = EVENT_PING_MS }: { pingMs?: number } = {}) {
  return new Hono().get("/", (c) => {
    // The feed closes when the api shuts down. A 503 is not a stream, so the socket can close after it.
    if (changes.isClosed) return c.json({ error: "the api shuts down" }, 503);
    return streamSSE(c, async (stream) => {
      // One write at a time, in order.
      let queue = Promise.resolve();
      const send = (write: () => Promise<unknown>) => {
        queue = queue.then(write).then(
          () => {},
          () => stream.abort(),
        );
      };
      const ready = () => send(() => stream.writeSSE({ event: "ready", data: "{}" }));
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const unsubscribe = changes.subscribe({
        change: (topic) => send(() => stream.writeSSE({ event: "change", data: JSON.stringify({ topic } satisfies ChangeEvent) })),
        ready,
        end,
      });
      stream.onAbort(end);
      if (stream.aborted) end();
      ready();
      const ping = setInterval(() => send(() => stream.write(": ping\n\n")), pingMs);
      await ended;
      clearInterval(ping);
      unsubscribe();
      await queue;
    });
  });
}
