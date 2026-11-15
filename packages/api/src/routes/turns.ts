import { and, asc, eq, inArray, isNull, max } from "drizzle-orm";
import type { MetricsTurn, RunStatus, TurnEndStatus } from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { runs, runTurns, wakeups } from "../db/schema.ts";

// The turn log of the runs (WT-953). The write of each change of status of a run writes its turn in the same
// transaction: a claim or a change to running starts a turn, and a change to waiting, interrupted, done or failed ends
// the open turn. A chat turn is not a turn.

type RunTimes = Pick<typeof runs.$inferSelect, "id" | "createdAt" | "claimedAt" | "statusAt">;

const TURN_ENDS: ReadonlySet<RunStatus> = new Set<TurnEndStatus>(["waiting", "interrupted", "done", "failed"]);

const later = (a: string, b: string | null) => (b !== null && Date.parse(b) > Date.parse(a) ? b : a);

async function lastTurn(tx: Store, runId: string): Promise<number> {
  const row = await first(tx.select({ n: max(runTurns.n) }).from(runTurns).where(eq(runTurns.runId, runId)));
  return row?.n ?? 0;
}

// The claim of the queued run starts a turn. The first turn waits from the createdAt of the run. A run that the
// runner sent back to the queue after a turn waits from the time of that change (its statusAt).
export async function startClaimTurn(tx: Store, run: RunTimes, at: string) {
  const n = (await lastTurn(tx, run.id)) + 1;
  await tx.insert(runTurns).values({ runId: run.id, n, queuedAt: n === 1 ? run.createdAt : run.statusAt, startedAt: at, wakeupReason: null });
}

// A change to running starts a turn. With a wakeup, the turn waits from the createdAt of the wakeup, or from its dueAt
// when later. With no wakeup, it waits from the last change of status of the run. A claimed run with no turn is from
// before the log: it gets no turn, so its metrics keep the estimate.
export async function startTurn(tx: Store, run: RunTimes, at: string, wakeupId: string | undefined) {
  const last = await lastTurn(tx, run.id);
  if (last === 0 && run.claimedAt !== null) return;
  const wakeup =
    wakeupId === undefined
      ? undefined
      : await first(
          tx
            .select({ reason: wakeups.reason, createdAt: wakeups.createdAt, dueAt: wakeups.dueAt })
            .from(wakeups)
            .where(eq(wakeups.id, wakeupId))
            .limit(1),
        );
  const n = last + 1;
  const queuedAt = wakeup ? later(wakeup.createdAt, wakeup.dueAt) : n === 1 ? run.createdAt : run.statusAt;
  await tx.insert(runTurns).values({ runId: run.id, n, queuedAt, startedAt: at, wakeupReason: wakeup?.reason ?? null });
}

// A change of status of the run: waiting, interrupted, done or failed ends the open turn with that status. queued
// drops the open turn: the run goes back to the queue before its agent works, for example on a hold of the claim, and
// the next claim starts the turn again. Another status, or a run with no open turn, writes nothing.
export async function endTurn(tx: Store, runId: string, status: RunStatus, at: string) {
  const open = and(eq(runTurns.runId, runId), isNull(runTurns.endedAt));
  if (status === "queued") await tx.delete(runTurns).where(open);
  else if (TURN_ENDS.has(status)) await tx.update(runTurns).set({ endedAt: at, endStatus: status as TurnEndStatus }).where(open);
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
