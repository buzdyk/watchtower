import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateReplyRound,
  FinishReplyRound,
  type Reply,
  type ReplyRound,
  type ReplyRoundStatus,
  UpdateReply,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, replies, replyRounds, type Row } from "../db/schema.ts";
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

// A draft round of the watch of the run. The round of the watch in draft or failed becomes superseded.
export async function addReplyRound(
  tx: Store,
  run: { id: string; watchId: string },
  { replies: input, ...round }: ReturnType<typeof CreateReplyRound.parse>,
): Promise<ReplyRound> {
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
      if (input.body !== undefined && input.body.trim() === "" && !reply.resolve) {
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
        const unsent = await first(
          tx
            .select({ id: replies.id })
            .from(replies)
            .where(and(eq(replies.roundId, round.id), eq(replies.dropped, false), isNull(replies.postedAt)))
            .limit(1),
        );
        if (!unsent) throw new HttpError(400, { error: "No reply to send." });
        await tx.update(replyRounds).set({ status: "sending", error: null }).where(eq(replyRounds.id, round.id));
        await addWakeup(tx, { reason: "send-replies", runId: round.runId, refId: round.id });
        return getRound(tx, round.id);
      });
      return c.json(round satisfies ReplyRound);
    })
    // The runner ends the send of the round. A failed round keeps its replies.
    .patch("/:id", async (c) => {
      const input = await readBody(c, FinishReplyRound);
      const round = await db.write(async (tx) => {
        const round = await requireRound(tx, c.req.param("id"));
        if (round.status !== "sending") throw conflict(`the reply round is ${round.status}`);
        if (input.posted.length > 0) {
          const own = await tx
            .select({ id: replies.id })
            .from(replies)
            .where(and(eq(replies.roundId, round.id), inArray(replies.id, input.posted)));
          if (own.length !== new Set(input.posted).size) {
            throw new HttpError(400, { error: "posted names a reply that is not in the round" });
          }
          await tx
            .update(replies)
            .set({ postedAt: now() })
            .where(and(eq(replies.roundId, round.id), inArray(replies.id, input.posted), isNull(replies.postedAt)));
        }
        await tx
          .update(replyRounds)
          .set({ status: input.status, error: input.status === "failed" ? (input.error ?? null) : null })
          .where(eq(replyRounds.id, round.id));
        return getRound(tx, round.id);
      });
      return c.json(round satisfies ReplyRound);
    });
}
