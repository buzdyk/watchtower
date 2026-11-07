import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { RecordSearch, type Search } from "@watchtower/contract";
import type { Api, Reader } from "../db/index.ts";
import { fields, searches } from "../db/schema.ts";
import { conflict, now, readBody } from "../http.ts";
import { isEnded, requireRun } from "./runs.ts";

// The searches of the web of the runs of the watch, oldest first.
export async function listSearches(store: Reader, watchId: string): Promise<Search[]> {
  return store
    .select(fields(searches))
    .from(searches)
    .where(eq(searches.watchId, watchId))
    .orderBy(asc(searches.createdAt), asc(searches.seq));
}

export function searchRoutes(db: Api) {
  // A search of the web goes on the watch of the run. 409 when the run ended, as for the other writes of a run.
  return new Hono().post("/", async (c) => {
    const input = await readBody(c, RecordSearch);
    const row = await db.write(async (tx) => {
      const run = await requireRun(tx, input.runId);
      if (isEnded(run.status)) throw conflict(`the run is ${run.status}`);
      const [inserted] = await tx
        .insert(searches)
        .values({ id: randomUUID(), watchId: run.watchId, ...input, createdAt: now() })
        .returning(fields(searches));
      return inserted!;
    });
    return c.json(row satisfies Search, 201);
  });
}
