import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateExtractionHint,
  EXTRACTION_QUESTION,
  Extraction,
  type ExtractionDecider,
  DIALOG_MESSAGES,
  ExtractionHint,
  extractionHintAnswer,
  FailExtraction,
  FileExtraction,
  FixedExtraction,
  LinkExtraction,
  PendingExtractionHint,
  RecordExtraction,
  type FileThen,
  type StartedWatch,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { extractionHints, extractions, fields, issues, messages, type Row, runs, sightings, wakeups, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, uniqueConflict, validate } from "../http.ts";
import { addUserMessage, latestRun } from "./messages.ts";
import { active, requireRun } from "./runs.ts";
import { addWakeup } from "./wakeups.ts";
import { requireNotDone, requireWatch, startWatch } from "./watches.ts";

type ExtractionRow = Row<typeof extractions>;

const ListQuery = Extraction.pick({ status: true }).partial();
const PendingQuery = CreateExtractionHint.pick({ question: true });

// The IDs of the extractions that have a file-extraction wakeup that waits for the runner.
async function pendingFiles(store: Reader, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await store
    .select({ refId: wakeups.refId })
    .from(wakeups)
    .where(and(eq(wakeups.reason, "file-extraction"), inArray(wakeups.refId, ids), isNull(wakeups.ackedAt)));
  return new Set(rows.map((r) => r.refId));
}

// The start after the filing of the extraction: the then of its file-extraction wakeup that waits for the
// runner. Null for a plain File, or when no filing waits.
async function pendingThen(store: Reader, id: string): Promise<FileThen | null> {
  const row = await first(
    store
      .select({ then: wakeups.then })
      .from(wakeups)
      .where(and(eq(wakeups.reason, "file-extraction"), eq(wakeups.refId, id), isNull(wakeups.ackedAt)))
      .limit(1),
  );
  return row?.then ?? null;
}

// True when a new watch can start on the issue: the issue has no queued, running, waiting or interrupted
// run, and no watch that is not done. Else startWatch throws 409.
async function canStartWatch(store: Reader, issue: string): Promise<boolean> {
  const run = await first(
    store.select({ id: runs.id }).from(runs).where(and(eq(runs.issue, issue), inArray(runs.status, active))).limit(1),
  );
  const watch = await first(
    store.select({ id: watches.id }).from(watches).where(and(eq(watches.issue, issue), isNull(watches.doneAt))).limit(1),
  );
  return run === undefined && watch === undefined;
}

// Starts the watch in a savepoint. Gives null when a rival active run or open watch of the issue breaks the start.
async function startIfNoActiveRun(tx: Store, input: Parameters<typeof startWatch>[1]): Promise<StartedWatch | null> {
  try {
    return await tx.transaction((sp) => startWatch(sp, input));
  } catch (err) {
    if (uniqueConflict(err)) return null;
    throw err;
  }
}

const { id: _hintId, ...hintColumns } = fields(extractionHints);

// The hints for EXTRACTION_QUESTION of the extractions, by extraction ID.
async function currentHints(store: Reader, ids: string[]): Promise<Map<string, ExtractionHint>> {
  if (ids.length === 0) return new Map();
  const rows = await store
    .select(hintColumns)
    .from(extractionHints)
    .where(and(eq(extractionHints.question, EXTRACTION_QUESTION), inArray(extractionHints.extractionId, ids)));
  return new Map(rows.map((r) => [r.extractionId, r]));
}

// filing: the user filed the extraction and the runner has not linked the Linear issue yet.
// A linked extraction is filed, also before the runner acks its wakeup.
async function toExtractions(store: Reader, rows: ExtractionRow[]): Promise<Extraction[]> {
  const ids = rows.map((r) => r.id);
  const pending = await pendingFiles(store, ids);
  const hints = await currentHints(store, ids);
  return rows.map(({ toolCallId: _t, ...row }) => ({
    ...row,
    filing: row.status === "unfiled" && pending.has(row.id),
    hint: hints.get(row.id) ?? null,
  }));
}

async function toExtraction(store: Reader, row: ExtractionRow): Promise<Extraction> {
  return (await toExtractions(store, [row]))[0]!;
}

async function requireExtraction(store: Reader, id: string): Promise<Extraction> {
  const row = await first(store.select(fields(extractions)).from(extractions).where(eq(extractions.id, id)).limit(1));
  if (!row) throw notFound("extraction");
  return toExtraction(store, row);
}

// Throws 409 when the extraction is not unfiled, or waits for the runner to file it.
function requireUnfiled(extraction: Extraction) {
  if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
  if (extraction.filing) throw conflict("extraction is already being filed");
}

