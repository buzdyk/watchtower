import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, notExists, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  Run,
  RUN_IS_STOPPED,
  StoredHandoffOutcome,
  StoredHandoffShape,
  type Actor,
  type RunStack,
  type StartKind,
  type Team,
  type UsageTotals,
  type Via,
  type WakeupReason,
  type Watch,
} from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import {
  activeRunStatuses,
  bundleVersions,
  checks,
  fields,
  releases,
  type Row,
  runnerReport,
  runStacks,
  runs,
  teamSettingsVersions,
  wakeups,
  watches,
  worktreeName,
} from "../db/schema.ts";
import { conflict, HttpError, issueHasActiveRun, notFound, now, watchHasActiveRun } from "../http.ts";
import { endChecks } from "../routes/checks.ts";
import { withdrawWaitingFixes } from "./extractions.ts";
import { giveBackMessage } from "../routes/messages.ts";
import { byOwner, ownedByTeam, ownerOf } from "../routes/owner.ts";
import { failRunningRelease } from "../routes/releases.ts";
import { clearDrain } from "../routes/runner.ts";
import { runUsageSums, runUsageTotals, toUsage } from "../routes/usage.ts";
import { endTurn } from "../routes/turns.ts";
import { addWakeup } from "../routes/wakeups.ts";
import { closeIfNoBlocker, closePublishedParent, isCheck, isOps, requireNotDone } from "./watches.ts";

// The statuses of an active run. See activeRunStatuses.
export const active = activeRunStatuses;

export type RunRow = Row<typeof runs>;

// The row with the exchangeHead that an exchange write set (exchanges.ts). undefined: the write did not change it.
export const withHead = (row: RunRow, exchangeHead: string | null | undefined): RunRow => (exchangeHead === undefined ? row : { ...row, exchangeHead });

export async function requireRun(store: Reader, id: string): Promise<RunRow> {
  const row = await first(store.select(fields(runs)).from(runs).where(eq(runs.id, id)).limit(1));
  if (!row) throw notFound("run");
  return row;
}

type StackRow = typeof runStacks.$inferSelect;

// The bundle and the number of the bundle version of a run (Run.bundleVersion).
type VersionRef = Run["bundleVersion"];

// The bundle and the number of the version with this id, or null for no id.
async function versionRef(store: Reader, id: string | null): Promise<VersionRef> {
  if (id === null) return null;
  const row = await first(
    store.select({ bundle: bundleVersions.bundle, number: bundleVersions.number }).from(bundleVersions).where(eq(bundleVersions.id, id)).limit(1),
  );
  return row ?? null;
}

// The team and the number of the settings version of a run (Run.settingsVersion).
type SettingsRef = Run["settingsVersion"];

// The team and the number of the settings version with this id, or null for no id.
async function settingsRef(store: Reader, id: string | null): Promise<SettingsRef> {
  if (id === null) return null;
  const row = await first(
    store
      .select({ team: teamSettingsVersions.team, number: teamSettingsVersions.number })
      .from(teamSettingsVersions)
      .where(eq(teamSettingsVersions.id, id))
      .limit(1),
  );
  return row ?? null;
}

export const isEnded = (status: RunRow["status"]) => status === "done" || status === "failed";

// Throws 409 RUN_IS_STOPPED when the user stopped the run: the stop is the lock against each write that makes
// the run active again (WT-667).
export function requireNotStopped(run: { stoppedAt: string | null }) {
  if (run.stoppedAt) throw conflict(RUN_IS_STOPPED);
}

// The wakeups that a stop keeps pending: they start no agent turn. The runner files the extraction, and the send
// of the replies ends with its own ack.
const keptOnStop: WakeupReason[] = ["file-extraction", "send-replies"];

// An ops run and a check run end their watch in the write that ends the run. A done watch keeps its doneAt. An
// interrupted ops run keeps its watch open. Only a change from an active status to done or failed ends the watch:
// a write to an ended run does not end a watch that the user opened again (WT-556).
// A check run first gives its running checks to the user (ADR 0024). A release ops run first fails its running
// release (ADR 0023). The checks of Mark done (doneBlocker) also apply: when a check fails, for example when a user
// message waits, the watch stays open, and the end of the next turn ends it. An ops run also clears the drain record
// that names it (WT-818).
export async function endOpsWatch(tx: Store, before: RunRow, row: RunRow) {
  if ((row.kind !== "ops" && row.kind !== "check") || isEnded(before.status) || !isEnded(row.status)) return;
  if (row.kind === "ops") await clearDrain(tx, eq(runnerReport.drainOpsRunId, row.id));
  // An ops run and a check run are runs of a watch.
  if (row.kind === "check") await endChecks(tx, { ...row, watchId: row.watchId! });
  if (row.opsAction === "release") await failRunningRelease(tx, row.id, row.updatedAt);
  await closeOpsWatch(tx, row, row.updatedAt);
}

