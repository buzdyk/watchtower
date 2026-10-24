import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateRun, Run, UpdateRun, type RunStatus } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { runs } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { requireSession } from "./sessions.ts";

const active: RunStatus[] = ["queued", "running"];

const ListQuery = Run.pick({ issue: true }).partial();

function requireRun(store: Store, id: string): Run {
  const row = store.select().from(runs).where(eq(runs.id, id)).get();
  if (!row) throw notFound("run");
  return row;
}

// Throws 409 when another queued or running run exists for the issue.
function requireNoActiveRun(store: Store, issue: string, exceptId?: string) {
  const taken = store
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.issue, issue),
        inArray(runs.status, active),
        exceptId ? ne(runs.id, exceptId) : undefined,
      ),
    )
    .get();
  if (taken) throw conflict(`issue ${issue} already has a queued or running run`);
}

export function runRoutes(db: Db) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateRun);
      const row = db.transaction((tx) => {
        requireNoActiveRun(tx, input.issue);
        const at = now();
        return tx
          .insert(runs)
          .values({
            id: randomUUID(),
            ...input,
            status: "queued",
            createdAt: at,
            updatedAt: at,
          })
          .returning()
          .get();
      });
      return c.json(row satisfies Run, 201);
    })
    .get("/", (c) => {
      const { issue } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(runs)
        .where(issue ? eq(runs.issue, issue) : undefined)
        .orderBy(desc(runs.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows satisfies Run[]);
    })
    // One statement selects and updates the run, so two claims never get the same run.
    .post("/claim", (c) => {
      const at = now();
      const oldest = db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.status, "queued"))
        .orderBy(asc(runs.createdAt), asc(sql`rowid`))
        .limit(1);
      const row = db
        .update(runs)
        .set({ status: "running", claimedAt: at, updatedAt: at })
        .where(eq(runs.id, oldest))
        .returning()
        .get();
      if (!row) return c.body(null, 204);
      return c.json(row satisfies Run);
    })
    .get("/:id", (c) => c.json(requireRun(db, c.req.param("id"))))
    .patch("/:id", async (c) => {
      const input = await readBody(c, UpdateRun);
      const row = db.transaction((tx) => {
        const run = requireRun(tx, c.req.param("id"));
        if (input.sessionId) requireSession(tx, input.sessionId);
        if (input.status && active.includes(input.status)) {
          requireNoActiveRun(tx, run.issue, run.id);
        }
        return tx
          .update(runs)
          .set({ ...input, updatedAt: now() })
          .where(eq(runs.id, run.id))
          .returning()
          .get();
      });
      return c.json(row satisfies Run);
    });
}