// Throws 409 when File cannot start: the extraction is not unfiled or dropped, or waits for the runner to file it.
// File on a dropped extraction undoes the drop.
function requireFileable(extraction: Extraction) {
  if (extraction.status !== "unfiled" && extraction.status !== "dropped") throw conflict(`extraction is already ${extraction.status}`);
  if (extraction.filing) throw conflict("extraction is already being filed");
}

// The action of File: stores the changes and makes a file-extraction wakeup. The new filing clears the error of
// the last one.
async function fileExtraction(
  tx: Store,
  extraction: Extraction,
  { then, leftover: _leftover, ...input }: FileExtraction,
  decidedBy: ExtractionDecider,
) {
  await tx.update(extractions).set({ ...input, status: "unfiled", error: null, decidedBy }).where(eq(extractions.id, extraction.id));
  await addWakeup(tx, { reason: "file-extraction", runId: extraction.runId, refId: extraction.id, then: then ?? null });
}

async function dropExtraction(tx: Store, extraction: Extraction, decidedBy: ExtractionDecider) {
  await tx.update(extractions).set({ status: "dropped", error: null, decidedBy }).where(eq(extractions.id, extraction.id));
}

// Why Fix here is not available on the extraction, or null. A done watch has no unfiled extraction, and Fix here
// starts no run, so the latest run of the watch needs a worktree.
async function fixHereBlock(tx: Reader, extraction: Extraction): Promise<string | null> {
  if ((await requireWatch(tx, extraction.watchId)).doneAt) return "the watch is done";
  if (!(await latestRun(tx, extraction.watchId))?.worktree) return "the latest run of the watch has no worktree";
  return null;
}

// The action of Fix here: a user message to the watch resumes the latest run.
async function fixHere(tx: Store, extraction: Extraction, decidedBy: ExtractionDecider) {
  const [row] = await tx
    .update(extractions)
    .set({ status: "fixing", error: null, decidedBy })
    .where(eq(extractions.id, extraction.id))
    .returning(fields(extractions));
  await addUserMessage(tx, extraction.watchId, fixHereMessage(row!));
}

// True when Jev can pick Fix here. After the merge of the PR, a fix goes to a merged branch (ADR 0016), so Jev
// does not pick it.
async function jevCanFix(tx: Reader, extraction: Extraction): Promise<boolean> {
  if ((await requireWatch(tx, extraction.watchId)).prMergedAt) return false;
  return (await fixHereBlock(tx, extraction)) === null;
}

// With auto, the action of the answer of the hint: File with no changes, Drop, or Fix here when Jev can pick it.
// Scope, Dev and no answer leave the extraction unfiled for the user. After a failed filing (error), the user
// decides (ADR 0016), so no action.
async function actOnHint(tx: Store, extraction: Extraction, answer: ExtractionHint["answer"]) {
  if (extraction.error) return;
  if (answer === "file") await fileExtraction(tx, extraction, {}, "jev");
  else if (answer === "drop") await dropExtraction(tx, extraction, "jev");
  else if (answer === "fix" && (await jevCanFix(tx, extraction))) await fixHere(tx, extraction, "jev");
}

// A filed extraction is work of a watch, not a new issue for the inbox. The Linear issue gets a
// dismissed sighting, so the sync does not open a sighting for it. An open sighting from a sync
// before the link is dismissed. A decided sighting stays as it is.
async function dismissFiled(store: Store, extraction: Extraction, issue: string) {
  const at = now();
  const message = `Filed from an extraction in watch ${extraction.watchId}`;
  await store
    .update(sightings)
    .set({ status: "dismissed", message, decidedAt: at })
    .where(and(eq(sightings.issue, issue), eq(sightings.status, "open")));
  await store
    .insert(sightings)
    .values({ id: randomUUID(), issue, status: "dismissed", message, watchId: null, createdAt: at, decidedAt: at })
    .onConflictDoNothing({ target: sightings.issue });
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
export async function listExtractions(store: Reader, watchId: string): Promise<Extraction[]> {
  const rows = await store
    .select(fields(extractions))
    .from(extractions)
    .where(eq(extractions.watchId, watchId))
    .orderBy(asc(extractions.createdAt), asc(extractions.seq));
  return toExtractions(store, rows);
}

// The text that Jev reads for an extraction: the issue of the watch, the dialog before the extraction and
// the worktree of the latest run.
async function pendingHint(store: Reader, row: Pick<ExtractionRow, "id" | "watchId" | "title" | "body" | "team" | "createdAt">) {
  const issue = await first(
    store
      .select({ key: issues.key, title: issues.title, description: issues.description })
      .from(watches)
      .innerJoin(issues, eq(issues.key, watches.issue))
      .where(eq(watches.id, row.watchId))
      .limit(1),
  );
  // The newest DIALOG_MESSAGES messages, whole: the runner cuts them after its secret filter. A subagent message
  // is not in the dialog.
  const before = await store
    .select({ author: messages.author, text: messages.text })
    .from(messages)
    .where(and(eq(messages.watchId, row.watchId), isNull(messages.subagentId), lt(messages.createdAt, row.createdAt)))
    .orderBy(desc(messages.createdAt), desc(messages.seq))
    .limit(DIALOG_MESSAGES);
  return {
    extractionId: row.id,
    issue: issue ?? null,
    title: row.title,
    body: row.body,
    team: row.team,
    dialog: before.reverse(),
    worktree: (await latestRun(store, row.watchId))?.worktree ?? null,
  } satisfies PendingExtractionHint;
}

// Parses WATCHTOWER_EXTRACTION_AUTO. Off when the value is not set, empty or 0. Each value other than 1 or 0 stops
// the start: thus a typo such as "true" does not leave the setting off with no message.
export function parseExtractionAuto(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`WATCHTOWER_EXTRACTION_AUTO must be 1 or 0, not "${value}".`);
}