// The close of the watch by its ops run or check run: doneAt is at, the time of the write that closes the watch, and
// the doneReason is run-end. The feed reads the reason, not a time of the run: a later write to the run moves its
// updatedAt, and the end of a chat turn in its chatBefore status sets its statusAt back (WT-896).
async function closeOpsWatch(tx: Store, row: RunRow, at: string) {
  if (row.watchId === null) return;
  await closeIfNoBlocker(tx, row.watchId, at, "run-end");
}

// A delivered ack can come after the end of the turn that got the wakeup: a failed ack is sent again on a later
// poll. The pending wakeup then kept the watch open at the end of the run, so the ack ends the watch after the
// checks of Mark done. The ack ends it only when the run ran after the wakeup was made: a wakeup that a turn did
// not get keeps the watch open until the end of its own turn. The ack ends the watch of an ended ops run or check
// run, and the watch of a scoping run that ended done when its draft is published with a child
// (closePublishedParent).
export async function closeWatchAfterAck(tx: Store, wakeup: { runId: string; createdAt: string }) {
  const row = await first(tx.select(fields(runs)).from(runs).where(eq(runs.id, wakeup.runId)).limit(1));
  if (!row || !isEnded(row.status) || !row.lastHeartbeatAt) return;
  if (Date.parse(row.lastHeartbeatAt) < Date.parse(wakeup.createdAt)) return;
  if (row.kind === "ops" || row.kind === "check") await closeOpsWatch(tx, row, now());
  else if (row.kind === "scoping" && row.status === "done" && row.watchId !== null) await closePublishedParent(tx, row.watchId, now());
}

// The active check run that a queued check run waits for. See activeCheckRun.
export type CheckWait = Run["waitsForCheck"];

const isQueuedCheck = (run: { kind: RunRow["kind"]; status: RunRow["status"] }) => run.kind === "check" && run.status === "queued";

// A run with the rows that toRun reads with it. usage: the sums of its usage rows. toRun gives null when queries is 0.
export type RunRead = { run: RunRow; stack: StackRow | null; version: VersionRef; settings: SettingsRef; usage: UsageTotals | null };

// The run with its last stack report, or with null when the run has no report, with the bundle and the number
// of its bundle version, with the team and the number of its settings version, and with the totals of its usage rows, or null when it has none.
// Only an ops run has a summary and a follow-up. An old row of another kind can have a summary: the API drops it.
// Run does not show turnWakeupId and turnRunner: only the change to running and the runner checks read them.
// Only a queued check run gets the wait, and not when the wait is the run itself: a claim can start the run between
// the two reads.
// The shape goes through StoredHandoffShape: a shape from before the thresholds gets its threshold keys. A shape that
// does not parse gives 500. The outcome goes through StoredHandoffOutcome: an outcome from before WT-921 gets rounds null.
// Run.handBack has no at: only the digest of the watch reads it.
// Run.chatBefore has only status and error: the two times of StoredChatBefore are for the change of status in the api.
export function toRun(
  { run: { turnWakeupId: _wakeup, turnRunner: _runner, stoppedBy: _by, stoppedVia: _via, handoffShape, handoffOutcome, handBack, chatBefore, ...rest }, stack, version, settings, usage }: RunRead,
  wait: CheckWait,
): Run {
  const row = {
    ...rest,
    handoffShape: handoffShape === null ? null : StoredHandoffShape.parse(handoffShape),
    handoffOutcome: handoffOutcome === null ? null : StoredHandoffOutcome.parse(handoffOutcome),
    handBack: handBack === null ? null : { reason: handBack.reason, gap: handBack.gap },
    chatBefore: chatBefore === null ? null : { status: chatBefore.status, error: chatBefore.error },
  };
  const kind = row.kind === "ops" ? row : { ...row, summary: null, opsFollowUp: null };
  const run = {
    ...kind,
    bundleVersion: version,
    settingsVersion: settings,
    waitsForCheck: isQueuedCheck(row) && wait?.runId !== row.id ? wait : null,
    usage: toUsage(usage),
  };
  if (!stack) return { ...run, stack: null };
  const { runId: _, ...report } = stack;
  return { ...run, stack: report satisfies RunStack };
}

