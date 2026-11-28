import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, max, or } from "drizzle-orm";
import {
  type Exchange,
  type ExchangeCommit,
  type ExchangeEnd,
  type ExchangeFacts,
  type ExchangeInput,
  type RunStatus,
  type WakeupReason,
  TRAIL_HEAD,
  TRAIL_LINE,
  TRAIL_TAIL,
} from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { activity, exchanges, messages, questions, type Row, runs } from "../db/schema.ts";
import { conflict } from "../http.ts";

// The exchanges of the runs (WT-399): one user input and the agent turn that answers it. The turn writes of turns.ts
// open, drop and close it in the transaction of the change of status. The stop activity does not close it: the runner
// also posts one at an interrupt. Each write returns the new Run.exchangeHead, or undefined when it did not change.

type Owner = { id: string; watchId: string | null; chatId: string | null };

// The tools whose summary is the path of the file that the call edits (tool-activity.ts of the runner).
const EDITS: ReadonlySet<string> = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

const open = (runId: string) => and(eq(exchanges.runId, runId), isNull(exchanges.endedAt));

const ms = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from));

async function openRow(tx: Reader, runId: string) {
  return first(tx.select().from(exchanges).where(open(runId)).limit(1));
}

async function setHead(tx: Store, runId: string, head: string | null) {
  await tx.update(runs).set({ exchangeHead: head }).where(eq(runs.id, runId));
  return head;
}

// The highest seq of the rows of the run in the table, or 0.
async function highest(tx: Reader, table: typeof activity | typeof questions, runId: string) {
  const row = await first(tx.select({ seq: max(table.seq) }).from(table).where(eq(table.runId, runId)));
  return row?.seq ?? 0;
}

// The messages of the run. The owner goes first: the messages have an index on the watch and on the chat, not on the run.
const messagesOf = (run: Owner) =>
  and(run.watchId !== null ? eq(messages.watchId, run.watchId) : eq(messages.chatId, run.chatId!), eq(messages.runId, run.id));

async function insert(tx: Store, run: Owner, input: ExchangeInput, inputText: string, at: string, head: string | null) {
  const last = await first(tx.select({ n: max(exchanges.n) }).from(exchanges).where(eq(exchanges.runId, run.id)));
  await tx.insert(exchanges).values({
    id: randomUUID(),
    runId: run.id,
    watchId: run.watchId,
    chatId: run.chatId,
    n: (last?.n ?? 0) + 1,
    input,
    inputText,
    activitySeq: await highest(tx, activity, run.id),
    messageSeq: (await first(tx.select({ seq: max(messages.seq) }).from(messages).where(messagesOf(run))))?.seq ?? 0,
    questionSeq: await highest(tx, questions, run.id),
    durationMs: 0,
    partStartedAt: at,
    head,
    startedAt: at,
  });
  return setHead(tx, run.id, head);
}

// The first HEAD of the open exchange of the run: on the row, and on the run.
async function setOpenHead(tx: Store, runId: string, head: string) {
  await tx.update(exchanges).set({ head }).where(open(runId));
  return setHead(tx, runId, head);
}

// The claim opens the start exchange of the run, on its prompt. The claim of a run that went back to the queue opens it
// again: the change to queued dropped it. An open exchange that is left drops too.
export async function openClaimExchange(tx: Store, run: Owner & { prompt: string }, at: string) {
  await tx.delete(exchanges).where(open(run.id));
  return insert(tx, run, "start", run.prompt, at, null);
}

// The user text of an answer exchange: each question of the batch of the turn and its answer, in the order of the
// questions. ids: the questions of the question-answered wakeups of the batch.
async function answersText(tx: Store, ids: string[]) {
  if (ids.length === 0) return "";
  const rows = await tx
    .select()
    .from(questions)
    .where(inArray(questions.id, ids))
    .orderBy(asc(questions.createdAt), asc(questions.seq));
  return rows
    .map((q) => {
      const label = q.options.find((o) => o.key === q.answerOptionKey)?.label ?? q.answerOptionKey;
      const answer = [label, q.answerText].filter((part) => part !== null && part !== "").join("\n");
      return `Question: ${q.question}\nAnswer: ${answer}`;
    })
    .join("\n\n");
}

