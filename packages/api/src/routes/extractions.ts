import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  FailExtraction,
  FileExtraction,
  FixedExtraction,
  LinkExtraction,
  RecordExtraction,
  type Extraction,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { extractions, sightings, wakeups } from "../db/schema.ts";
import { conflict, notFound, now, readBody } from "../http.ts";
import { addUserMessage, latestRun } from "./messages.ts";
import { requireRun } from "./runs.ts";
import { addWakeup } from "./wakeups.ts";
import { requireNotDone, requireWatch } from "./watches.ts";

type ExtractionRow = typeof extractions.$inferSelect;

// The IDs of the extractions that have a file-extraction wakeup that waits for the runner.
function pendingFiles(store: Store, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = store
    .select({ refId: wakeups.refId })
    .from(wakeups)
    .where(and(eq(wakeups.reason, "file-extraction"), inArray(wakeups.refId, ids), isNull(wakeups.ackedAt)))
    .all();
  return new Set(rows.map((r) => r.refId));
}

// filing: the user filed the extraction and the runner has not linked the Linear issue yet.
// A linked extraction is filed, also before the runner acks its wakeup.
function withFiling(rows: ExtractionRow[], pending: Set<string>): Extraction[] {
  return rows.map(({ toolCallId: _t, ...row }) => ({ ...row, filing: row.status === "unfiled" && pending.has(row.id) }));
}

function toExtraction(store: Store, row: ExtractionRow): Extraction {
  return withFiling([row], pendingFiles(store, [row.id]))[0]!;
}

function requireExtraction(store: Store, id: string): Extraction {
  const row = store.select().from(extractions).where(eq(extractions.id, id)).get();
  if (!row) throw notFound("extraction");
  return toExtraction(store, row);
}

// Throws 409 when the extraction is filed, dropped or waits for the runner to file it.
function requireUnfiled(extraction: Extraction) {
  if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
  if (extraction.filing) throw conflict("extraction is already being filed");
}

// A filed extraction is work of a watch, not a new issue for the inbox. The Linear issue gets a
// dismissed sighting, so the sync does not open a sighting for it. An open sighting from a sync
// before the link is dismissed. A decided sighting stays as it is.
function dismissFiled(store: Store, extraction: Extraction, issue: string) {
  const at = now();
  const message = `Filed from an extraction in watch ${extraction.watchId}`;
  store
    .update(sightings)
    .set({ status: "dismissed", message, decidedAt: at })
    .where(and(eq(sightings.issue, issue), eq(sightings.status, "open")))
    .run();
  store
    .insert(sightings)
    .values({ id: randomUUID(), issue, status: "dismissed", message, watchId: null, createdAt: at, decidedAt: at })
    .onConflictDoNothing({ target: sightings.issue })
    .run();
}

// The user message of Fix here. The agent of the latest run reads it in its worktree.
export function fixHereMessage(extraction: Pick<Extraction, "id" | "title" | "body">): string {
  return [
    `Fix the extraction "${extraction.title}" here (extraction ID: ${extraction.id}).`,
    ...(extraction.body.trim() ? ["", extraction.body.trim()] : []),
    "",
    "Fix it on this branch, in this PR. Commit the fix and push it. Then call fix_extraction with the extraction ID and the full sha of the pushed commit.",
  ].join("\n");
}

// The extractions of the watch, oldest first.
export function listExtractions(store: Store, watchId: string): Extraction[] {
  const rows = store
    .select()
    .from(extractions)
    .where(eq(extractions.watchId, watchId))
    .orderBy(asc(extractions.createdAt), asc(sql`rowid`))
    .all();
  return withFiling(rows, pendingFiles(store, rows.map((r) => r.id)));
}