// A check run is active: running, waiting or interrupted. A queued check run does not count. The check runs of a
// team share the one test watch of the team, so the claim skips a queued check run of the team while one of the team
// is active (ADR 0027, ADR 0033).
const activeCheck = and(eq(runs.kind, "check"), inArray(runs.status, active.filter((s) => s !== "queued")));

// The active check run of the team, other than exceptId, with the release of its checks, or null. The oldest one when
// there are more. The checks of a check run all have the release that started the run (startChecks).
export async function activeCheckRun(store: Reader, team: Team, exceptId?: string): Promise<CheckWait> {
  const row = await first(
    store
      .select({ runId: runs.id, watchId: runs.watchId, releaseId: releases.id, sha: releases.sha })
      .from(runs)
      .leftJoin(checks, eq(checks.checkRunId, runs.id))
      .leftJoin(releases, eq(releases.id, checks.releaseId))
      .where(and(activeCheck, ofTeam(team), exceptId ? ne(runs.id, exceptId) : undefined))
      .orderBy(asc(runs.createdAt), asc(runs.seq), asc(checks.seq))
      .limit(1),
  );
  if (!row) return null;
  // A check run is a run of a check watch.
  const { releaseId, sha, watchId, ...run } = row;
  return { ...run, watchId: watchId!, release: releaseId === null ? null : { id: releaseId, sha } };
}

// Throws 409 that names the active check run of the team when the run is another check run of the team: a check run
// does not start while another check run of its team is active, as in the claim (ADR 0027, ADR 0033). A check run is
// a run of a check watch.
export async function requireNoOtherCheckRun(store: Reader, run: RunRow): Promise<void> {
  if (run.kind !== "check" || run.watchId === null) return;
  const team = (await teamsOf(store, [run.watchId])).get(run.watchId);
  const check = team ? await activeCheckRun(store, team, run.id) : null;
  if (check) throw conflict(`another check run is active: ${check.runId}`);
}

// The team of each of the watches.
async function teamsOf(store: Reader, watchIds: string[]): Promise<Map<string, Team>> {
  if (watchIds.length === 0) return new Map();
  const rows = await store.select({ id: watches.id, team: watches.team }).from(watches).where(inArray(watches.id, watchIds));
  return new Map(rows.map((r) => [r.id, r.team]));
}

// The wait of a queued check run: the active check run of the team of its watch. Null for each other run.
async function checkWaitOf(store: Reader, row: RunRow): Promise<CheckWait> {
  if (!isQueuedCheck(row) || row.watchId === null) return null;
  const team = (await teamsOf(store, [row.watchId])).get(row.watchId);
  return team ? activeCheckRun(store, team) : null;
}

// The runs, each with its waitsForCheck. One read of the active check run for each team of a queued check run.
export async function toRuns(store: Reader, rows: RunRead[]): Promise<Run[]> {
  const queued = rows.filter((r) => isQueuedCheck(r.run) && r.run.watchId !== null);
  const teamOfWatch = await teamsOf(store, [...new Set(queued.map((r) => r.run.watchId!))]);
  const waits = new Map<Team, CheckWait>();
  for (const team of new Set(teamOfWatch.values())) waits.set(team, await activeCheckRun(store, team));
  return rows.map((r) => {
    const team = r.run.watchId === null ? undefined : teamOfWatch.get(r.run.watchId);
    return toRun(r, team === undefined ? null : (waits.get(team) ?? null));
  });
}

// The runner sends the stack report of a worktree to the newest run of the worktree, over all watches and chats
// (ADR 0010). An older run of the worktree keeps a stale report, so a run gives its report only while it is the newest
// run of its worktree (Run.stack). The newest run: the highest createdAt, then seq, as in the order of GET /runs.
// The check compares the worktree names (worktreeName), not the strings (WT-899).
const newer = alias(runs, "newer_runs");

