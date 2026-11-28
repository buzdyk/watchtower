import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, max, ne, notExists } from "drizzle-orm";
import { Hono } from "hono";
import { CreateFindingAnswer, CreateFindingVerdict, type Finding, type FindingAnswer, type FindingVerdict } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { extractions, fields, findingAnswers, findings, findingVerdicts, reviews, type Row as StoredRow, wakeups } from "../db/schema.ts";
import { conflict, forbidden, HttpError, notFound, now, readBody } from "../http.ts";
import { requireRunTeam } from "../row-team.ts";
import { addFindingLabel } from "./labels.ts";
import { requireWatchRun } from "./owner.ts";
import { requireRun } from "./runs.ts";
import { addWakeup } from "./wakeups.ts";

type Row = StoredRow<typeof findings>;

export function toFinding(row: Row, answers: FindingAnswer[], verdicts: FindingVerdict[]): Finding {
  return { ...row, answers, verdicts };
}

// Findings of the given reviews with their answers and verdicts, oldest first.
export async function loadFindings(store: Reader, reviewIds: string[]): Promise<Finding[]> {
  if (reviewIds.length === 0) return [];
  const rows = await store
    .select(fields(findings))
    .from(findings)
    .where(inArray(findings.reviewId, reviewIds))
    .orderBy(asc(findings.createdAt), asc(findings.seq));
  const ids = rows.map((r) => r.id);
  const [answers, verdicts] = [await loadAnswers(store, ids), await loadVerdicts(store, ids)];
  return rows.map((r) =>
    toFinding(
      r,
      answers.filter((a) => a.findingId === r.id),
      verdicts.filter((v) => v.findingId === r.id),
    ),
  );
}

// An answer that filed the finding as an extraction gets the Linear issue of the extraction once the user files it,
// and the status of the extraction.
async function loadAnswers(store: Reader, findingIds: string[]): Promise<FindingAnswer[]> {
  if (findingIds.length === 0) return [];
  const rows = await store
    .select({ ...fields(findingAnswers), extractionIssue: extractions.issue, extractionStatus: extractions.status })
    .from(findingAnswers)
    .leftJoin(extractions, eq(extractions.id, findingAnswers.extractionId))
    .where(inArray(findingAnswers.findingId, findingIds))
    .orderBy(asc(findingAnswers.createdAt), asc(findingAnswers.seq));
  return rows.map(({ extractionIssue, ...a }) => ({ ...a, linkedIssue: a.linkedIssue ?? extractionIssue }));
}

async function loadVerdicts(store: Reader, findingIds: string[]): Promise<FindingVerdict[]> {
  if (findingIds.length === 0) return [];
  return store
    .select(fields(findingVerdicts))
    .from(findingVerdicts)
    .where(inArray(findingVerdicts.findingId, findingIds))
    .orderBy(asc(findingVerdicts.createdAt), asc(findingVerdicts.seq));
}

async function requireFinding(store: Reader, id: string): Promise<Finding> {
  const row = await first(store.select(fields(findings)).from(findings).where(eq(findings.id, id)).limit(1));
  if (!row) throw notFound("finding");
  return toFinding(row, await loadAnswers(store, [id]), await loadVerdicts(store, [id]));
}

// A new finding, a new answer or a verdict changes what the round covers: the reviewer closes it again.
export async function reopenReview(store: Store, reviewId: string) {
  await store.update(reviews).set({ coversSha: null }).where(eq(reviews.id, reviewId));
}