export function extractionRoutes(db: Db) {
  return new Hono()
    // The extraction goes on the watch of the run.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordExtraction);
      const { row, repeat } = db.transaction((tx) => {
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = tx.select().from(extractions).where(eq(extractions.toolCallId, input.toolCallId)).get();
          if (before) return { row: toExtraction(tx, before), repeat: true };
        }
        const run = requireRun(tx, runId);
        // A new extraction would be unfiled, and a done watch has no unfiled extraction.
        requireNotDone(requireWatch(tx, run.watchId));
        const inserted = tx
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
        return { row: toExtraction(tx, inserted), repeat: false };
      });
      return c.json(row, repeat ? 200 : 201);
    })
    .get("/:id", (c) => c.json(requireExtraction(db, c.req.param("id"))))
    // Stores the changes of the user and makes a file-extraction wakeup. No run starts:
    // the runner creates the Linear issue and links it.
    .post("/:id/file", async (c) => {
      const input = await readBody(c, FileExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        // The new filing clears the error of the last one.
        tx.update(extractions).set({ ...input, error: null }).where(eq(extractions.id, extraction.id)).run();
        addWakeup(tx, { reason: "file-extraction", runId: extraction.runId, refId: extraction.id });
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    .post("/:id/drop", (c) => {
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        const row = tx
          .update(extractions)
          .set({ status: "dropped", error: null })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
        return toExtraction(tx, row);
      });
      return c.json(row satisfies Extraction);
    })
    // The latest run of the watch fixes the extraction in its worktree: a user message to the watch resumes
    // it through a chat-reply wakeup. No new run starts, so a watch whose latest run has no worktree gets 409.
    .post("/:id/fix-here", (c) => {
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        requireNotDone(requireWatch(tx, extraction.watchId));
        if (!latestRun(tx, extraction.watchId)?.worktree) throw conflict("the latest run of the watch has no worktree");
        const row = tx
          .update(extractions)
          .set({ status: "fixing", error: null })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
        addUserMessage(tx, extraction.watchId, fixHereMessage(row));
        return toExtraction(tx, row);
      });
      return c.json(row satisfies Extraction);
    })
    // The agent pushed the fix: fix_extraction of a run of the watch of the extraction. A repeat call with
    // the same sha gets the extraction as it is.
    .post("/:id/fixed", async (c) => {
      const { runId, sha } = await readBody(c, FixedExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        const run = requireRun(tx, runId);
        if (run.watchId !== extraction.watchId) throw conflict("the run is not a run of the watch of the extraction");
        if (extraction.status === "fixed" && extraction.sha === sha) return extraction;
        if (extraction.status === "fixed") throw conflict(`extraction is already fixed in ${extraction.sha}`);
        if (extraction.status !== "fixing") throw conflict(`extraction is ${extraction.status}, not fixing`);
        const row = tx
          .update(extractions)
          .set({ status: "fixed", sha })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
        return toExtraction(tx, row);
      });
      return c.json(row satisfies Extraction);
    })
    // Links the Linear issue. The extraction is filed, and the issue does not become a sighting.
    .post("/:id/link", async (c) => {
      const { issue } = await readBody(c, LinkExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        if (extraction.status === "filed" && extraction.issue === issue) return extraction;
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        const row = tx
          .update(extractions)
          .set({ status: "filed", issue, error: null })
          .where(eq(extractions.id, extraction.id))
          .returning()
          .get();
        dismissFiled(tx, extraction, issue);
        return toExtraction(tx, row);
      });
      return c.json(row satisfies Extraction);
    })
    // Acks the file-extraction wakeup of the filing and stores the error: the filing ends, and File and
    // Drop work again. 409 when that wakeup is acked: the filing ended, or a newer filing has its own wakeup.
    .post("/:id/fail", async (c) => {
      const { wakeupId, error } = await readBody(c, FailExtraction);
      const row = db.transaction((tx) => {
        const extraction = requireExtraction(tx, c.req.param("id"));
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        const acked = tx
          .update(wakeups)
          .set({ ackedAt: now() })
          .where(
            and(
              eq(wakeups.id, wakeupId),
              eq(wakeups.reason, "file-extraction"),
              eq(wakeups.refId, extraction.id),
              isNull(wakeups.ackedAt),
            ),
          )
          .returning({ id: wakeups.id })
          .get();
        if (!acked) throw conflict("the filing of the wakeup already ended");
        const row = tx.update(extractions).set({ error }).where(eq(extractions.id, extraction.id)).returning().get();
        return toExtraction(tx, row);
      });
      return c.json(row satisfies Extraction);
    });
}
