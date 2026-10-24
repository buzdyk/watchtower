import { randomUUID } from "node:crypto";
import { asc, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateWatch, Watch, type Extraction, type StartedWatch, type WatchWithRuns } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { runs, watches } from "../db/schema.ts";
import { notFound, now, readBody, validate } from "../http.ts";
import { listExtractions } from "./extractions.ts";
import { insertRun } from "./runs.ts";

const ListQuery = Watch.pick({ issue: true }).partial();

export function requireWatch(store: Store, id: string): Watch {
  const row = store.select().from(watches).where(eq(watches.id, id)).get();
  if (!row) throw notFound("watch");
  return row;
}

export function watchRoutes(db: Db) {
  return new Hono()
    // Starts the watch and its first run in one transaction.
    .post("/", async (c) => {
      const input = await readBody(c, CreateWatch);
      const started = db.transaction((tx) => {
        const watch = tx
          .insert(watches)
          .values({ id: randomUUID(), issue: input.issue, createdAt: now() })
          .returning()
          .get();
        const run = insertRun(tx, watch, input.kind, input.prompt);
        return { watch, run };
      });
      return c.json(started satisfies StartedWatch, 201);
    })
    .get("/", (c) => {
      const { issue } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(watches)
        .where(issue ? eq(watches.issue, issue) : undefined)
        .orderBy(desc(watches.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows satisfies Watch[]);
    })
    .get("/:id", (c) => {
      const watch = requireWatch(db, c.req.param("id"));
      const list = db
        .select()
        .from(runs)
        .where(eq(runs.watchId, watch.id))
        .orderBy(asc(runs.createdAt), asc(sql`rowid`))
        .all();
      return c.json({ ...watch, runs: list } satisfies WatchWithRuns);
    })
    .get("/:id/extractions", (c) => {
      const watch = requireWatch(db, c.req.param("id"));
      return c.json(listExtractions(db, watch.id) satisfies Extraction[]);
    });
}
