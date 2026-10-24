import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { FileExtraction, LinkExtraction, RecordExtraction, type Extraction } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { extractions, runs, wakeups } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody } from "../http.ts";
import { requireSession } from "./sessions.ts";
import { addWakeup } from "./wakeups.ts";

function requireExtraction(store: Store, id: string): Extraction {
  const row = store.select().from(extractions).where(eq(extractions.id, id)).get();
  if (!row) throw notFound("extraction");
  return row;
}

// True while a file-extraction wakeup for the extraction waits for the runner.
function filing(store: Store, id: string): boolean {
  const pending = store
    .select({ id: wakeups.id })
    .from(wakeups)
    .where(and(eq(wakeups.reason, "file-extraction"), eq(wakeups.refId, id), isNull(wakeups.ackedAt)))
    .get();
  return pending !== undefined;
}

// Throws 409 when the extraction is filed, dropped or waits for the runner to file it.
function requireUnfiled(store: Store, extraction: Extraction) {
  if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
  if (filing(store, extraction.id)) throw conflict("extraction is already being filed");
}

// The extractions of the watch, oldest first.
export function listExtractions(store: Store, watchId: string): Extraction[] {
  return store
    .select()
    .from(extractions)
    .where(eq(extractions.watchId, watchId))
    .orderBy(asc(extractions.createdAt), asc(sql`rowid`))
    .all();
}

export function extractionRoutes(db: Db) {
  return new Hono()
    // The record_extraction tool. The extraction goes on the watch of the run of the session.
    .post("/", async (c) => {
      const { sessionId, ...input } = await readBody(c, RecordExtraction);
      const row = db.transaction((tx) => {
        requireSession(tx, sessionId);
        const run = tx
          .select({ id: runs.id, watchId: runs.watchId })
          .from(runs)
          .where(eq(runs.sessionId, sessionId))
          .get();
        if (!run) {
          throw new HttpError(400, {
            error: "the session has no run",
            issues: [{ path: "sessionId", message: "the session has no run" }],
          });
        }
        return tx
          .insert(extractions)
          .values({
            id: randomUUID(),
            watchId: run.watchId,
            runId: run.id,
            ...input,
            status: "unfiled",
            issue: null,
            createdAt: now(),
          })
          .returning()
          .get();
      });
      return c.json(row satisfies Extraction, 201);
    })
    .get("/:id", (c) => c.json(requireExtraction(db, c.req.param("id"))))
    // Stores the changes of the user and makes a file-extraction wakeup. No run starts:
    // the runner creates the Linear issue and links it.
    .post("/:id/file", async (c) => {
      const input = await readBody(c, FileExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        requireUnfiled(tx, extraction);
        const run = tx.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, extraction.runId)).get();
        // A run gets its session before its agent can record an extraction.
        if (!run?.sessionId) throw conflict("the run of the extraction has no session");
        // An update with no column to set is an error in drizzle.
        const updated = Object.keys(input).length
          ? tx.update(extractions).set(input).where(eq(extractions.id, extraction.id)).returning().get()
          : extraction;
        addWakeup(tx, { reason: "file-extraction", sessionId: run.sessionId, refId: extraction.id });
        return updated;
      });
      return c.json(row satisfies Extraction);
    })
    .post("/:id/drop", (c) => {
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        requireUnfiled(tx, extraction);
        return tx
          .update(extractions)
          .set({ status: "dropped" })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
      });
      return c.json(row satisfies Extraction);
    })
    // The runner created the Linear issue. The extraction is filed.
    .post("/:id/link", async (c) => {
      const { issue } = await readBody(c, LinkExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        if (extraction.status === "filed" && extraction.issue === issue) return extraction;
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        return tx
          .update(extractions)
          .set({ status: "filed", issue })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
      });
      return c.json(row satisfies Extraction);
    });
}
