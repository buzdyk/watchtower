import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { AckWakeup, type Wakeup, type WakeupReason } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { wakeups } from "../db/schema.ts";
import { HttpError, notFound, now, validate } from "../http.ts";
import { giveBackMessage } from "./messages.ts";

const columns = {
  id: wakeups.id,
  runId: wakeups.runId,
  reason: wakeups.reason,
  refId: wakeups.refId,
  createdAt: wakeups.createdAt,
};

export function addWakeup(store: Store, wakeup: { reason: WakeupReason; runId: string; refId: string }) {
  store
    .insert(wakeups)
    .values({ id: randomUUID(), ...wakeup, createdAt: now() })
    .run();
}

export function wakeupRoutes(db: Db) {
  return new Hono()
    .get("/", (c) => {
      const rows = db
        .select(columns)
        .from(wakeups)
        .where(isNull(wakeups.ackedAt))
        .orderBy(asc(wakeups.createdAt), asc(sql`rowid`))
        .all();
      return c.json(rows satisfies Wakeup[]);
    })
    // An ack with no body delivered the wakeup. A chat message that the runner gives back waits for a
    // run again. A second ack changes nothing. The API reads the body as JSON for each content type: the
    // client sends no content type with no body.
    .post("/:id/ack", async (c) => {
      const id = c.req.param("id");
      const text = await c.req.text();
      let body: unknown = {};
      try {
        if (text.trim() !== "") body = JSON.parse(text);
      } catch {
        throw new HttpError(400, { error: "invalid JSON" });
      }
      const { delivered } = validate(AckWakeup, body);
      const row = db.transaction((tx) => {
        const acked = tx
          .update(wakeups)
          .set({ ackedAt: now(), delivered })
          .where(and(eq(wakeups.id, id), isNull(wakeups.ackedAt)))
          .returning()
          .get();
        if (acked && !delivered && acked.reason === "chat-reply") giveBackMessage(tx, acked, acked.refId);
        return tx.select(columns).from(wakeups).where(eq(wakeups.id, id)).get();
      });
      if (!row) throw notFound("wakeup");
      return c.json(row satisfies Wakeup);
    });
}
