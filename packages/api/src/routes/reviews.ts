import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateFinding, CreateReview, Review } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { findings, reviews } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { loadFindings, toFinding } from "./findings.ts";
import { requireSession } from "./sessions.ts";

const ListQuery = Review.pick({ repo: true, pr: true }).partial();

type Row = typeof reviews.$inferSelect;

function withFindings(store: Store, rows: Row[]): Review[] {
  const all = loadFindings(store, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, findings: all.filter((f) => f.reviewId === r.id) }));
}

function requireReview(store: Store, id: string): Row {
  const row = store.select().from(reviews).where(eq(reviews.id, id)).get();
  if (!row) throw notFound("review");
  return row;
}

export function reviewRoutes(db: Db) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateReview);
      const row = db.transaction((tx) => {
        requireSession(tx, input.reviewerSessionId);
        return tx
          .insert(reviews)
          .values({ id: randomUUID(), ...input, createdAt: now() })
          .returning()
          .get();
      });
      return c.json({ ...row, findings: [] } satisfies Review, 201);
    })
    .get("/", (c) => {
      const { pr, ...query } = c.req.query();
      const { repo, pr: prNumber } = validate(ListQuery, {
        ...query,
        pr: pr === undefined ? undefined : Number(pr),
      });
      const rows = db
        .select()
        .from(reviews)
        .where(
          and(
            repo ? eq(reviews.repo, repo) : undefined,
            prNumber !== undefined ? eq(reviews.pr, prNumber) : undefined,
          ),
        )
        .orderBy(desc(reviews.createdAt), desc(sql`rowid`))
        .all();
      return c.json(withFindings(db, rows));
    })
    .get("/:id", (c) => {
      const row = requireReview(db, c.req.param("id"));
      return c.json({ ...row, findings: loadFindings(db, [row.id]) } satisfies Review);
    })
    .post("/:id/findings", async (c) => {
      const input = await readBody(c, CreateFinding);
      const finding = db.transaction((tx) => {
        const review = requireReview(tx, c.req.param("id"));
        const taken = tx
          .select({ id: findings.id })
          .from(findings)
          .where(and(eq(findings.reviewId, review.id), eq(findings.label, input.label)))
          .get();
        if (taken) throw conflict(`label ${input.label} is already used in this review`);
        return tx
          .insert(findings)
          .values({ id: randomUUID(), reviewId: review.id, ...input, createdAt: now() })
          .returning()
          .get();
      });
      return c.json(toFinding(finding, []), 201);
    });
}
