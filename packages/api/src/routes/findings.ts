import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, notExists, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateFindingAnswer, type Finding, type FindingAnswer } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { findingAnswers, findings, reviews } from "../db/schema.ts";
import { notFound, now, readBody } from "../http.ts";
import { requireSession } from "./sessions.ts";
import { addWakeup } from "./wakeups.ts";

type Row = typeof findings.$inferSelect;

export function toFinding(row: Row, answers: FindingAnswer[]): Finding {
  return { ...row, status: answers.length > 0 ? "answered" : "open", answers };
}

// Findings of the given reviews with their answers, oldest first.
export function loadFindings(store: Store, reviewIds: string[]): Finding[] {
  if (reviewIds.length === 0) return [];
  const rows = store
    .select()
    .from(findings)
    .where(inArray(findings.reviewId, reviewIds))
    .orderBy(asc(findings.createdAt), asc(sql`rowid`))
    .all();
  const answers = loadAnswers(store, rows.map((r) => r.id));
  return rows.map((r) => toFinding(r, answers.filter((a) => a.findingId === r.id)));
}

function loadAnswers(store: Store, findingIds: string[]): FindingAnswer[] {
  if (findingIds.length === 0) return [];
  return store
    .select()
    .from(findingAnswers)
    .where(inArray(findingAnswers.findingId, findingIds))
    .orderBy(asc(findingAnswers.createdAt), asc(sql`rowid`))
    .all();
}

function requireFinding(store: Store, id: string): Finding {
  const row = store.select().from(findings).where(eq(findings.id, id)).get();
  if (!row) throw notFound("finding");
  return toFinding(row, loadAnswers(store, [id]));
}

export function findingRoutes(db: Db) {
  return new Hono()
    .get("/:id", (c) => c.json(requireFinding(db, c.req.param("id"))))
    .post("/:id/answers", async (c) => {
      const input = await readBody(c, CreateFindingAnswer);
      const finding = db.transaction((tx) => {
        const before = requireFinding(tx, c.req.param("id"));
        requireSession(tx, input.authorSessionId);
        tx.insert(findingAnswers)
          .values({ id: randomUUID(), findingId: before.id, ...input, createdAt: now() })
          .run();
        if (before.status === "open") wakeIfReviewAnswered(tx, before.reviewId);
        return requireFinding(tx, before.id);
      });
      return c.json(finding, 201);
    });
}

// Sends one wakeup to the reviewer when no finding of the review is left without an answer.
function wakeIfReviewAnswered(store: Store, reviewId: string) {
  const open = store
    .select({ id: findings.id })
    .from(findings)
    .where(
      and(
        eq(findings.reviewId, reviewId),
        notExists(
          store.select().from(findingAnswers).where(eq(findingAnswers.findingId, findings.id)),
        ),
      ),
    )
    .get();
  if (open) return;
  const review = store.select().from(reviews).where(eq(reviews.id, reviewId)).get();
  if (!review) throw notFound("review");
  addWakeup(store, { reason: "review-answered", sessionId: review.reviewerSessionId, refId: review.id });
}
