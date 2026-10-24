import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateWatch, Watch, type Extraction, type RunKind, type StartedWatch, type WatchWithRuns } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { runs, sightings, watches } from "../db/schema.ts";
import { notFound, now, readBody, validate } from "../http.ts";
import { listExtractions } from "./extractions.ts";
import { insertRun } from "./runs.ts";

const ListQuery = Watch.pick({ issue: true }).partial();

export function requireWatch(store: Store, id: string): Watch {
  const row = store.select().from(watches).where(eq(watches.id, id)).get();
  if (!row) throw notFound("watch");
  return row;
}

// Starts the watch and its first run. An open sighting of the issue becomes watched, with the
// prompt as its message.
export function startWatch(
  store: Store,
  input: { issue: string | null; kind: RunKind; prompt: string },
): StartedWatch {
  const at = now();
  const watch = store.insert(watches).values({ id: randomUUID(), issue: input.issue, createdAt: at }).returning().get();
  const run = insertRun(store, watch, input.kind, input.prompt);
  if (input.issue) {
    store
      .update(sightings)
      .set({ status: "watched", message: input.prompt.trim() ? input.prompt : null, watchId: watch.id, decidedAt: at })
      .where(and(eq(sightings.issue, input.issue), eq(sightings.status, "open")))
      .run();
  }
  return { watch, run };
}

export function watchRoutes(db: Db) {
  return new Hono()
    // Starts the watch and its first run in one transaction.
    .post("/", async (c) => {
      const input = await readBody(c, CreateWatch);
      const started = db.transaction((tx) => startWatch(tx, input));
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