// auto: the API does the action of the answer of each hint for EXTRACTION_QUESTION (WATCHTOWER_EXTRACTION_AUTO).
export function extractionRoutes(db: Api, { auto = false }: { auto?: boolean } = {}) {
  return new Hono()
    // The extractions of all the watches. Newest first.
    .get("/", async (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = await db
        .select(fields(extractions))
        .from(extractions)
        .where(status ? eq(extractions.status, status) : undefined)
        .orderBy(desc(extractions.createdAt), desc(extractions.seq));
      return c.json((await toExtractions(db, rows)) satisfies Extraction[]);
    })
    // The unfiled extractions that are not filing, on watches that are not done, with no hint for the
    // question. Oldest first.
    .get("/hints/pending", async (c) => {
      const { question } = validate(PendingQuery, c.req.query());
      const rows = await db
        .select(fields(extractions))
        .from(extractions)
        .innerJoin(watches, eq(watches.id, extractions.watchId))
        .leftJoin(extractionHints, and(eq(extractionHints.extractionId, extractions.id), eq(extractionHints.question, question)))
        // A watch can name an issue that the store does not have yet. Its extraction waits for the issue, so Jev
        // does not read "No parent issue." for it.
        .leftJoin(issues, eq(issues.key, watches.issue))
        .where(
          and(
            eq(extractions.status, "unfiled"),
            isNull(watches.doneAt),
            isNull(extractionHints.id),
            or(isNull(watches.issue), isNotNull(issues.key)),
          ),
        )
        .orderBy(asc(extractions.createdAt), asc(extractions.seq));
      const filing = await pendingFiles(db, rows.map((r) => r.id));
      const out: PendingExtractionHint[] = [];
      for (const row of rows) if (!filing.has(row.id)) out.push(await pendingHint(db, row));
      return c.json(out);
    })
    // Only an unfiled extraction that is not filing gets a hint, one for each question. The answer follows
    // from the probabilities. With auto, the action of the answer for EXTRACTION_QUESTION is in the same
    // transaction, decided by Jev.
    .post("/:id/hints", async (c) => {
      const input = await readBody(c, CreateExtractionHint);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        const hint = { extractionId: extraction.id, ...input, answer: extractionHintAnswer(input.probabilities), createdAt: now() };
        // The unique index stops a second hint for the question, also from a request at the same time.
        const inserted = await tx
          .insert(extractionHints)
          .values({ id: randomUUID(), ...hint })
          .onConflictDoNothing({ target: [extractionHints.extractionId, extractionHints.question] })
          .returning({ id: extractionHints.id });
        if (inserted.length === 0) throw conflict("the extraction has a hint for this question");
        if (auto && hint.question === EXTRACTION_QUESTION) await actOnHint(tx, extraction, hint.answer);
        return hint;
      });
      return c.json(row satisfies ExtractionHint, 201);
    })
    // The extraction goes on the watch of the run.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordExtraction);
      const { row, repeat } = await db.write(async (tx) => {
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = await first(
            tx.select(fields(extractions)).from(extractions).where(eq(extractions.toolCallId, input.toolCallId)).limit(1),
          );
          if (before) return { row: await toExtraction(tx, before), repeat: true };
        }
        const run = await requireRun(tx, runId);
        // A new extraction would be unfiled, and a done watch has no unfiled extraction.
        requireNotDone(await requireWatch(tx, run.watchId));
        const [inserted] = await tx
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
          .returning(fields(extractions));
        return { row: await toExtraction(tx, inserted!), repeat: false };
      });
      return c.json(row, repeat ? 200 : 201);
    })
    .get("/:id", async (c) => c.json(await requireExtraction(db, c.req.param("id"))))
    // Stores the changes of the user and makes a file-extraction wakeup. No run starts:
    // the runner creates the Linear issue and links it. The wakeup keeps then (Scope or Dev), so the
    // runner picks the Linear status from it, and the link starts the watch. A new filing has a new wakeup,
    // so a plain File after a failed Scope starts no watch. File on a dropped extraction undoes the drop.
    // leftover: the runner files the extraction after the merge of the PR (ADR 0016). Only an unfiled extraction
    // that is not filing, so a drop since the list of the runner stays, and the action is of "watchtower".
    .post("/:id/file", async (c) => {
      const input = await readBody(c, FileExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (input.leftover) requireUnfiled(extraction);
        else requireFileable(extraction);
        requireNotDone(await requireWatch(tx, extraction.watchId));
        await fileExtraction(tx, extraction, input, input.leftover ? "watchtower" : "user");
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    .post("/:id/drop", async (c) => {
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        await dropExtraction(tx, extraction, "user");
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    // The latest run of the watch fixes the extraction in its worktree: a user message to the watch resumes
    // it through a chat-reply wakeup. No new run starts, so a watch whose latest run has no worktree gets 409.
    .post("/:id/fix-here", async (c) => {
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        const block = await fixHereBlock(tx, extraction);
        if (block) throw conflict(block);
        await fixHere(tx, extraction, "user");
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    // Back to unfiled: the fix did not come, so the fixing extraction is unfiled again. File, Drop and Fix
    // here then work again, and a late fix_extraction gets 409. 409 for each status other than fixing, also
    // for a repeat call. 409 on a done watch: a done watch has no unfiled extraction. The user reopens it first.
    .post("/:id/unfix", async (c) => {
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (extraction.status !== "fixing") throw conflict(`extraction is ${extraction.status}, not fixing`);
        requireNotDone(await requireWatch(tx, extraction.watchId));
        const [row] = await tx
          .update(extractions)
          .set({ status: "unfiled", error: null, decidedBy: null })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    })
    // The agent pushed the fix: fix_extraction of a run of the watch of the extraction. A repeat call with
    // the same sha gets the extraction as it is.
    .post("/:id/fixed", async (c) => {
      const { runId, sha } = await readBody(c, FixedExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        const run = await requireRun(tx, runId);
        if (run.watchId !== extraction.watchId) throw conflict("the run is not a run of the watch of the extraction");
        if (extraction.status === "fixed" && extraction.sha === sha) return extraction;
        if (extraction.status === "fixed") throw conflict(`extraction is already fixed in ${extraction.sha}`);
        if (extraction.status !== "fixing") throw conflict(`extraction is ${extraction.status}, not fixing`);
        const [row] = await tx
          .update(extractions)
          .set({ status: "fixed", sha })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    })
    // Links the Linear issue. The extraction is filed, and the issue does not become a sighting. After
    // Scope or Dev, a new watch on the issue starts in the same transaction, with an empty prompt: the run
    // reads the issue. A repeat link gets the extraction as it is, and starts no second watch.
    .post("/:id/link", async (c) => {
      const { issue } = await readBody(c, LinkExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (extraction.status === "filed" && extraction.issue === issue) return extraction;
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        const then = await pendingThen(tx, extraction.id);
        await dismissFiled(tx, extraction, issue);
        // The Linear issue exists, so the link stores it also when the watch cannot start: the extraction is
        // then filed with no watch. The user works in the open watch of the issue, or starts one. The check skips
        // the start when the issue has an active run or an open watch. A rival can still come in the transaction
        // after the check, so the start runs in a savepoint: its conflict rolls back only the start. Any other
        // error rolls back the link.
        const started =
          then && (await canStartWatch(tx, issue))
            ? await startIfNoActiveRun(tx, { issue, kind: then === "scope" ? "scoping" : "implementation", prompt: "" })
            : null;
        const [row] = await tx
          .update(extractions)
          .set({ status: "filed", issue, error: null, startedWatchId: started?.watch.id ?? null })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    })
    // Acks the file-extraction wakeup of the filing and stores the error: the filing ends, and File, Scope,
    // Dev and Drop work again. No watch starts. 409 when that wakeup is acked: the filing ended, or a newer
    // filing has its own wakeup.
    .post("/:id/fail", async (c) => {
      const { wakeupId, error } = await readBody(c, FailExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        const [acked] = await tx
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
          .returning({ id: wakeups.id });
        if (!acked) throw conflict("the filing of the wakeup already ended");
        const [row] = await tx.update(extractions).set({ error, decidedBy: null }).where(eq(extractions.id, extraction.id)).returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    });
}
