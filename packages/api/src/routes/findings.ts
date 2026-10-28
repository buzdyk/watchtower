import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import { Hono } from "hono";
import { CreateFindingAnswer, type Finding, type FindingAnswer } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, findingAnswers, findings, reviews, type Row as StoredRow } from "../db/schema.ts";
import { notFound, now, readBody } from "../http.ts";
import { requireRun } from "./runs.ts";
import { addWakeup } from "./wakeups.ts";

type Row = StoredRow<typeof findings>;

export function toFinding(row: Row, answers: FindingAnswer[]): Finding {
  return { ...row, status: answers.length > 0 ? "answered" : "open", answers };
}

// Findings of the given reviews with their answers, oldest first.
export async function loadFindings(store: Reader, reviewIds: string[]): Promise<Finding[]> {
  if (reviewIds.length === 0) return [];
  const rows = await store
    .select(fields(findings))
    .from(findings)
    .where(inArray(findings.reviewId, reviewIds))
    .orderBy(asc(findings.createdAt), asc(findings.seq));
  const answers = await loadAnswers(store, rows.map((r) => r.id));
  return rows.map((r) => toFinding(r, answers.filter((a) => a.findingId === r.id)));
}

async function loadAnswers(store: Reader, findingIds: string[]): Promise<FindingAnswer[]> {
  if (findingIds.length === 0) return [];
  return store
    .select(fields(findingAnswers))
    .from(findingAnswers)
    .where(inArray(findingAnswers.findingId, findingIds))
    .orderBy(asc(findingAnswers.createdAt), asc(findingAnswers.seq));
}

async function requireFinding(store: Reader, id: string): Promise<Finding> {
  const row = await first(store.select(fields(findings)).from(findings).where(eq(findings.id, id)).limit(1));
  if (!row) throw notFound("finding");
  return toFinding(row, await loadAnswers(store, [id]));
}

export function findingRoutes(db: Api) {
  return new Hono()
    .get("/:id", async (c) => c.json(await requireFinding(db, c.req.param("id"))))
    .post("/:id/answers", async (c) => {
      const input = await readBody(c, CreateFindingAnswer);
      const finding = await db.write(async (tx) => {
        const before = await requireFinding(tx, c.req.param("id"));
        await requireRun(tx, input.authorRunId);
        await tx.insert(findingAnswers).values({ id: randomUUID(), findingId: before.id, ...input, createdAt: now() });
        if (before.status === "open") await wakeIfReviewAnswered(tx, before.reviewId);
        return requireFinding(tx, before.id);
      });
      return c.json(finding, 201);
    });
}

// Sends one wakeup to the reviewer when no finding of the review is left without an answer.
async function wakeIfReviewAnswered(store: Store, reviewId: string) {
  const open = await first(
    store
      .select({ id: findings.id })
      .from(findings)
      .where(
        and(
          eq(findings.reviewId, reviewId),
          notExists(store.select({ id: findingAnswers.id }).from(findingAnswers).where(eq(findingAnswers.findingId, findings.id))),
        ),
      )
      .limit(1),
  );
  if (open) return;
  const review = await first(store.select({ id: reviews.id, reviewerRunId: reviews.reviewerRunId }).from(reviews).where(eq(reviews.id, reviewId)).limit(1));
  if (!review) throw notFound("review");
  await addWakeup(store, { reason: "review-answered", runId: review.reviewerRunId, refId: review.id });
}
