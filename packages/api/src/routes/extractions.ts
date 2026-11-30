import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateExtractionHint,
  EXTRACTION_QUESTION,
  Extraction,
  type ExtractionDecider,
  DIALOG_MESSAGES,
  ExtractionHint,
  extractionHintAnswer,
  ExtractionListQuery,
  type ExtractionPage,
  FailExtraction,
  FileExtraction,
  FixedExtraction,
  LinkExtraction,
  PendingExtractionHint,
  RecordExtraction,
  TeamQuery,
  Timestamp,
  type ChatOfItem,
  type FileThen,
  type RunKind,
  type RunStatus,
  type StartedWatch,
  type StartKind,
  WORKTREE_RUN_KINDS,
  type Via,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { chats, extractionHints, extractions, fields, issues, messages, runs, sightings, wakeups, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, teamQuery, uniqueConflict, validate } from "../http.ts";
import { issueTeam, requireRowTeam, requireRunTeam } from "../row-team.ts";
import { writerOf } from "../writer.ts";
import { chatAbout } from "./chats.ts";
import { addUserMessage, latestRun } from "./messages.ts";
import { byOwner, type Owner, ownerOf } from "./owner.ts";
import { active, requireRun } from "../store/runs.ts";
import { requireRunnerTeam } from "./runner.ts";
import { addWakeup } from "./wakeups.ts";
import {
  ANSWER_RUN,
  type ExtractionRow,
  fixHereKindBlock,
  fixHereMessage,
  ISSUE_WAIT_MS,
  NO_WORKTREE,
  pendingFiles,
  toExtractions,
  withdrawMessage,
} from "../store/extractions.ts";
import { closeAfterExtraction, closedInStore, requireNotDone, requireWatch, startWatch } from "../store/watches.ts";

// The sort key of GET /extractions (ExtractionListQuery). r: 0 for unfiled, 1 for fixing, 2 for filed, dropped
// and fixed. t: createdAt for unfiled and fixing, decidedAt for the others. A decided row with no decidedAt
// sorts at its createdAt. The order is r, then the newest t, then the newest seq.
type SortKey = { r: number; t: string; seq: number };

// Postgres keeps a timestamptz in the years 4713 BC to 294276 AD, and Timestamp also lets in year 0. A cursor
// time out of the years 1 to 9999 is not a time that the api gives, so it gets 400 and not a 500 of the cast.
function isCursorTime(t: unknown): t is string {
  if (!Timestamp.safeParse(t).success) return false;
  const ms = Date.parse(t as string);
  if (!Number.isFinite(ms)) return false;
  const year = new Date(ms).getUTCFullYear();
  return year >= 1 && year <= 9999;
}

function isSortKey(v: unknown): v is SortKey {
  if (v === null || typeof v !== "object") return false;
  const { r, t, seq } = v as Record<string, unknown>;
  return [0, 1, 2].includes(r as number) && isCursorTime(t) && Number.isSafeInteger(seq) && (seq as number) >= 0;
}

const rank = sql<number>`CASE ${extractions.status} WHEN 'unfiled' THEN 0 WHEN 'fixing' THEN 1 ELSE 2 END`;
// The store keeps microseconds, but the cursor keeps the milliseconds of the api time (isoFromDriver). The order
// and the cursor compare the time cut to milliseconds, so two rows in the same millisecond go on by seq.
const sortTime = sql`date_trunc('milliseconds', CASE WHEN ${extractions.status} IN ('unfiled', 'fixing') THEN ${extractions.createdAt} ELSE COALESCE(${extractions.decidedAt}, ${extractions.createdAt}) END)`;

function sortKey(row: ExtractionRow & { seq: number }): SortKey {
  const r = row.status === "unfiled" ? 0 : row.status === "fixing" ? 1 : 2;
  return { r, t: r === 2 ? (row.decidedAt ?? row.createdAt) : row.createdAt, seq: row.seq };
}

// The cursor is the base64url of the JSON of the sort key of the last row of a page.
const encodeCursor = (key: SortKey) => Buffer.from(JSON.stringify(key)).toString("base64url");

