import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Wakeup, WakeupReason } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { wakeups } from "../db/schema.ts";
import { notFound, now } from "../http.ts";

const columns = {
  id: wakeups.id,
  sessionId: wakeups.sessionId,
  reason: wakeups.reason,
  refId: wakeups.refId,
  createdAt: wakeups.createdAt,
};

export function addWakeup(store: Store, wakeup: { reason: WakeupReason; sessionId: string; refId: string }) {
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
    .post("/:id/ack", (c) => {
      const id = c.req.param("id");
      const row = db.transaction((tx) => {
        tx.update(wakeups)
          .set({ ackedAt: now() })
          .where(and(eq(wakeups.id, id), isNull(wakeups.ackedAt)))
          .run();
        return tx.select(columns).from(wakeups).where(eq(wakeups.id, id)).get();
      });
      if (!row) throw notFound("wakeup");
      return c.json(row satisfies Wakeup);
    });
}
