import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { AckWakeup, type FileThen, type Wakeup, type WakeupReason } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, wakeups } from "../db/schema.ts";
import { notFound, now, parseJson, validate } from "../http.ts";
import { giveBackMessage } from "./messages.ts";

const columns = {
  id: wakeups.id,
  runId: wakeups.runId,
  reason: wakeups.reason,
  refId: wakeups.refId,
  then: wakeups.then,
  dueAt: wakeups.dueAt,
  failed: wakeups.failed,
  createdAt: wakeups.createdAt,
};

// then: only a file-extraction wakeup has it. dueAt: only a usage-limit wakeup has it. failed: only a
// runner-restarted or usage-limit wakeup has it.
export async function addWakeup(
  store: Store,
  wakeup: {
    reason: WakeupReason;
    runId: string;
    refId: string;
    then?: FileThen | null;
    dueAt?: string | null;
    failed?: { error: string | null } | null;
  },
) {
  await store
    .insert(wakeups)
    .values({ id: randomUUID(), then: null, dueAt: null, failed: null, ...wakeup, createdAt: now() });
}

export function wakeupRoutes(db: Api) {
  return new Hono()
    // Each pending wakeup, also one that is not due yet: the runner reads its pause from them.
    .get("/", async (c) => {
      const rows = await db
        .select(columns)
        .from(wakeups)
        .where(isNull(wakeups.ackedAt))
        .orderBy(asc(wakeups.createdAt), asc(wakeups.seq));
      return c.json(rows satisfies Wakeup[]);
    })
    // An ack with no body delivered the wakeup. A chat message that the runner gives back waits for a
    // run again. A second ack changes nothing. The API reads the body as JSON for each content type: the
    // client sends no content type with no body.
    .post("/:id/ack", async (c) => {
      const id = c.req.param("id");
      const text = await c.req.text();
      const body: unknown = text.trim() === "" ? {} : parseJson(text);
      const { delivered } = validate(AckWakeup, body);
      const row = await db.write(async (tx) => {
        const [acked] = await tx
          .update(wakeups)
          .set({ ackedAt: now(), delivered })
          .where(and(eq(wakeups.id, id), isNull(wakeups.ackedAt)))
          .returning(fields(wakeups));
        if (acked && !delivered && acked.reason === "chat-reply") await giveBackMessage(tx, acked, acked.refId);
        return first(tx.select(columns).from(wakeups).where(eq(wakeups.id, id)).limit(1));
      });
      if (!row) throw notFound("wakeup");
      return c.json(row satisfies Wakeup);
    });
}