// 400 when the cursor does not decode, or its JSON is not a sort key.
function decodeCursor(cursor: string): SortKey {
  let json: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error("not base64url");
    json = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "validation failed", issues: [{ path: "cursor", message: "the cursor does not decode" }] });
  }
  if (!isSortKey(json)) throw new HttpError(400, { error: "validation failed", issues: [{ path: "cursor", message: "the cursor is not a sort key" }] });
  return { r: json.r, t: json.t, seq: json.seq };
}

// The rows after the sort key, in the order of the sort key.
const after = ({ r, t, seq }: SortKey) =>
  sql`(${rank} > ${r} OR (${rank} = ${r} AND (${sortTime} < ${t}::timestamptz OR (${sortTime} = ${t}::timestamptz AND ${extractions.seq} < ${seq}))))`;
const PendingQuery = CreateExtractionHint.pick({ question: true }).extend(TeamQuery.shape);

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
// run, and no watch that is not done. A scoping run also needs an issue that is not closed in the store
// (closedInStore). Else startWatch throws 409.
async function canStartWatch(store: Reader, issue: string, kind: StartKind): Promise<boolean> {
  if (kind === "scoping" && (await closedInStore(store, issue))) return false;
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

async function toExtraction(store: Reader, row: ExtractionRow): Promise<Extraction> {
  return (await toExtractions(store, [row]))[0]!;
}

async function requireExtraction(store: Reader, id: string): Promise<Extraction> {
  const row = await first(store.select(fields(extractions)).from(extractions).where(eq(extractions.id, id)).limit(1));
  if (!row) throw notFound("extraction");
  return toExtraction(store, row);
}

// Who starts the watch of Scope or Dev: the writer of File (decidedBy, decidedVia, ADR 0040). The user without a
// decision of the overseer.
function starterOf(extraction: Extraction): { startedBy: "user" | "overseer"; startedVia: Via } {
  if (extraction.decidedBy === "overseer") return { startedBy: "overseer", startedVia: "overseer" };
  if (extraction.decidedBy === "user" && extraction.decidedVia === "overseer") return { startedBy: "user", startedVia: "overseer" };
  return { startedBy: "user", startedVia: null };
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
  decidedVia: Via = null,
) {
  await tx.update(extractions).set({ ...input, status: "unfiled", error: null, decidedBy, decidedVia }).where(eq(extractions.id, extraction.id));
  await addWakeup(tx, { reason: "file-extraction", runId: extraction.runId, refId: extraction.id, then: then ?? null });
}

// The drop of the last blocker can close the watch (closeAfterExtraction): a close of Watch Tower (ADR 0040).
async function dropExtraction(tx: Store, extraction: Extraction, decidedBy: ExtractionDecider, decidedVia: Via = null) {
  await tx
    .update(extractions)
    .set({ status: "dropped", error: null, decidedBy, decidedVia, decidedAt: now() })
    .where(eq(extractions.id, extraction.id));
  await closeAfterExtraction(tx, extraction.watchId);
}

// Why Fix here is not available on the extraction, or null. A done watch has no unfiled extraction. After the
// merge of the PR, a fix goes to a merged branch (ADR 0016). A run on a closed issue gets no turn. Fix here starts no
// run: the latest run needs a worktree, or gets one before its agent starts (setsUp, fixHereKindBlock), and the message
// waits for its session. An answer run does not push (ADR 0025). A stopped run, and a done or failed run with no
// session, get no wakeup.
// A chat reads the checkout and writes nothing to it (ADR 0019), so Fix here is never available in a chat.
async function fixHereBlock(tx: Reader, extraction: Extraction): Promise<string | null> {
  if (extraction.watchId === null) return "a chat is read-only: file the extraction";
  const watch = await requireWatch(tx, extraction.watchId);
  if (watch.doneAt) return "the watch is done";
  if (watch.prMergedAt) return "the PR of the watch merged";
  // No run resumes on a closed issue: the runner refuses the message, and the api unfiles the extraction again (WT-701).
  if (watch.issue !== null && (await closedInStore(tx, watch.issue))) return `issue ${watch.issue} is closed: file the extraction`;
  const latest = await latestRun(tx, ownerOf(extraction));
  if (!latest) return NO_WORKTREE;
  if (latest.kind === "answer") return ANSWER_RUN;
  if (latest.stoppedAt) return "the latest run of the watch is stopped";
  if (!latest.worktree) {
    const block = setsUp(latest) ? fixHereKindBlock(latest.kind) : NO_WORKTREE;
    if (block) return block;
  }
  if (endedUnstarted(latest)) return "the latest run of the watch ended before its agent started";
  return null;
}

// True for a done or failed run with no Agent SDK session: no agent of it reads a message.
const endedUnstarted = (run: { status: RunStatus; sdkSessionId: string | null }) =>
  (run.status === "done" || run.status === "failed") && !run.sdkSessionId;

// True for a run that gets the worktree of the issue before its agent starts: a queued run, for example a handoff
// that the runner queued after the dev run, or a run that the runner claimed and sets up now. The runner writes the
// worktree after its setup steps, and the session after that.
const getsWorktree = (run: { status: RunStatus; kind: RunKind | null; sdkSessionId: string | null }) =>
  WORKTREE_RUN_KINDS.includes(run.kind) && setsUp(run);

// True for a run whose agent has not started: a queued run, or a run that the runner claimed and sets up now.
const setsUp = (run: { status: RunStatus; sdkSessionId: string | null }) =>
  run.status === "queued" || (run.status === "running" && !run.sdkSessionId);

// Throws 409 when the watch of the row is done. A chat gets no check: a closed chat keeps its unfiled extractions,
// and the user files or drops them.
async function requireOwnerOpen(tx: Reader, row: { watchId: string | null }) {
  if (row.watchId !== null) requireNotDone(await requireWatch(tx, row.watchId));
}

// The action of Fix here: a user message to the watch resumes the latest run. The message has the actor and the via
// of the decision: Watch Tower for Jev.
async function fixHere(tx: Store, extraction: Extraction, decidedBy: ExtractionDecider, decidedVia: Via = null) {
  const [row] = await tx
    .update(extractions)
    .set({ status: "fixing", error: null, decidedBy, decidedVia })
    .where(eq(extractions.id, extraction.id))
    .returning(fields(extractions));
  const by = { actor: decidedBy === "jev" ? "watchtower" : decidedBy, via: decidedVia } as const;
  const message = await addUserMessage(tx, ownerOf(extraction), fixHereMessage(row!), by);
  await tx.update(extractions).set({ fixMessageId: message.id }).where(eq(extractions.id, extraction.id));
}

// With auto, the action of the answer of the hint: File with no changes, Drop, or Fix here when it is available.
// Scope, Dev and no answer leave the extraction unfiled for the user. After a failed filing (error), the user
// decides (ADR 0016), so no action.
async function actOnHint(tx: Store, extraction: Extraction, answer: ExtractionHint["answer"]) {
  if (extraction.error) return;
  if (answer === "file") await fileExtraction(tx, extraction, {}, "jev");
  else if (answer === "drop") await dropExtraction(tx, extraction, "jev");
  else if (answer === "fix" && (await fixHereBlock(tx, extraction)) === null) await fixHere(tx, extraction, "jev");
}

// A filed extraction is work of a watch, not a new issue for the inbox. The Linear issue gets a
// dismissed sighting, so the sync does not open a sighting for it. An open sighting from a sync
// before the link is dismissed. A decided sighting stays as it is.
async function dismissFiled(store: Store, extraction: Extraction, issue: string) {
  const at = now();
  const message =
    extraction.watchId !== null ? `Filed from an extraction in watch ${extraction.watchId}` : `Filed from an extraction in chat ${extraction.chatId}`;
  await store
    .update(sightings)
    .set({ status: "dismissed", message, decidedAt: at })
    .where(and(eq(sightings.issue, issue), eq(sightings.status, "open")));
  await store
    .insert(sightings)
    .values({
      id: randomUUID(),
      issue,
      // The team of the row of the issue, else the team of the extraction: its target team.
      team: (await issueTeam(store, issue)) ?? extraction.team,
      status: "dismissed",
      message,
      watchId: null,
      createdAt: at,
      decidedAt: at,
    })
    .onConflictDoNothing({ target: sightings.issue });
}

// The text that Jev reads for an extraction: the issue of the watch, the dialog before the extraction and
// the worktree of the latest run, if it is not an answer run. An issue with no row in the store has the key only. A
// chat has no issue.
async function pendingHint(store: Reader, row: Pick<ExtractionRow, "id" | "watchId" | "chatId" | "title" | "body" | "team" | "createdAt">) {
  const owner = ownerOf(row);
  const watch =
    owner.watchId === null
      ? undefined
      : await first(
          store
            .select({ key: watches.issue, title: issues.title, description: issues.description })
            .from(watches)
            .leftJoin(issues, eq(issues.key, watches.issue))
            .where(eq(watches.id, owner.watchId))
            .limit(1),
        );
  const issue = watch?.key ? { key: watch.key, title: watch.title, description: watch.description } : null;
  // The newest DIALOG_MESSAGES messages, whole: the runner cuts them after its secret filter. A subagent message
  // is not in the dialog. A withdrawn message is not in the dialog: no agent got it, so it is not a request.
  // A note of the runner is not in the dialog: no agent wrote it.
  const before = await store
    .select({ author: messages.author, text: messages.text })
    .from(messages)
    .where(
      and(
        byOwner(messages, owner),
        isNull(messages.subagentId),
        isNull(messages.withdrawnAt),
        eq(messages.note, false),
        lt(messages.createdAt, row.createdAt),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.seq))
    .limit(DIALOG_MESSAGES);
  // Fix here refuses an answer run, a stopped run and a run that ended with no session (fixHereBlock), so their
  // worktree gives Jev no branch files. A run that gets its worktree later (getsWorktree) gives the worktree of the
  // newest run of the watch that has one: the runner makes the run in the worktree of the issue, on the branch of
  // that run.
  const latest = await latestRun(store, owner);
  const worktree =
    !latest || latest.kind === "answer" || latest.stoppedAt || endedUnstarted(latest)
      ? null
      : (latest.worktree ?? (getsWorktree(latest) ? await newestWorktree(store, owner) : null));
  return {
    extractionId: row.id,
    issue,
    title: row.title,
    body: row.body,
    team: row.team,
    dialog: before.reverse(),
    worktree,
  } satisfies PendingExtractionHint;
}

// The worktree of the newest run of the watch that has one, or null.
async function newestWorktree(store: Reader, owner: Owner): Promise<string | null> {
  const row = await first(
    store
      .select({ worktree: runs.worktree })
      .from(runs)
      .where(and(byOwner(runs, owner), isNotNull(runs.worktree)))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
  return row?.worktree ?? null;
}

// auto: the API does the action of the answer of each hint for EXTRACTION_QUESTION (WATCHTOWER_EXTRACTION_AUTO).
export function extractionRoutes(db: Api, { auto = false }: { auto?: boolean } = {}) {
  return new Hono()
    // The extractions of all the teams, or of the team of the query, in pages: see ExtractionListQuery. A team token
    // gives its team. The page reads one row more than the limit, to know if a next page comes.
    .get("/", async (c) => {
      const { status, limit, cursor, team } = validate(ExtractionListQuery, teamQuery(c));
      const from = cursor === undefined ? undefined : decodeCursor(cursor);
      const query = db
        .select({ ...fields(extractions), seq: extractions.seq })
        .from(extractions)
        .where(
          and(
            status ? inArray(extractions.status, status) : undefined,
            from ? after(from) : undefined,
            team ? eq(extractions.team, team) : undefined,
          ),
        )
        .orderBy(asc(rank), desc(sortTime), desc(extractions.seq));
      const rows = limit === undefined ? await query : await query.limit(limit + 1);
      const page = limit === undefined ? rows : rows.slice(0, limit);
      const next = page.length < rows.length ? encodeCursor(sortKey(page.at(-1)!)) : null;
      const items = await toExtractions(db, page.map(({ seq: _s, ...row }) => row));
      return c.json({ items, next } satisfies ExtractionPage);
    })
    // The unfiled extractions of the team that are not filing, on watches that are not done and on chats, with no
    // hint for the question. Oldest first. The runner of the team of the extraction makes its hint (ADR 0033). A
    // closed chat keeps its unfiled extractions, so they get hints too.
    .get("/hints/pending", async (c) => {
      const { question, team } = validate(PendingQuery, teamQuery(c));
      const rows = await db
        .select(fields(extractions))
        .from(extractions)
        .leftJoin(watches, eq(watches.id, extractions.watchId))
        .leftJoin(extractionHints, and(eq(extractionHints.extractionId, extractions.id), eq(extractionHints.question, question)))
        // A watch can name an issue that the store does not have yet. Its extraction waits for the issue, so Jev
        // does not read "No parent issue." for it. After ISSUE_WAIT_MS the issue may never come in, so the
        // extraction is pending with the issue key only.
        .leftJoin(issues, eq(issues.key, watches.issue))
        .where(
          and(
            eq(extractions.status, "unfiled"),
            eq(extractions.team, team),
            or(isNotNull(extractions.chatId), and(isNotNull(watches.id), isNull(watches.doneAt))),
            isNull(extractionHints.id),
            or(
              isNull(watches.issue),
              isNotNull(issues.key),
              lte(extractions.createdAt, new Date(Date.now() - ISSUE_WAIT_MS).toISOString()),
            ),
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
    // The extraction goes on the watch or the chat of the run.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordExtraction);
      const { row, repeat } = await db.write(async (tx) => {
        // Only the team of the run makes an extraction, not the target team.
        await requireRunTeam(c, tx, runId);
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = await first(
            tx.select(fields(extractions)).from(extractions).where(eq(extractions.toolCallId, input.toolCallId)).limit(1),
          );
          if (before) {
            await requireRowTeam(c, tx, "extraction", before.id);
            return { row: await toExtraction(tx, before), repeat: true };
          }
        }
        const run = await requireRun(tx, runId);
        // A new extraction would be unfiled, and a done watch has no unfiled extraction. A closed chat keeps its
        // unfiled extractions.
        await requireOwnerOpen(tx, run);
        await requireRunnerTeam(tx, input.team, "team");
        const [inserted] = await tx
          .insert(extractions)
          .values({
            id: randomUUID(),
            ...ownerOf(run),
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
    // leftover: the runner files the extraction after the merge of the PR (ADR 0016), or the supervisor files the
    // extraction of a test file that failed in the test phase of op_resolve (ADR 0041). Only an unfiled extraction
    // that is not filing, so a drop since the list of the runner stays, and the action is of "watchtower".
    .post("/:id/file", async (c) => {
      const input = await readBody(c, FileExtraction);
      const writer = writerOf(c);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (input.leftover) requireUnfiled(extraction);
        else requireFileable(extraction);
        await requireOwnerOpen(tx, extraction);
        // Only the runner of the team of the extraction files it (ADR 0033). Without a team in the input, the
        // extraction keeps its team, and that team needs a runner too: else no runner lists the wakeup.
        await requireRunnerTeam(tx, input.team ?? extraction.team, "team");
        if (input.leftover) await fileExtraction(tx, extraction, input, "watchtower");
        else await fileExtraction(tx, extraction, input, writer.actor, writer.via);
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    // A chat about the extraction, in the team of the extraction: 201 with the new chat and its first run, or 200 with
    // the chat that it has. Only an unfiled extraction gets a new chat, also while filing or after a failed filing.
    // The extraction stays as it is.
    .post("/:id/chat", async (c) => {
      const writer = writerOf(c);
      const { started, created } = await db.write(async (tx) => {
        const e = await requireExtraction(tx, c.req.param("id"));
        return chatAbout(tx, {
          kind: "extraction",
          id: e.id,
          title: e.title,
          body: e.body,
          watchId: e.watchId,
          chatId: e.chatId,
          team: e.team,
          blocked: e.status === "unfiled" ? null : `extraction is already ${e.status}`,
          facts: [`Team: ${e.team}`],
        }, writer);
      });
      return c.json(started satisfies ChatOfItem, created ? 201 : 200);
    })
    .post("/:id/drop", async (c) => {
      const writer = writerOf(c);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        await dropExtraction(tx, extraction, writer.actor, writer.via);
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    // The latest run of the watch fixes the extraction in its worktree: a user message to the watch resumes
    // it through a chat-reply wakeup. 409 when Fix here is not available (fixHereBlock).
    .post("/:id/fix-here", async (c) => {
      const writer = writerOf(c);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        requireUnfiled(extraction);
        const block = await fixHereBlock(tx, extraction);
        if (block) throw conflict(block);
        await fixHere(tx, extraction, writer.actor, writer.via);
        return requireExtraction(tx, extraction.id);
      });
      return c.json(row satisfies Extraction);
    })
    // Back to unfiled: the fix did not come, so the fixing extraction is unfiled again. File, Drop and Fix
    // here then work again, and a late fix_extraction gets 409. The Fix here message is withdrawn while no
    // agent has it and no turn of it has the lock (withdrawMessage). 409 for each status other than
    // fixing, also for a repeat call. 409 on a done watch: a done watch has no unfiled extraction. The user
    // reopens it first.
    .post("/:id/unfix", async (c) => {
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (extraction.status !== "fixing") throw conflict(`extraction is ${extraction.status}, not fixing`);
        await requireOwnerOpen(tx, extraction);
        const [fix] = await tx.select({ messageId: extractions.fixMessageId }).from(extractions).where(eq(extractions.id, extraction.id));
        await withdrawMessage(tx, fix!.messageId);
        const [row] = await tx
          .update(extractions)
          .set({ status: "unfiled", error: null, decidedBy: null, decidedVia: null })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    })
    // The agent pushed the fix: fix_extraction of a run of the watch of the extraction. A repeat call with
    // the same sha gets the extraction as it is. 409 after the api stored the merge of the PR of the watch: the
    // fix is not in the PR (WT-595).
    .post("/:id/fixed", async (c) => {
      const { runId, sha } = await readBody(c, FixedExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        const run = await requireRun(tx, runId);
        if (run.watchId !== extraction.watchId || run.chatId !== extraction.chatId) {
          throw conflict("the run is not a run of the watch of the extraction");
        }
        if (extraction.status === "fixed" && extraction.sha === sha) return extraction;
        if (extraction.status === "fixed") throw conflict(`extraction is already fixed in ${extraction.sha}`);
        if (extraction.status !== "fixing") throw conflict(`extraction is ${extraction.status}, not fixing`);
        if (extraction.watchId !== null && (await requireWatch(tx, extraction.watchId)).prMergedAt) {
          throw conflict("the PR of the watch merged");
        }
        const [row] = await tx
          .update(extractions)
          .set({ status: "fixed", sha, decidedAt: now() })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    })
    // Links the Linear issue. The extraction is filed, and the issue does not become a sighting. After
    // Scope or Dev, a new watch on the issue starts in the same transaction, with an empty prompt: the run
    // reads the issue. A repeat link gets the extraction as it is, and starts no second watch. Only a filing
    // extraction gets the link, so File sets its writer (decidedBy, decidedVia, ADR 0016). 409 when no filing
    // waits: no File, or the filing failed.
    .post("/:id/link", async (c) => {
      const { issue } = await readBody(c, LinkExtraction);
      const row = await db.write(async (tx) => {
        const extraction = await requireExtraction(tx, c.req.param("id"));
        if (extraction.status === "filed" && extraction.issue === issue) return extraction;
        if (extraction.status !== "unfiled") throw conflict(`extraction is already ${extraction.status}`);
        if (!extraction.filing) throw conflict("extraction is not being filed");
        const then = await pendingThen(tx, extraction.id);
        await dismissFiled(tx, extraction, issue);
        // The Linear issue exists, so the link stores it also when the watch cannot start: the extraction is
        // then filed with no watch. The user works in the open watch of the issue, or starts one. The check skips
        // the start when the issue has an active run or an open watch. A rival can still come in the transaction
        // after the check, so the start runs in a savepoint: its conflict rolls back only the start. Any other
        // error rolls back the link. The check also skips a scoping start when the issue is closed in the store.
        const kind = then === "scope" ? "scoping" : "dev";
        // The user or the overseer picks Scope or Dev, with File. The writer of that pick starts the watch.
        const starter = starterOf(extraction);
        const start = { issue, team: extraction.team, kind, prompt: "", fromSighting: false, ...starter } as const;
        const started = then && (await canStartWatch(tx, issue, kind)) ? await startIfNoActiveRun(tx, start) : null;
        const [row] = await tx
          .update(extractions)
          .set({ status: "filed", issue, error: null, startedWatchId: started?.watch.id ?? null, decidedAt: now() })
          .where(eq(extractions.id, extraction.id))
          .returning(fields(extractions));
        // The link can close the watch when it ends its last blocker: a close of Watch Tower (ADR 0040). File keeps
        // its writer on the extraction.
        await closeAfterExtraction(tx, extraction.watchId);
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
        const [row] = await tx.update(extractions).set({ error, decidedBy: null, decidedVia: null }).where(eq(extractions.id, extraction.id)).returning(fields(extractions));
        return toExtraction(tx, row!);
      });
      return c.json(row satisfies Extraction);
    });
}