export function findingRoutes(db: Api) {
  return new Hono()
    .get("/:id", async (c) => c.json(await requireFinding(db, c.req.param("id"))))
    .post("/:id/answers", async (c) => {
      const input = await readBody(c, CreateFindingAnswer);
      const finding = await db.write(async (tx) => {
        // A team token answers only with a run of its team: a disputed verdict wakes the author run.
        await requireRunTeam(c, tx, input.authorRunId);
        const before = await requireFinding(tx, c.req.param("id"));
        const author = requireWatchRun(await requireRun(tx, input.authorRunId), "review");
        // The read gives the Linear issue of the extraction as the issue of the answer: only an extraction of the
        // watch of the author run can hold the finding.
        if (input.extractionId !== null) {
          const extraction = await first(
            tx.select({ watchId: extractions.watchId }).from(extractions).where(eq(extractions.id, input.extractionId)).limit(1),
          );
          if (!extraction) throw notFound("extraction");
          if (extraction.watchId !== author.watchId) {
            const error = "the extraction is not on the watch of the author run";
            throw new HttpError(400, { error, issues: [{ path: "extractionId", message: error }] });
          }
        }
        await tx.insert(findingAnswers).values({ id: randomUUID(), findingId: before.id, ...input, createdAt: now() });
        // A fix answer labels the exchange that changed the file of the finding (WT-401).
        if (input.triage === "fix") await addFindingLabel(tx, before, author.watchId);
        await tx.update(findings).set({ status: "answered" }).where(eq(findings.id, before.id));
        await reopenReview(tx, before.reviewId);
        // Only the first answer of the finding wakes the reviewer: a disputed finding is open, but has an answer.
        if (before.answers.length === 0) await wakeIfReviewAnswered(tx, before.reviewId);
        return requireFinding(tx, before.id);
      });
      return c.json(finding, 201);
    })
    // Only the reviewer run of the round gives a verdict, and only on an answer that waits for one. A disputed
    // finding is open again.
    .post("/:id/verdicts", async (c) => {
      const input = await readBody(c, CreateFindingVerdict);
      const finding = await db.write(async (tx) => {
        const before = await requireFinding(tx, c.req.param("id"));
        requireWatchRun(await requireRun(tx, input.authorRunId), "review");
        const review = await first(
          tx.select({ reviewerRunId: reviews.reviewerRunId }).from(reviews).where(eq(reviews.id, before.reviewId)).limit(1),
        );
        if (!review) throw notFound("review");
        if (review.reviewerRunId !== input.authorRunId) throw forbidden("only the reviewer run of the round gives a verdict");
        if (before.status !== "answered") throw conflict(`finding ${before.label} is ${before.status}: a verdict needs an answered finding`);
        await tx.insert(findingVerdicts).values({ id: randomUUID(), findingId: before.id, ...input, createdAt: now() });
        await tx
          .update(findings)
          .set({ status: input.verdict === "accepted" ? "accepted" : "open" })
          .where(eq(findings.id, before.id));
        await reopenReview(tx, before.reviewId);
        if (input.verdict === "disputed") await wakeIfDisputed(tx, before, input.authorRunId);
        return requireFinding(tx, before.id);
      });
      return c.json(finding, 201);
    });
}

// Sends one wakeup to the reviewer when each finding of the review has an answer, and another run wrote an answer
// with a seq higher than answer_seq of the last review-answered wakeup (with no earlier wakeup, each answer counts).
// No wakeup goes when the reviewer run wrote each of these answers, as in a handoff run: it has them already. The
// write lock runs the writes one at a time, so a later answer has a higher seq, also in the same millisecond.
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
  const last = await first(
    store
      .select({ answerSeq: wakeups.answerSeq })
      .from(wakeups)
      .where(and(eq(wakeups.refId, review.id), eq(wakeups.reason, "review-answered")))
      .orderBy(desc(wakeups.seq))
      .limit(1),
  );
  const other = await first(
    store
      .select({ id: findingAnswers.id })
      .from(findingAnswers)
      .innerJoin(findings, eq(findings.id, findingAnswers.findingId))
      .where(
        and(
          eq(findings.reviewId, reviewId),
          ne(findingAnswers.authorRunId, review.reviewerRunId),
          last ? gt(findingAnswers.seq, last.answerSeq ?? 0) : undefined,
        ),
      )
      .limit(1),
  );
  if (!other) return;
  const highest = await first(
    store
      .select({ seq: max(findingAnswers.seq) })
      .from(findingAnswers)
      .innerJoin(findings, eq(findings.id, findingAnswers.findingId))
      .where(eq(findings.reviewId, reviewId)),
  );
  await addWakeup(store, { reason: "review-answered", runId: review.reviewerRunId, refId: review.id, answerSeq: highest?.seq ?? null });
}

// Sends one wakeup to the author run on a disputed answer: the finding is open again and needs a new answer. The
// verdict is on the answer that waits for a verdict, and that is the last answer: an earlier answer has a verdict
// after it. So the author run of the last answer gets the wakeup. When the reviewer run is also the author run, no
// wakeup goes: that run gives the verdict in its turn, so it has the verdict already.
async function wakeIfDisputed(store: Store, finding: Finding, reviewerRunId: string) {
  const author = finding.answers.at(-1)?.authorRunId;
  if (!author || author === reviewerRunId) return;
  await addWakeup(store, { reason: "review-disputed", runId: author, refId: finding.id });
}
