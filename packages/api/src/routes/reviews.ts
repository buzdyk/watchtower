import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { CreateFinding, CreateReview, Review } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, findings, reviews, type Row as StoredRow } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { loadFindings, toFinding } from "./findings.ts";
import { requireRun } from "./runs.ts";

const ListQuery = Review.pick({ repo: true, pr: true }).partial();

type Row = StoredRow<typeof reviews>;

async function withFindings(store: Reader, rows: Row[]): Promise<Review[]> {
  const all = await loadFindings(store, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, findings: all.filter((f) => f.reviewId === r.id) }));
}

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
        await requireRun(tx, input.reviewerRunId);
        const [row] = await tx
          .insert(reviews)
          .values({ id: randomUUID(), ...input, createdAt: now() })
          .returning(fields(reviews));
        return row!;
      });
      return c.json({ ...row, findings: [] } satisfies Review, 201);
    })
    .get("/", async (c) => {
      const { pr, ...query } = c.req.query();
      const { repo, pr: prNumber } = validate(ListQuery, {
        ...query,
        pr: pr === undefined ? undefined : Number(pr),
      });
      const rows = await db
        .select(fields(reviews))
        .from(reviews)
        .where(
          and(
            repo ? eq(reviews.repo, repo) : undefined,
            prNumber !== undefined ? eq(reviews.pr, prNumber) : undefined,
          ),
        )
        .orderBy(desc(reviews.createdAt), desc(reviews.seq));
      return c.json(await withFindings(db, rows));
    })
    .get("/:id", async (c) => {
      const row = await requireReview(db, c.req.param("id"));
      return c.json({ ...row, findings: await loadFindings(db, [row.id]) } satisfies Review);
    })
    .post("/:id/findings", async (c) => {
      const input = await readBody(c, CreateFinding);
      const finding = await db.write(async (tx) => {
        const review = await requireReview(tx, c.req.param("id"));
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
        return row!;
      });
      return c.json(toFinding(finding, []), 201);
    });
}