// The wakeups of a cut turn: the runner resumes the session of the turn.
export const CUTS: readonly WakeupReason[] = ["runner-restarted", "drained", "usage-limit"];

// The change to running of a turn. wakeup: the first wakeup of the batch. answers: the questions of the
// question-answered wakeups of the batch (UpdateRun.wakeupIds). A chat-reply wakeup opens a message exchange on its
// message. A question-answered wakeup, and a cut wakeup with answers, open one answer exchange on the answers. A cut
// wakeup with no answers, or no wakeup, continues the open exchange as a new part of the turn. A cut with no answers
// and no open exchange, and a review turn, are not an exchange. head: the worktree HEAD, for an exchange with none.
export async function startExchange(
  tx: Store,
  run: Owner & { exchangeHead: string | null },
  wakeup: { reason: WakeupReason; refId: string } | undefined,
  answers: string[],
  at: string,
  head: string | null | undefined,
) {
  const reason = wakeup?.reason;
  const cut = reason !== undefined && CUTS.includes(reason);
  if (reason === "chat-reply" || reason === "question-answered" || (cut && answers.length > 0)) {
    // An exchange that a cut left open ends before the new one: as question when the batch answers a question of it.
    if (await openRow(tx, run.id)) await closeExchange(tx, run.id, "waiting", at, {}, answers);
    if (reason === "chat-reply") {
      const message = await first(tx.select({ text: messages.text }).from(messages).where(eq(messages.id, wakeup!.refId)).limit(1));
      return insert(tx, run, "message", message?.text ?? "", at, head ?? null);
    }
    return insert(tx, run, "answer", await answersText(tx, answers), at, head ?? null);
  }
  if (reason !== undefined && !cut) return undefined;
  const [row] = await tx.update(exchanges).set({ partStartedAt: at }).where(open(run.id)).returning({ id: exchanges.id });
  if (!row || run.exchangeHead !== null || !head) return undefined;
  return setOpenHead(tx, run.id, head);
}

// head of a write with no status: the runner read the HEAD of the worktree after the claim. Only for an open exchange
// with no HEAD.
export async function fillExchangeHead(tx: Store, run: { id: string; status: RunStatus; exchangeHead: string | null }, head: string | null) {
  if (run.status !== "running" || run.exchangeHead !== null || head === null) return undefined;
  if (!(await openRow(tx, run.id))) return undefined;
  return setOpenHead(tx, run.id, head);
}

// The put back of a run whose agent did not start (UpdateRun.putBack): drops the open exchange that the change to
// running of the turn opened (its startedAt is the statusAt of the running run). The input of that exchange waits for
// a later turn, which opens it again. An exchange that the turn continued, for example a cut turn, stays open.
// The change to running closed the exchange that a cut left open (its endedAt is the statusAt of the running run): it
// opens again, as before the close, and the run gets its HEAD back. A later batch of the input closes it again.
export async function dropPutBackExchange(tx: Store, run: { id: string; status: RunStatus; statusAt: string }) {
  if (run.status !== "running") return undefined;
  const dropped = await tx
    .delete(exchanges)
    .where(and(open(run.id), eq(exchanges.startedAt, run.statusAt)))
    .returning({ id: exchanges.id });
  if (dropped.length === 0) return undefined;
  // The close of a cut exchange added no running time: the interrupt ended its part.
  const [reopened] = await tx
    .update(exchanges)
    .set({ end: null, endedAt: null, facts: null, replyText: null, partStartedAt: null })
    .where(and(eq(exchanges.runId, run.id), eq(exchanges.endedAt, run.statusAt)))
    .returning({ head: exchanges.head });
  return setHead(tx, run.id, reopened?.head ?? null);
}

