import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CloseReview, CreateFinding, CreateReview, type Finding, ListReviews, Review, type Team, TeamFilter } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, findings, reviews, runs, type Row as StoredRow, watches } from "../db/schema.ts";
import { conflict, forbidden, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { requireRunTeam } from "../row-team.ts";
import { loadFindings, reopenReview, toFinding } from "./findings.ts";
import { ownedByTeam, requireWatchRun } from "./owner.ts";
import { requireNotStopped, requireRun } from "../store/runs.ts";

// team: only the rounds whose reviewer run is of a watch or a chat of the team, and the rounds on the PR of a watch of
// the team. A round that a run of another team opened on that PR stays in the list: the merge check (newestRound) and
// afterRound of the runner of the team read the newest round of the PR. path: a repeated query (ListReviews).
const ListQuery = ListReviews.extend(TeamFilter.shape);

type Row = StoredRow<typeof reviews>;

// The round is on the PR of a watch of the team. The watch has the URL of the PR, and the round its repo as owner/name
// and its number: the runner reads the rounds of the URL of a watch so (merge-check.ts, review-range.ts). The repo
// matches with no regard to letter case, as in the repo query.
const onPrOfTeam = (team: Team): SQL =>
  sql`exists (select 1 from ${watches} where ${watches.team} = ${team}
    and lower(${watches.prUrl}) = lower('https://github.com/' || ${reviews.repo} || '/pull/' || ${reviews.pr}))`;

async function withFindings(store: Reader, rows: Row[]): Promise<Review[]> {
  const all = await loadFindings(store, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, findings: all.filter((f) => f.reviewId === r.id) }));
}

// A blocking finding needs a verdict that accepts its answer. A non-blocking finding needs an answer.
const closes = (f: Finding) => f.status === "accepted" || (f.severity === "non-blocking" && f.status === "answered");

async function requireReview(store: Reader, id: string): Promise<Row> {
  const row = await first(store.select(fields(reviews)).from(reviews).where(eq(reviews.id, id)).limit(1));
  if (!row) throw notFound("review");
  return row;
}

export function reviewRoutes(db: Api) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateReview);
      const row = await db.write(async (tx) => {
        await requireRunTeam(c, tx, input.reviewerRunId);
        // A chat run has no review tools (ADR 0038).
        const reviewer = requireWatchRun(await requireRun(tx, input.reviewerRunId), "review");
        // Only a handoff run reviews: the merge check reads the status and the watch of the reviewer run, not its kind.
        if (reviewer.kind !== "handoff") throw forbidden("only a handoff run opens a review round");
        const [row] = await tx
          .insert(reviews)
          .values({ id: randomUUID(), ...input, createdAt: now() })
          .returning(fields(reviews));
        return row!;
      });
      return c.json({ ...row, findings: [] } satisfies Review, 201);
    })
    .get("/", async (c) => {
      const { pr, limit: limitQuery, ...query } = teamQuery(c);
      const { repo, pr: prNumber, path, limit, team } = validate(ListQuery, {
        ...query,
        pr: pr === undefined ? undefined : Number(pr),
        limit: limitQuery === undefined ? undefined : Number(limitQuery),
        path: c.req.queries("path"),
      });
      const list = db
        .select(fields(reviews))
        .from(reviews)
        .where(
          and(
            // GitHub names a repo with no regard to letter case.
            repo ? sql`lower(${reviews.repo}) = lower(${repo})` : undefined,
            prNumber !== undefined ? eq(reviews.pr, prNumber) : undefined,
            // At least one finding on one of the paths. The round keeps all its findings.
            path?.length
              ? sql`exists (select 1 from ${findings} where ${findings.reviewId} = ${reviews.id} and ${inArray(findings.path, path)})`
              : undefined,
            team ? sql`(exists (select 1 from ${runs} where ${runs.id} = ${reviews.reviewerRunId} and ${ownedByTeam(runs, team)}) or ${onPrOfTeam(team)})` : undefined,
          ),
        )
        .orderBy(desc(reviews.createdAt), desc(reviews.seq))
        .$dynamic();
      const rows = await (limit === undefined ? list : list.limit(limit));
      return c.json(await withFindings(db, rows));
    })
    .get("/:id", async (c) => {
      const row = await requireReview(db, c.req.param("id"));
      return c.json({ ...row, findings: await loadFindings(db, [row.id]) } satisfies Review);
    })
    // The reviewer run closes the round at the PR head that it covers. A second close replaces the head.
    .post("/:id/close", async (c) => {
      const input = await readBody(c, CloseReview);
      const review = await db.write(async (tx) => {
        const before = await requireReview(tx, c.req.param("id"));
        const author = await requireRun(tx, input.authorRunId);
        if (before.reviewerRunId !== input.authorRunId) throw forbidden("only the reviewer run of the round closes it");
        // A round from before the check of the open can have a reviewer run of another kind.
        if (author.kind !== "handoff") throw forbidden("only a handoff run closes a review round");
        const all = await loadFindings(tx, [before.id]);
        const left = all.filter((f) => !closes(f)).map((f) => f.label);
        if (left.length > 0) {
          throw conflict(
            `the round does not close: ${left.join(", ")}. Each blocking finding must be accepted, and each non-blocking finding answered or accepted`,
          );
        }
        const [row] = await tx
          .update(reviews)
          .set({ coversSha: input.coversSha })
          .where(eq(reviews.id, before.id))
          .returning(fields(reviews));
        return { ...row!, findings: all } satisfies Review;
      });
      return c.json(review);
    })
    .post("/:id/findings", async (c) => {
      const input = await readBody(c, CreateFinding);
      const finding = await db.write(async (tx) => {
        const review = await requireReview(tx, c.req.param("id"));
        // A stopped reviewer run gives no verdict on the answer: its finding would stay open with no verdict.
        requireNotStopped(await requireRun(tx, review.reviewerRunId));
        const taken = await first(
          tx
            .select({ id: findings.id })
            .from(findings)
            .where(and(eq(findings.reviewId, review.id), eq(findings.label, input.label)))
            .limit(1),
        );
        if (taken) throw conflict(`label ${input.label} is already used in this review`);
        const [row] = await tx
          .insert(findings)
          .values({ id: randomUUID(), reviewId: review.id, ...input, createdAt: now() })
          .returning(fields(findings));
        await reopenReview(tx, review.id);
        return row!;
      });
      return c.json(toFinding(finding, [], []), 201);
    });
}
