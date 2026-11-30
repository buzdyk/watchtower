import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { AckWakeup, ClaimQuery, type FileThen, type Wakeup, type WakeupReason } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { chats, extractions, fields, runs, wakeups, watches } from "../db/schema.ts";
import { conflict, notFound, now, parseJson, teamQuery, validate } from "../http.ts";
import { dropGivenBackExchange } from "./exchanges.ts";
import { refuseMessage } from "../store/extractions.ts";
import { giveBackMessage } from "./messages.ts";
import { closeWatchAfterAck, ofClaimer } from "../store/runs.ts";

const columns = {
  id: wakeups.id,
  runId: wakeups.runId,
  reason: wakeups.reason,
  refId: wakeups.refId,
  then: wakeups.then,
  dueAt: wakeups.dueAt,
  createdAt: wakeups.createdAt,
};

// The wakeups that a stopped run still gets: they start no agent turn.
const toStoppedRun: ReadonlySet<WakeupReason> = new Set(["file-extraction", "send-replies", "run-stopped"]);

// then: only a file-extraction wakeup has it. dueAt: only a usage-limit wakeup has it. A stopped run gets no
// wakeup that starts a turn.
export async function addWakeup(
  store: Store,
  wakeup: { reason: WakeupReason; runId: string; refId: string; then?: FileThen | null; dueAt?: string | null; answerSeq?: number | null },
) {
  if (!toStoppedRun.has(wakeup.reason)) {
    const run = await first(store.select({ stoppedAt: runs.stoppedAt }).from(runs).where(eq(runs.id, wakeup.runId)).limit(1));
    if (run?.stoppedAt) return;
  }
  await store.insert(wakeups).values({ id: randomUUID(), then: null, dueAt: null, answerSeq: null, ...wakeup, createdAt: now() });
}

export function wakeupRoutes(db: Api) {
  return new Hono()
    // Each pending wakeup, also one that is not due yet: the runner reads its pause from them. kind=ops: only
    // the wakeups of ops runs, for the supervisor. Without kind: no wakeup of an ops run, for the runner
    // (ADR 0017). Only the wakeups of the runs of the watches and the chats of the team (ADR 0038). A file-extraction wakeup goes to the
    // runner of the team of its extraction, whatever the team of its watch (ADR 0033).
    .get("/", async (c) => {
      const { kind, team } = validate(ClaimQuery, teamQuery(c));
      const fileExtraction = eq(wakeups.reason, "file-extraction");
      const rows = await db
        .select(columns)
        .from(wakeups)
        .innerJoin(runs, eq(runs.id, wakeups.runId))
        .leftJoin(watches, eq(watches.id, runs.watchId))
        .leftJoin(chats, eq(chats.id, runs.chatId))
        .leftJoin(extractions, and(fileExtraction, eq(extractions.id, wakeups.refId)))
        .where(
          and(
            isNull(wakeups.ackedAt),
            ofClaimer(kind),
            or(and(fileExtraction, eq(sql`${extractions.team}`, team)), and(ne(wakeups.reason, "file-extraction"), or(eq(watches.team, team), eq(chats.team, team)))),
          ),
        )
        .orderBy(asc(wakeups.createdAt), asc(wakeups.seq));
      return c.json(rows satisfies Wakeup[]);
    })
    // An ack with no body delivered the wakeup. A chat message that the runner gives back waits for a
    // run again. A chat message that the runner refused because its issue is closed or unreadable goes back only to
    // a later run that can read it, else the api withdraws it (refuseMessage). A delivered ack can end the watch of an
    // ended ops run, check run or parent scoping run (closeWatchAfterAck). A chat message that the runner does not
    // deliver drops the exchange that its turn opened (dropGivenBackExchange). A second ack changes nothing. 409 for a
    // send-replies wakeup: the end of the send acks it (PATCH /reply-rounds/:id).
    // The API reads the body as JSON for each content type: the client sends no content type with no body.
    .post("/:id/ack", async (c) => {
      const id = c.req.param("id");
      const text = await c.req.text();
      const body: unknown = text.trim() === "" ? {} : parseJson(text);
      const { delivered, refused } = validate(AckWakeup, body);
      const row = await db.write(async (tx) => {
        const [acked] = await tx
          .update(wakeups)
          .set({ ackedAt: now(), delivered })
          .where(and(eq(wakeups.id, id), ne(wakeups.reason, "send-replies"), isNull(wakeups.ackedAt)))
          .returning(fields(wakeups));
        if (acked && !delivered && acked.reason === "chat-reply") {
          if (refused) await refuseMessage(tx, acked, acked.refId);
          else await giveBackMessage(tx, acked, acked.refId);
          await dropGivenBackExchange(tx, acked);
        }
        if (acked && delivered) await closeWatchAfterAck(tx, acked);
        return first(tx.select(columns).from(wakeups).where(eq(wakeups.id, id)).limit(1));
      });
      if (!row) throw notFound("wakeup");
      if (row.reason === "send-replies") throw conflict("the end of the send acks a send-replies wakeup");
      return c.json(row satisfies Wakeup);
    });
}