// The ack with delivered false of a chat-reply wakeup (POST /wakeups/:id/ack): the runner gave the message back, for
// example because a check failed before the agent started. When the running turn of the run is of this wakeup, the
// exchange that its change to running opened drops, as at a put back: the message waits for a later turn, which opens
// it again, and the failed end of this turn closes no exchange.
export async function dropGivenBackExchange(tx: Store, wakeup: { id: string; runId: string }) {
  const run = await first(
    tx.select({ id: runs.id, status: runs.status, statusAt: runs.statusAt, turnWakeupId: runs.turnWakeupId }).from(runs).where(eq(runs.id, wakeup.runId)).limit(1),
  );
  if (!run || run.turnWakeupId !== wakeup.id) return undefined;
  return dropPutBackExchange(tx, run);
}

// The options of the end of an exchange. commits: the commits of the worktree in the exchange, oldest first. null or
// no key: not known. stopped: a stop of the user, or the interrupt limit, ended the turn: the end is failed. kept: a
// chat turn ended in the status of its chatBefore. partial: the activity flush of the turn timed out
// (UpdateRun.activityPartial). An interrupt keeps it on the open exchange, and the close sets ExchangeFacts.partial.
export type ExchangeEndOptions = { commits?: ExchangeCommit[] | null; stopped?: boolean; kept?: boolean; partial?: boolean };

// A change of status of the run. queued drops the open exchange: the agent of the run did not work yet. interrupted
// ends the running part of the open exchange and keeps it open. waiting, done and failed close it.
export async function endExchange(tx: Store, runId: string, status: RunStatus, at: string, options: ExchangeEndOptions = {}) {
  if (status === "queued") {
    const dropped = await tx.delete(exchanges).where(open(runId)).returning({ id: exchanges.id });
    return dropped.length > 0 ? setHead(tx, runId, null) : undefined;
  }
  if (status === "interrupted") {
    const row = await openRow(tx, runId);
    if (row && (row.partStartedAt || options.partial)) {
      await tx
        .update(exchanges)
        .set({
          ...(row.partStartedAt ? { durationMs: row.durationMs + ms(row.partStartedAt, at), partStartedAt: null } : {}),
          ...(options.partial ? { partial: true } : {}),
        })
        .where(eq(exchanges.id, row.id));
    }
    return undefined;
  }
  if (status === "waiting" || status === "done" || status === "failed") return closeExchange(tx, runId, status, at, options);
  return undefined;
}

