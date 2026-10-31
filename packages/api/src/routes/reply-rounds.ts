import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateReplyRound,
  FinishReplyRound,
  PostedReply,
  type Reply,
  type ReplyRound,
  type ReplyRoundStatus,
  UpdateReply,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, replies, replyRounds, type Row, runs, wakeups } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody } from "../http.ts";
import { addWakeup } from "./wakeups.ts";

type RoundRow = Row<typeof replyRounds>;

// The statuses of a round that the user can edit and send. A new round of the watch supersedes them.
const OPEN: ReplyRoundStatus[] = ["draft", "failed"];

async function withReplies(store: Reader, rows: RoundRow[]): Promise<ReplyRound[]> {
  if (rows.length === 0) return [];
  const all = await store
    .select(fields(replies))
    .from(replies)
    .where(
      inArray(
        replies.roundId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(replies.seq));
  return rows.map((r) => ({ ...r, replies: all.filter((reply) => reply.roundId === r.id) }));
}

async function requireRound(store: Reader, id: string): Promise<RoundRow> {
  const row = await first(store.select(fields(replyRounds)).from(replyRounds).where(eq(replyRounds.id, id)).limit(1));
  if (!row) throw notFound("reply round");
  return row;
}

async function getRound(store: Reader, id: string): Promise<ReplyRound> {
  return (await withReplies(store, [await requireRound(store, id)]))[0]!;
}

// Newest first.
export async function listReplyRounds(store: Reader, watchId: string): Promise<ReplyRound[]> {
  const rows = await store
    .select(fields(replyRounds))
    .from(replyRounds)
    .where(eq(replyRounds.watchId, watchId))
    .orderBy(desc(replyRounds.createdAt), desc(replyRounds.seq));
  return withReplies(store, rows);
}

// The ID of the newest of the run and the runs with a round of the watch of the run.
async function newestRoundRun(store: Reader, run: { id: string; watchId: string }): Promise<string | undefined> {
  const withRound = store.select({ runId: replyRounds.runId }).from(replyRounds).where(eq(replyRounds.watchId, run.watchId));
  const row = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .where(or(eq(runs.id, run.id), inArray(runs.id, withRound)))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
  return row?.id;
}

// A draft round of the watch of the run. The round of the watch in draft or failed becomes superseded.
// 409 for an ops run, and for a run that is older than the run of a round of the watch: an old run does not
// supersede the replies of a newer run.
export async function addReplyRound(
  tx: Store,
  run: { id: string; watchId: string; kind: string | null },
  { replies: input, ...round }: ReturnType<typeof CreateReplyRound.parse>,
): Promise<ReplyRound> {
  if (run.kind === "ops") throw conflict("an ops run has no reply rounds");
  if ((await newestRoundRun(tx, run)) !== run.id) throw conflict("a newer run of the watch has a reply round");
  await tx
    .update(replyRounds)
    .set({ status: "superseded" })
    .where(and(eq(replyRounds.watchId, run.watchId), inArray(replyRounds.status, OPEN)));
  const id = randomUUID();
  await tx
    .insert(replyRounds)
    .values({ id, watchId: run.watchId, runId: run.id, ...round, status: "draft", error: null, createdAt: now() });
  await tx
    .insert(replies)
    .values(input.map((reply) => ({ id: randomUUID(), roundId: id, ...reply, dropped: false, postedAt: null })));
  return getRound(tx, id);
}

export function replyRoutes(db: Api) {
  // The user edits a reply of a round in draft or failed that is not posted.
  return new Hono().patch("/:id", async (c) => {
    const input = await readBody(c, UpdateReply);
    const row = await db.write(async (tx) => {
      const reply = await first(
        tx
          .select({ ...fields(replies), roundStatus: replyRounds.status })
          .from(replies)
          .innerJoin(replyRounds, eq(replyRounds.id, replies.roundId))
          .where(eq(replies.id, c.req.param("id")))
          .limit(1),
      );
      if (!reply) throw notFound("reply");
      if (!OPEN.includes(reply.roundStatus)) throw conflict(`the round of the reply is ${reply.roundStatus}`);
      if (reply.postedAt !== null) throw conflict("the reply is posted");
      if (input.body === "" && !reply.resolve) {
        throw new HttpError(400, { error: "a reply needs a body, or resolve" });
      }
      const [row] = await tx.update(replies).set(input).where(eq(replies.id, reply.id)).returning(fields(replies));
      return row!;
    });
    return c.json(row satisfies Reply);
  });
}

export function replyRoundRoutes(db: Api) {
  return new Hono()
    // The user sends the round: a send-replies wakeup for the runner.
    .post("/:id/send", async (c) => {
      const round = await db.write(async (tx) => {
        const round = await requireRound(tx, c.req.param("id"));
        if (!OPEN.includes(round.status)) throw conflict(`the reply round is ${round.status}`);
        // The work left: a reply that is not posted, or a resolve. A send resolves the thread of a posted reply
        // again, so a failed round whose resolve failed after the last post can go again. Only a failed round has
        // posted replies.
        const left = await first(
          tx
            .select({ id: replies.id })
            .from(replies)
            .where(
              and(
                eq(replies.roundId, round.id),
                eq(replies.dropped, false),
                or(isNull(replies.postedAt), eq(replies.resolve, true)),
              ),
            )
            .limit(1),
        );
        if (!left) throw new HttpError(400, { error: "No reply to send." });
        await tx.update(replyRounds).set({ status: "sending", error: null }).where(eq(replyRounds.id, round.id));
        await addWakeup(tx, { reason: "send-replies", runId: round.runId, refId: round.id });
        return getRound(tx, round.id);
      });
      return c.json(round satisfies ReplyRound);
    })
    // The runner tells that it posted a reply of the round, before the next post. The API sets the postedAt of the
    // reply, so a runner that stops before the end of the send does not post the reply again. A posted reply keeps
    // its postedAt.
    .post("/:id/posted", async (c) => {
      const input = await readBody(c, PostedReply);
      const row = await db.write(async (tx) => {
        const round = await requireRound(tx, c.req.param("id"));
        if (round.status !== "sending") throw conflict(`the reply round is ${round.status}`);
        const reply = await first(
          tx
            .select({ id: replies.id, dropped: replies.dropped })
            .from(replies)
            .where(and(eq(replies.id, input.replyId), eq(replies.roundId, round.id)))
            .limit(1),
        );
        if (!reply) throw new HttpError(400, { error: "the reply is not in the round" });
        if (reply.dropped) throw new HttpError(400, { error: "the reply is dropped" });
        const wakeup = await first(
          tx
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(
              and(
                eq(wakeups.id, input.wakeupId),
                eq(wakeups.reason, "send-replies"),
                eq(wakeups.refId, round.id),
                isNull(wakeups.ackedAt),
              ),
            )
            .limit(1),
        );
        if (!wakeup) throw conflict("the send of the wakeup already ended");
        await tx
          .update(replies)
          .set({ postedAt: now() })
          .where(and(eq(replies.id, reply.id), isNull(replies.postedAt)));
        return first(tx.select(fields(replies)).from(replies).where(eq(replies.id, reply.id)).limit(1));
      });
      return c.json(row! satisfies Reply);
    })
    // The runner ends the send of the round, and acks its send-replies wakeup. A failed round keeps its
    // replies. A failed round behind a newer round of the watch is superseded: the user sends the newer round.
    .patch("/:id", async (c) => {
      const input = await readBody(c, FinishReplyRound);
      const round = await db.write(async (tx) => {
        const round = await requireRound(tx, c.req.param("id"));
        if (round.status !== "sending") throw conflict(`the reply round is ${round.status}`);
        const own = await tx
          .select({ id: replies.id, dropped: replies.dropped, postedAt: replies.postedAt })
          .from(replies)
          .where(eq(replies.roundId, round.id));
        const posted = new Set(input.posted);
        const named = own.filter((r) => posted.has(r.id));
        if (named.length !== posted.size) throw new HttpError(400, { error: "posted names a reply that is not in the round" });
        if (named.some((r) => r.dropped)) throw new HttpError(400, { error: "posted names a dropped reply" });
        if (input.status === "sent" && own.some((r) => !r.dropped && r.postedAt === null && !posted.has(r.id))) {
          throw new HttpError(400, { error: "a sent round needs each reply that is not dropped posted" });
        }
        const [acked] = await tx
          .update(wakeups)
          .set({ ackedAt: now() })
          .where(
            and(
              eq(wakeups.id, input.wakeupId),
              eq(wakeups.reason, "send-replies"),
              eq(wakeups.refId, round.id),
              isNull(wakeups.ackedAt),
            ),
          )
          .returning({ id: wakeups.id });
        if (!acked) throw conflict("the send of the wakeup already ended");
        if (posted.size > 0) {
          await tx
            .update(replies)
            .set({ postedAt: now() })
            .where(and(eq(replies.roundId, round.id), inArray(replies.id, [...posted]), isNull(replies.postedAt)));
        }
        const newest = await first(
          tx
            .select({ id: replyRounds.id })
            .from(replyRounds)
            .where(eq(replyRounds.watchId, round.watchId))
            .orderBy(desc(replyRounds.createdAt), desc(replyRounds.seq))
            .limit(1),
        );
        const failed = newest?.id === round.id ? "failed" : "superseded";
        await tx
          .update(replyRounds)
          .set(input.status === "sent" ? { status: "sent", error: null } : { status: failed, error: input.error! })
          .where(eq(replyRounds.id, round.id));
        return getRound(tx, round.id);
      });
      return c.json(round satisfies ReplyRound);
    });
}
