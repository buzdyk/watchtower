import { and, asc, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import type { MetricsTurn, RunStatus, TurnEndStatus, WakeupReason } from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { questions, runs, runTurns, wakeups } from "../db/schema.ts";
import { endExchange, type ExchangeEndOptions, openClaimExchange, startExchange } from "./exchanges.ts";

// The turn log of the runs (WT-953). The write of each change of status of a run writes its turn in the same
// transaction: a claim or a change to running starts a turn, and a change to waiting, interrupted, done or failed ends
// the open turn. A chat turn is not a turn. The same writes open, drop and close the exchange of the turn
// (exchanges.ts): each returns the new Run.exchangeHead, or undefined when it did not change.

type RunTimes = Pick<typeof runs.$inferSelect, "id" | "createdAt" | "claimedAt" | "statusAt" | "watchId" | "chatId">;

type Wakeup = Pick<typeof wakeups.$inferSelect, "reason" | "createdAt" | "dueAt">;

const TURN_ENDS: ReadonlySet<RunStatus> = new Set<TurnEndStatus>(["waiting", "interrupted", "done", "failed"]);

// The wakeups of a cut turn: the runner resumes the session of the turn.
const CUTS: WakeupReason[] = ["runner-restarted", "drained", "usage-limit"];

const later = (a: string, b: string | null) => (b !== null && Date.parse(b) > Date.parse(a) ? b : a);

// When the runner can start the turn of the wakeup: its createdAt, or its dueAt when later.
const dueOf = (w: Wakeup) => later(w.createdAt, w.dueAt);

const wakeupFields = { reason: wakeups.reason, createdAt: wakeups.createdAt, dueAt: wakeups.dueAt };

async function lastTurn(tx: Store, runId: string) {
  return first(
    tx
      .select({ n: runTurns.n, startedAt: runTurns.startedAt, endedAt: runTurns.endedAt, endStatus: runTurns.endStatus })
      .from(runTurns)
      .where(eq(runTurns.runId, runId))
      .orderBy(desc(runTurns.n))
      .limit(1),
  );
}

type Last = Awaited<ReturnType<typeof lastTurn>>;

// A turn waits at the earliest from the end of the turn before it: a wakeup can come while that turn runs.
const notBefore = (at: string, last: Last) => later(at, last?.endedAt ?? null);

// The claim of the queued run starts a turn. The first turn waits from the createdAt of the run. A run that the runner
// sent back to the queue after a turn (poll.ts) has a later turn. When a cut wakeup came in or after that turn, the
// runner sent the run back for it: the turn gets its reason, and waits from its createdAt, or from its dueAt when later.
// Else the turn waits from the time that the run went back to the queue (its statusAt).
export async function startClaimTurn(tx: Store, run: RunTimes & { prompt: string }, at: string) {
  const head = await openClaimExchange(tx, run, at);
  const last = await lastTurn(tx, run.id);
  if (!last) {
    await tx.insert(runTurns).values({ runId: run.id, n: 1, queuedAt: run.createdAt, startedAt: at, wakeupReason: null });
    return head;
  }
  // The interrupt writes the wakeup before the end of the turn, so the wakeup can be older than endedAt.
  const cut = await first(
    tx
      .select(wakeupFields)
      .from(wakeups)
      .where(and(eq(wakeups.runId, run.id), inArray(wakeups.reason, CUTS), gte(wakeups.createdAt, last.startedAt)))
      .orderBy(desc(wakeups.createdAt), desc(wakeups.seq))
      .limit(1),
  );
  const queuedAt = notBefore(cut ? dueOf(cut) : run.statusAt, last);
  await tx.insert(runTurns).values({ runId: run.id, n: last.n + 1, queuedAt, startedAt: at, wakeupReason: cut?.reason ?? null });
  return head;
}

// A cut wakeup continues the turn that it cut: it starts a turn only when that turn is in the log (the last turn
// ended interrupted at the statusAt of the run). A chat turn is not a turn.
function startsTurn(wakeup: Wakeup | undefined, chat: boolean, run: RunTimes, last: Last) {
  if (!wakeup) return !chat;
  if (wakeup.reason === "chat-reply") return false;
  if (!CUTS.includes(wakeup.reason)) return true;
  return last?.endStatus === "interrupted" && last.endedAt !== null && Date.parse(last.endedAt) === Date.parse(run.statusAt);
}

// When the turn of the wakeup can start. The runner gives one turn the pending answers of the run (poll.ts): a
// question-answered turn, and a cut turn that does not leave the run waiting (not a chat turn, and no open question).
// The runner acks them after the change to running. Such a turn waits from the latest of these wakeups, which came no
// later than the change.
async function dueOfTurn(tx: Store, runId: string, wakeup: Wakeup, chat: boolean, at: string) {
  const batch =
    wakeup.reason === "question-answered" ||
    (CUTS.includes(wakeup.reason) &&
      !chat &&
      !(await first(tx.select({ id: questions.id }).from(questions).where(and(eq(questions.runId, runId), eq(questions.status, "open"))).limit(1))));
  if (!batch) return dueOf(wakeup);
  const answers = await tx
    .select(wakeupFields)
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), eq(wakeups.reason, "question-answered"), isNull(wakeups.ackedAt), lte(wakeups.createdAt, at)));
  return answers.map(dueOf).reduce(later, dueOf(wakeup));
}