// The line of a tool activity in the trail. A failed call, an error or a denied call, gets " ✗". A line longer than
// TRAIL_LINE ends in "…" at TRAIL_LINE characters. The cut drops a high surrogate at its end, so that it does not keep
// half of a character: Postgres does not accept a lone surrogate in the facts.
function trailLine(a: { tool: string | null; status: string | null; summary: string; agentId: string | null; agentType: string | null }) {
  const agent = a.agentId === null ? "" : `[${a.agentType || "subagent"}] `;
  const mark = a.status === "error" || a.status === "denied" ? " ✗" : "";
  const line = `${agent}${a.tool}${mark}${a.summary ? ` ${a.summary}` : ""}`;
  return line.length > TRAIL_LINE ? `${line.slice(0, TRAIL_LINE - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

// The first TRAIL_HEAD and the last TRAIL_TAIL lines, with one line for the lines between them.
export function trailOf(lines: string[]): string[] {
  if (lines.length <= TRAIL_HEAD + TRAIL_TAIL) return lines;
  const more = lines.length - TRAIL_HEAD - TRAIL_TAIL;
  return [...lines.slice(0, TRAIL_HEAD), `… ${more} more …`, ...lines.slice(-TRAIL_TAIL)];
}

// answered: the questions that the batch of the next turn answers. One of them that the exchange asked ends it as
// question, as an open question does.
async function closeExchange(
  tx: Store,
  runId: string,
  status: "waiting" | "done" | "failed",
  at: string,
  options: ExchangeEndOptions = {},
  answered: string[] = [],
) {
  const row = await openRow(tx, runId);
  if (!row) return undefined;
  const acts = await tx
    .select()
    .from(activity)
    .where(and(eq(activity.runId, runId), gt(activity.seq, row.activitySeq)))
    .orderBy(asc(activity.seq));
  const tools = acts.filter((a) => a.kind === "tool");
  const edited = new Set<string>();
  for (const a of tools) if (a.status === "ok" && a.tool !== null && EDITS.has(a.tool) && a.summary) edited.add(a.summary);
  // The reply: the messages of the main agent. A note of the runner is not a reply.
  const replies = await tx
    .select({ text: messages.text })
    .from(messages)
    .where(
      and(
        messagesOf({ id: runId, watchId: row.watchId, chatId: row.chatId }),
        eq(messages.author, "agent"),
        isNull(messages.subagentId),
        eq(messages.note, false),
        gt(messages.seq, row.messageSeq),
      ),
    )
    .orderBy(asc(messages.seq));
  const asked = await first(
    tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.runId, runId),
          answered.length > 0 ? or(eq(questions.status, "open"), inArray(questions.id, answered)) : eq(questions.status, "open"),
          gt(questions.seq, row.questionSeq),
        ),
      )
      .limit(1),
  );
  const facts: ExchangeFacts = {
    toolCalls: tools.length,
    toolErrors: tools.filter((a) => a.status === "error").length,
    denied: tools.filter((a) => a.status === "denied").length,
    filesEdited: [...edited],
    subagents: acts.filter((a) => a.kind === "subagent-start").length,
    durationMs: row.durationMs + (row.partStartedAt ? ms(row.partStartedAt, at) : 0),
    trail: trailOf(tools.map(trailLine)),
    commits: options.commits ?? null,
    partial: row.partial || options.partial === true,
  };
  const end: ExchangeEnd = options.stopped
    ? "failed"
    : asked
      ? "question"
      : status === "waiting" || options.kept
        ? "reply"
        : status;
  await tx
    .update(exchanges)
    .set({ replyText: replies.map((m) => m.text).join("\n\n"), facts, end, endedAt: at, durationMs: facts.durationMs, partStartedAt: null })
    .where(eq(exchanges.id, row.id));
  return setHead(tx, runId, null);
}

// The commits of the exchange that the stop of the run closed (stopRun): the runner of the stopped turn reads them
// after the stop. That exchange ended at the stoppedAt of the run. 409 when the run is not stopped, the stop closed no
// exchange, or the exchange has commits. The caller checks the runner of the turn.
export async function putStoppedCommits(tx: Store, run: { id: string; stoppedAt: string | null }, commits: ExchangeCommit[]): Promise<Exchange> {
  if (run.stoppedAt === null) throw conflict("the run is not stopped");
  const row = await first(
    tx
      .select()
      .from(exchanges)
      .where(and(eq(exchanges.runId, run.id), eq(exchanges.endedAt, run.stoppedAt)))
      .limit(1),
  );
  if (!row) throw conflict("the stop of the run closed no exchange");
  if (row.facts!.commits !== null) throw conflict("the exchange has commits");
  const [updated] = await tx
    .update(exchanges)
    .set({ facts: { ...row.facts!, commits } })
    .where(eq(exchanges.id, row.id))
    .returning();
  return toExchange(updated!);
}

const toExchange = (r: Row<typeof exchanges>): Exchange => ({
  id: r.id,
  runId: r.runId,
  watchId: r.watchId,
  chatId: r.chatId,
  seq: r.n,
  input: r.input,
  inputText: r.inputText,
  replyText: r.replyText ?? "",
  // The facts of an exchange that closed before ExchangeFacts.partial have no partial.
  facts: { ...r.facts!, partial: r.facts!.partial ?? false },
  end: r.end!,
  startedAt: r.startedAt,
  endedAt: r.endedAt!,
});

// The closed exchanges of the run, by seq.
export async function listExchanges(db: Reader, runId: string): Promise<Exchange[]> {
  const rows = await db
    .select()
    .from(exchanges)
    .where(and(eq(exchanges.runId, runId), isNotNull(exchanges.endedAt)))
    .orderBy(asc(exchanges.n));
  return rows.map(toExchange);
}
