import { and, asc, eq, inArray, isNotNull, isNull, notExists, or } from "drizzle-orm";
import { EXTRACTION_QUESTION, type Extraction, type ExtractionHint, type RunKind, WORKTREE_RUN_KINDS } from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { chats, extractionHints, extractions, fields, messages, type Row, runs, wakeups } from "../db/schema.ts";
import { now } from "../http.ts";
import { giveBackMessage, laterReader, latestRun } from "../routes/messages.ts";
import { byOwner, ofWatch, type Owner } from "../routes/owner.ts";

export type ExtractionRow = Row<typeof extractions>;

// How long an extraction waits for the issue of its watch to come in the store, after its createdAt. After that,
// GET /extractions/hints/pending lists it with the issue key only.
export const ISSUE_WAIT_MS = 60 * 60 * 1000;

// The IDs of the extractions that have a file-extraction wakeup that waits for the runner.
export async function pendingFiles(store: Reader, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await store
    .select({ refId: wakeups.refId })
    .from(wakeups)
    .where(and(eq(wakeups.reason, "file-extraction"), inArray(wakeups.refId, ids), isNull(wakeups.ackedAt)));
  return new Set(rows.map((r) => r.refId));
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

// The chats that Chat started about the extractions, by extraction ID.
async function startedChats(store: Reader, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await store.select({ id: chats.id, extractionId: chats.extractionId }).from(chats).where(inArray(chats.extractionId, ids));
  return new Map(rows.map((r) => [r.extractionId!, r.id]));
}

// filing: the user filed the extraction and the runner has not linked the Linear issue yet.
// A linked extraction is filed, also before the runner acks its wakeup.
export async function toExtractions(store: Reader, rows: ExtractionRow[]): Promise<Extraction[]> {
  const ids = rows.map((r) => r.id);
  const pending = await pendingFiles(store, ids);
  const hints = await currentHints(store, ids);
  const started = await startedChats(store, ids);
  return rows.map(({ toolCallId: _t, fixMessageId: _m, ...row }) => ({
    ...row,
    filing: row.status === "unfiled" && pending.has(row.id),
    hint: hints.get(row.id) ?? null,
    startedChatId: started.get(row.id) ?? null,
  }));
}

export const NO_WORKTREE = "the latest run of the watch has no worktree";
export const ANSWER_RUN = "the latest run of the watch is an answer run, which does not push: file the extraction, or fix it in a handoff run";

// The verdict of Fix here on the kind of a latest run with no worktree that has not started: a kind that the runner
// starts in the worktree of the issue (WORKTREE_RUN_KINDS) takes it. A null kind is refused: the runner picks its kind
// at the claim.
export function fixHereKindBlock(kind: RunKind | null): string | null {
  if (kind === "answer") return ANSWER_RUN;
  return WORKTREE_RUN_KINDS.includes(kind) ? null : NO_WORKTREE;
}

// Withdraws the user message while no chat-reply wakeup delivered it. A chat-reply wakeup of it with no ack
// gets an ack with delivered false, so the runner does not pick it up. A message that an agent got stays. A
// chat-reply wakeup with no ack whose turn has the lock (a running run with that turnWakeupId) also counts as
// delivered: the runner acks it later in the turn, and the agent gets the message. The global write lock
// (ADR 0014) makes the check exact. An interrupted run keeps its turnWakeupId, so the check also needs the
// status running. A null messageId (a Fix here from before fixMessageId) changes no message. The Fix here paths
// and the refusal of a chat-reply (refuseMessage) call it.
// True when the message is withdrawn after the call, false when an agent has it or a turn of it has the lock.
export async function withdrawMessage(tx: Store, messageId: string | null): Promise<boolean> {
  if (!messageId) return false;
  const ofMessage = and(eq(wakeups.reason, "chat-reply"), eq(wakeups.refId, messageId));
  const delivered = await first(
    tx
      .select({ id: wakeups.id })
      .from(wakeups)
      .where(and(ofMessage, isNotNull(wakeups.ackedAt), eq(wakeups.delivered, true)))
      .limit(1),
  );
  if (delivered) return false;
  const locked = await first(
    tx
      .select({ id: wakeups.id })
      .from(wakeups)
      .innerJoin(runs, and(eq(runs.turnWakeupId, wakeups.id), eq(runs.status, "running")))
      .where(and(ofMessage, isNull(wakeups.ackedAt)))
      .limit(1),
  );
  if (locked) return false;
  const at = now();
  await tx.update(wakeups).set({ ackedAt: at, delivered: false }).where(and(ofMessage, isNull(wakeups.ackedAt)));
  await tx.update(messages).set({ withdrawnAt: at }).where(and(eq(messages.id, messageId), isNull(messages.withdrawnAt)));
  return true;
}

// The runner refused the chat-reply because the issue is closed or it cannot read the issue (WT-701). A later run that
// can read the message gets it back. Else the message is withdrawn and its Fix here extraction is unfiled, so it does
// not block Mark done.
export async function refuseMessage(tx: Store, wakeup: { runId: string }, messageId: string) {
  if (await laterReader(tx, wakeup, messageId)) {
    await giveBackMessage(tx, wakeup, messageId);
    return;
  }
  if (!(await withdrawMessage(tx, messageId))) return;
  await tx
    .update(extractions)
    .set({ status: "unfiled", error: null, decidedBy: null, decidedVia: null })
    .where(and(eq(extractions.fixMessageId, messageId), eq(extractions.status, "fixing")));
}

// The run ended or stopped, and no agent of it reads a Fix here message that waits: a message with no chat-reply
// wakeup that waits or that gave it to the agent. The next run of the watch can be an answer run, which does not
// push (ADR 0025), or a run with no worktree. So each such message is withdrawn, and its extraction is unfiled
// again for the user. Only for the latest run of the watch: the messages after a later run go to that run. The
// runner acks the wakeup of a turn with delivered true when its agent starts, so a message that the agent read stays.
export async function withdrawWaitingFixes(tx: Store, run: { id: string; watchId: string | null }) {
  if (run.watchId === null) return;
  if ((await latestRun(tx, ofWatch(run.watchId)))?.id !== run.id) return;
  const waiting = await tx
    .select({ id: extractions.id, messageId: messages.id })
    .from(extractions)
    .innerJoin(messages, eq(messages.id, extractions.fixMessageId))
    .where(
      and(
        eq(extractions.watchId, run.watchId),
        eq(extractions.status, "fixing"),
        isNull(messages.withdrawnAt),
        notExists(
          tx
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(
              and(
                eq(wakeups.reason, "chat-reply"),
                eq(wakeups.refId, messages.id),
                or(isNull(wakeups.ackedAt), eq(wakeups.delivered, true)),
              ),
            ),
        ),
      ),
    );
  for (const { id, messageId } of waiting) {
    await withdrawMessage(tx, messageId);
    await tx.update(extractions).set({ status: "unfiled", error: null, decidedBy: null, decidedVia: null }).where(eq(extractions.id, id));
  }
}

// Each fixing extraction of the watch goes back to unfiled, as /unfix does, so the merge files it as a leftover
// (ADR 0016). A fix after the merge is not in the PR.
export async function unfixMerged(tx: Store, watchId: string) {
  const fixing = await tx
    .select({ id: extractions.id, messageId: extractions.fixMessageId })
    .from(extractions)
    .where(and(eq(extractions.watchId, watchId), eq(extractions.status, "fixing")));
  for (const { id, messageId } of fixing) {
    await withdrawMessage(tx, messageId);
    await tx.update(extractions).set({ status: "unfiled", error: null, decidedBy: null, decidedVia: null }).where(eq(extractions.id, id));
  }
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

// The extractions of the watch or the chat, oldest first.
export async function listExtractions(store: Reader, owner: Owner): Promise<Extraction[]> {
  const rows = await store
    .select(fields(extractions))
    .from(extractions)
    .where(byOwner(extractions, owner))
    .orderBy(asc(extractions.createdAt), asc(extractions.seq));
  return toExtractions(store, rows);
}

// Parses WATCHTOWER_EXTRACTION_AUTO. Off when the value is not set, empty or 0. Each value other than 1 or 0 stops
// the start: thus a typo such as "true" does not leave the setting off with no message.
export function parseExtractionAuto(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`WATCHTOWER_EXTRACTION_AUTO must be 1 or 0, not "${value}".`);
}