// A change to running can start a turn (startsTurn). A turn of a wakeup waits from the wakeup (dueOfTurn); its reason
// is that of the wakeup. With no wakeup, a turn waits from the last change of status of the run. A turn waits at the
// earliest from the end of the turn before it. A claimed run with no turn is from before the log: it gets no turn, so
// its metrics keep the estimate. head: the HEAD of the worktree that the change sends, for the exchange.
export async function startTurn(
  tx: Store,
  run: RunTimes & { exchangeHead: string | null },
  at: string,
  wakeupId: string | undefined,
  chat: boolean,
  head?: string | null,
) {
  const wakeup =
    wakeupId === undefined
      ? undefined
      : await first(tx.select({ ...wakeupFields, refId: wakeups.refId }).from(wakeups).where(eq(wakeups.id, wakeupId)).limit(1));
  const exchangeHead = await startExchange(tx, run, wakeup, at, head);
  const last = await lastTurn(tx, run.id);
  if (!last && run.claimedAt !== null) return exchangeHead;
  if (!startsTurn(wakeup, chat, run, last)) return exchangeHead;
  const n = (last?.n ?? 0) + 1;
  const since = wakeup ? await dueOfTurn(tx, run.id, wakeup, chat, at) : n === 1 ? run.createdAt : run.statusAt;
  await tx.insert(runTurns).values({ runId: run.id, n, queuedAt: notBefore(since, last), startedAt: at, wakeupReason: wakeup?.reason ?? null });
  return exchangeHead;
}

// A change of status of the run: waiting, interrupted, done or failed ends the open turn with that status. queued
// drops the open turn: the run goes back to the queue before its agent works, for example on a hold of the claim, and
// the next claim starts the turn again. Another status, or a run with no open turn, writes nothing. The exchange of the
// turn ends with the same status (endExchange).
export async function endTurn(tx: Store, runId: string, status: RunStatus, at: string, exchange: ExchangeEndOptions = {}) {
  const open = and(eq(runTurns.runId, runId), isNull(runTurns.endedAt));
  if (status === "queued") await tx.delete(runTurns).where(open);
  else if (TURN_ENDS.has(status)) await tx.update(runTurns).set({ endedAt: at, endStatus: status as TurnEndStatus }).where(open);
  return endExchange(tx, runId, status, at, exchange);
}

// The turns of each run, in order, by run id.
export async function turnsOf(db: Reader, runIds: string[]): Promise<Map<string, MetricsTurn[]>> {
  const byRun = new Map<string, MetricsTurn[]>();
  if (runIds.length === 0) return byRun;
  const rows = await db
    .select({
      runId: runTurns.runId,
      n: runTurns.n,
      queuedAt: runTurns.queuedAt,
      startedAt: runTurns.startedAt,
      endedAt: runTurns.endedAt,
      endStatus: runTurns.endStatus,
      wakeupReason: runTurns.wakeupReason,
    })
    .from(runTurns)
    .where(inArray(runTurns.runId, runIds))
    .orderBy(asc(runTurns.runId), asc(runTurns.n));
  for (const { runId, ...turn } of rows) {
    const list = byRun.get(runId) ?? [];
    list.push(turn);
    byRun.set(runId, list);
  }
  return byRun;
}