// True when the run of the row has a worktree, and no run with the same worktree name is newer. The check is on each
// row, so the index runs_worktree_name_newest_idx finds the newer runs, and a read does not scan and sort all the runs.
const isNewestOfWorktree = (store: Reader) =>
  and(
    isNotNull(runs.worktree),
    notExists(
      store
        .select({ one: sql`1` })
        .from(newer)
        .where(and(eq(worktreeName(newer.worktree), worktreeName(runs.worktree)), sql`(${newer.createdAt}, ${newer.seq}) > (${runs.createdAt}, ${runs.seq})`)),
    ),
  );

// True when the run is the newest run of its worktree.
async function isNewestRun(store: Reader, row: RunRow): Promise<boolean> {
  if (row.worktree === null) return false;
  const newest = await first(
    store.select({ id: runs.id }).from(runs).where(and(eq(runs.id, row.id), isNewestOfWorktree(store))).limit(1),
  );
  return newest !== undefined;
}

// The runs, each with its last stack report when it is the newest run of its worktree, the bundle and number of its
// bundle version, the team and number of its settings version and the sums of its usage rows in the same row. One join for each, so the count of runs has no limit.
export const selectRuns = (store: Reader) => {
  const usage = runUsageSums(store);
  return store
    .select({
      run: fields(runs),
      stack: runStacks,
      version: { bundle: bundleVersions.bundle, number: bundleVersions.number },
      settings: { team: teamSettingsVersions.team, number: teamSettingsVersions.number },
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        costUsd: usage.costUsd,
        queries: usage.queries,
      },
    })
    .from(runs)
    .leftJoin(runStacks, and(eq(runStacks.runId, runs.id), isNewestOfWorktree(store)))
    .leftJoin(bundleVersions, eq(bundleVersions.id, runs.bundleVersionId))
    .leftJoin(teamSettingsVersions, eq(teamSettingsVersions.id, runs.settingsVersionId))
    .leftJoinLateral(usage, sql`true`);
};

export const withStack = async (store: Reader, row: RunRow): Promise<Run> =>
  toRun(
    {
      run: row,
      stack: (await isNewestRun(store, row))
        ? ((await first(store.select().from(runStacks).where(eq(runStacks.runId, row.id)).limit(1))) ?? null)
        : null,
      version: await versionRef(store, row.bundleVersionId),
      settings: await settingsRef(store, row.settingsVersionId),
      usage: await runUsageTotals(store, row.id),
    },
    await checkWaitOf(store, row),
  );

// Throws 409 when another active run exists for the issue, in the watch or in the chat. The store holds the rule:
// the indexes runs_active_issue_unique, runs_active_watch_unique and runs_active_chat_unique. A write that this check
// does not stop gets the same 409 from onError in app.ts. The check stays for its clear error.
export async function requireNoActiveRun(
  store: Reader,
  run: { watchId: string | null; chatId: string | null; issue: string | null },
  exceptId?: string,
) {
  const taken = (where: ReturnType<typeof eq>) =>
    first(
      store
        .select({ id: runs.id })
        .from(runs)
        .where(and(where, inArray(runs.status, active), exceptId ? ne(runs.id, exceptId) : undefined))
        .limit(1),
    );
  if (run.issue && (await taken(eq(runs.issue, run.issue)))) throw issueHasActiveRun(run.issue);
  const owner = ownerOf(run);
  if (await taken(byOwner(runs, owner))) throw owner.chatId !== null ? conflict("the chat has an active run") : watchHasActiveRun();
}

// The runs of the claimer: only ops runs for kind ops (the supervisor), else all the other runs (the runner).
// A run from before watches has no kind, and the runner claims it.
export const ofClaimer = (kind: "ops" | undefined) =>
  kind === "ops" ? eq(runs.kind, "ops") : sql`${runs.kind} is distinct from 'ops'`;

// The runs of the watches and of the chats of the team (ADR 0033, ADR 0038).
export const ofTeam = (team: Team) => ownedByTeam(runs, team);

// The active ops run of the team, other than exceptId, or undefined. At most one ops run of each team is active at a
// time (ADR 0017, ADR 0033). Each ops run has its own watch and no issue, so requireNoActiveRun does not see the other
// ops runs. Run it in the write that makes a run active, so a second write sees the run of the first.
export async function activeOpsRun(store: Reader, team: Team, exceptId?: string): Promise<Run | undefined> {
  const row = await first(
    selectRuns(store)
      .where(
        and(eq(runs.kind, "ops"), inArray(runs.status, active), ofTeam(team), exceptId ? ne(runs.id, exceptId) : undefined),
      )
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
  return row && toRun(row, null);
}

const badKind = (error: string) => new HttpError(400, { error, issues: [{ path: "kind", message: error }] });

// "an answer run", "a merge run": the kind with its article, for the messages of a 400.
const aRun = (kind: StartKind) => `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} run`;

// Throws 400 on kind when the run does not fit the watch. An ops watch takes no other run (ADR 0017). A check watch
// takes no other run (ADR 0024). Each other run needs a watch with an issue. StartKind has no chat: a chat run goes
// only in a chat (ADR 0038).
export async function requireRunFits(store: Store, watch: Watch, kind: StartKind) {
  if (await isOps(store, watch.id)) throw badKind(`an ops watch takes no other run, not ${aRun(kind)}`);
  if (await isCheck(store, watch.id)) throw badKind(`a check watch takes no other run, not ${aRun(kind)}`);
  if (watch.issue === null) throw badKind(`${aRun(kind)} needs a watch with an issue`);
}

// Queues a run in the watch. The run takes the issue of the watch. A done watch gets no run. branch: the branch of the
// run, for the first run of a watch with a branch (CreateWatch).
export async function insertRun(
  store: Store,
  watch: Watch,
  kind: StartKind,
  prompt: string,
  { baseSha = null, branch = null, fromSighting }: { baseSha?: string | null; branch?: string | null; fromSighting: boolean },
): Promise<Run> {
  requireNotDone(watch);
  await requireRunFits(store, watch, kind);
  const run = { watchId: watch.id, chatId: null, issue: watch.issue };
  await requireNoActiveRun(store, run);
  const at = now();
  const [row] = await store
    .insert(runs)
    .values({ id: randomUUID(), ...run, kind, prompt, baseSha, branch, fromSighting, status: "queued", createdAt: at, updatedAt: at, statusAt: at })
    .returning(fields(runs));
  // A new run has no stack report, no bundle version, no settings version and no usage row.
  return toRun({ run: row!, stack: null, version: null, settings: null, usage: null }, null);
}

// Stops the run with the error: the run fails and gets stoppedAt, the lock against each write that makes it active
// again. Each pending wakeup of the run that starts a turn gets an ack with delivered false: no agent got it. A
// chat-reply message goes to a later run of the watch, but a Fix here message that waits is withdrawn
// (withdrawWaitingFixes). The wakeup of a turn that the agent started has an ack from the runner already, so the stop
// does not change it. The runner gets a run-stopped wakeup. The stop clears heldBy and heldByPaths: only a queued run is held.
// by: who stopped it: the user or the overseer (POST /runs/:id/stop, POST /runs/:id/cancel), or watchtower
// (endWatchesOf). Each stop has one. The stop closes the open exchange with commits null: the runner of a running
// turn sends them later (PUT /runs/:id/exchange-commits). An interrupted run has no turn of a runner: the stop clears
// turnRunner, so that no runner sends the commits.
export async function stopRun(tx: Store, run: RunRow, error: string, by: { actor: Actor; via: Via }): Promise<RunRow> {
  const at = now();
  const turn = run.status === "interrupted" ? { turnRunner: null } : {};
  const [row] = await tx
    .update(runs)
    .set({ status: "failed", error, stoppedAt: at, stoppedBy: by.actor, stoppedVia: by.via, turnWakeupId: null, forcedAt: null, heldBy: [], heldByPaths: [], updatedAt: at, statusAt: at, ...turn })
    .where(eq(runs.id, run.id))
    .returning(fields(runs));
  const exchangeHead = await endTurn(tx, run.id, "failed", at, { stopped: true });
  const acked = await tx
    .update(wakeups)
    .set({ ackedAt: at, delivered: false })
    .where(and(eq(wakeups.runId, run.id), isNull(wakeups.ackedAt), notInArray(wakeups.reason, keptOnStop)))
    .returning(fields(wakeups));
  for (const wakeup of acked) if (wakeup.reason === "chat-reply") await giveBackMessage(tx, wakeup, wakeup.refId);
  await withdrawWaitingFixes(tx, row!);
  await addWakeup(tx, { reason: "run-stopped", runId: run.id, refId: run.id });
  await endOpsWatch(tx, run, row!);
  return withHead(row!, exchangeHead);
}
