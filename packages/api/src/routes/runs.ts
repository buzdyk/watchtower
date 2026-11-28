import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  ActivityListQuery,
  CANCELED_BY_OVERSEER,
  CANCELED_BY_USER,
  ClaimQuery,
  CreateActivity,
  CreateAgentMessage,
  CreateReplyRound,
  CreateRun,
  DEV_RUN_DONE_NEEDS_PR,
  HANDOFF_SHAPE_IS_SET,
  HANDOFF_SHAPE_NOT_SET,
  INTERRUPT_LIMIT,
  InterruptRun,
  NOT_A_HANDOFF_RUN,
  PutRunDocument,
  PutExchangeCommits,
  PutRunStack,
  Run,
  RunListQuery,
  RUN_IS_NOT_RUNNING,
  RUN_IS_RUNNING,
  RUN_IS_STOPPED,
  RUN_TURN_OF_OTHER_RUNNER,
  STOPPED_BY_OVERSEER,
  STOPPED_BY_USER,
  StoredHandoffOutcome,
  StoredHandoffShape,
  UpdateRun,
  CreateUsage,
  WAKEUP_NOT_PENDING,
  type Activity,
  type Actor,
  type Exchange,
  type ExchangeLabel,
  type Message,
  type ReplyRound,
  type RunDocument,
  type RunStack,
  type StartKind,
  type Team,
  type UsageTotals,
  type Via,
  type WakeupReason,
  type Watch,
  PutRelease,
  type Release,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import {
  activeRunStatuses,
  bundleVersions,
  chats,
  checks,
  fields,
  questions,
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
import { conflict, HttpError, issueHasActiveRun, notFound, now, readBody, teamQuery, validate, watchHasActiveRun } from "../http.ts";
import { requireRowTeam } from "../row-team.ts";
import { writerOf } from "../writer.ts";
import { ACTIVITY_RETENTION_DAYS, insertActivity, listRunActivity } from "./activity.ts";
import { findBundleVersion } from "./bundles.ts";
import { endChecks } from "./checks.ts";
import { requireChat, requireChatOpen } from "./chats.ts";
import { withdrawWaitingFixes } from "./extractions.ts";
import { giveBackMessage, insertMessage, wakeForWaitingMessages } from "./messages.ts";
import { byOwner, ownedByTeam, ownerOf, requireWatchRun } from "./owner.ts";
import { failRunningRelease, finishRelease } from "./releases.ts";
import { addReplyRound } from "./reply-rounds.ts";
import { clearDrain } from "./runner.ts";
import { listRunDocuments, putRunDocument } from "./run-documents.ts";
import { insertUsage, runUsageSums, runUsageTotals, toUsage } from "./usage.ts";
import { dropPutBackExchange, fillExchangeHead, listExchanges, putStoppedCommits } from "./exchanges.ts";
import { listLabels } from "./labels.ts";
import { endTurn, startClaimTurn, startTurn } from "./turns.ts";
import { addWakeup } from "./wakeups.ts";
import {
  closeIfNoBlocker,
  closePublishedParent,
  isCheck,
  isOps,
  issueOf,
  requireDevStatus,
  requireNotDone,
  requireOpenIssue,
  requireWatch,
} from "./watches.ts";

// The statuses of an active run. See activeRunStatuses.
export const active = activeRunStatuses;

type RunRow = Row<typeof runs>;

// The row with the exchangeHead that an exchange write set (exchanges.ts). undefined: the write did not change it.
const withHead = (row: RunRow, exchangeHead: string | null | undefined): RunRow => (exchangeHead === undefined ? row : { ...row, exchangeHead });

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

// The settings version with this id, or undefined.
const findSettingsVersion = (store: Reader, id: string) =>
  first(store.select({ id: teamSettingsVersions.id }).from(teamSettingsVersions).where(eq(teamSettingsVersions.id, id)).limit(1));

// The condition of the update of a run on the status before: a change to running needs a run that is not
// running, and a change to waiting needs a run that is running.
const turnGate = (status: RunRow["status"] | undefined) =>
  status === "running" ? ne(runs.status, "running") : status === "waiting" ? eq(runs.status, "running") : undefined;

export const isEnded = (status: RunRow["status"]) => status === "done" || status === "failed";

// Throws 409 RUN_TURN_OF_OTHER_RUNNER when the call carries a runner and the turn of the run is of another
// runner: a late end or interrupt of a turn that the api gave to another runner since then (WT-589). An
// interrupted run has no turn, so a call with a runner also gets 409: the heartbeat check interrupted the turn
// of the caller, and the runner-restarted wakeup stays pending. A call with no runner gets no check. A run with
// no runner of its turn gets only the check of the interrupted run.
function requireTurnRunner(run: RunRow, runner: string | undefined) {
  if (runner === undefined) return;
  if (run.status === "interrupted" || (run.turnRunner !== null && run.turnRunner !== runner)) throw conflict(RUN_TURN_OF_OTHER_RUNNER);
}

// Throws 409 RUN_IS_STOPPED when the user stopped the run: the stop is the lock against each write that makes
// the run active again (WT-667).
export function requireNotStopped(run: { stoppedAt: string | null }) {
  if (run.stoppedAt) throw conflict(RUN_IS_STOPPED);
}

// The statuses of a run that the user can stop.
const stoppable: ReadonlySet<RunRow["status"]> = new Set(["running", "waiting", "interrupted"]);

// The wakeups that a stop keeps pending: they start no agent turn. The runner files the extraction, and the send
// of the replies ends with its own ack.
const keptOnStop: WakeupReason[] = ["file-extraction", "send-replies"];

// The statuses that end a turn. A change to one of them with a runner checks the runner of the turn.
const turnEnds: ReadonlySet<RunRow["status"]> = new Set(["waiting", "done", "failed"]);

// An ops run and a check run end their watch in the write that ends the run. A done watch keeps its doneAt. An
// interrupted ops run keeps its watch open. Only a change from an active status to done or failed ends the watch:
// a write to an ended run does not end a watch that the user opened again (WT-556).
// A check run first gives its running checks to the user (ADR 0024). A release ops run first fails its running
// release (ADR 0023). The checks of Mark done (doneBlocker) also apply: when a check fails, for example when a user
// message waits, the watch stays open, and the end of the next turn ends it. An ops run also clears the drain record
// that names it (WT-818).
async function endOpsWatch(tx: Store, before: RunRow, row: RunRow) {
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

// A failed run reads no answer, so each open question of the run gets an answer from watchtower with no wakeup, as at
// Close of a chat. Else the questions stay open and block Mark done (WT-704).
async function closeRunQuestions(tx: Store, runId: string, answerText: string, at: string) {
  await tx
    .update(questions)
    .set({ status: "answered", answerText, answeredBy: "watchtower", answeredAt: at })
    .where(and(eq(questions.runId, runId), eq(questions.status, "open")));
}

// A scoping run that ends done closes its watch when its draft is published with a child (closePublishedParent).
// The publish usually completes the draft after the end of the run: then /drafts/:root/publish/done closes it.
async function endParentWatch(tx: Store, before: RunRow, row: RunRow) {
  if (row.kind !== "scoping" || row.watchId === null || isEnded(before.status) || row.status !== "done") return;
  await closePublishedParent(tx, row.watchId, row.updatedAt);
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

// A check run is active: running, waiting or interrupted. A queued check run does not count. The check runs
// share the one test watch, so the claim skips a queued check run while one is active (ADR 0027).
const activeCheck = and(eq(runs.kind, "check"), inArray(runs.status, active.filter((s) => s !== "queued")));

// The active check run, other than exceptId, with the release of its checks, or null. The oldest one when there are
// more. The checks of a check run all have the release that started the run (startChecks).
export async function activeCheckRun(store: Reader, exceptId?: string): Promise<CheckWait> {
  const row = await first(
    store
      .select({ runId: runs.id, watchId: runs.watchId, releaseId: releases.id, sha: releases.sha })
      .from(runs)
      .leftJoin(checks, eq(checks.checkRunId, runs.id))
      .leftJoin(releases, eq(releases.id, checks.releaseId))
      .where(and(activeCheck, exceptId ? ne(runs.id, exceptId) : undefined))
      .orderBy(asc(runs.createdAt), asc(runs.seq), asc(checks.seq))
      .limit(1),
  );
  if (!row) return null;
  // A check run is a run of a check watch.
  const { releaseId, sha, watchId, ...run } = row;
  return { ...run, watchId: watchId!, release: releaseId === null ? null : { id: releaseId, sha } };
}

// The runs, each with its waitsForCheck. One read of the active check run, and only when a row is a queued check run.
export async function toRuns(store: Reader, rows: RunRead[]): Promise<Run[]> {
  const wait = rows.some((r) => isQueuedCheck(r.run)) ? await activeCheckRun(store) : null;
  return rows.map((r) => toRun(r, wait));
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
    isQueuedCheck(row) ? await activeCheckRun(store) : null,
  );

// The wakeup is a wakeup of the run that no runner acked.
const isPending = async (store: Reader, runId: string, wakeupId: string) =>
  !!(await first(
    store
      .select({ id: wakeups.id })
      .from(wakeups)
      .where(and(eq(wakeups.id, wakeupId), eq(wakeups.runId, runId), isNull(wakeups.ackedAt)))
      .limit(1),
  ));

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

// The runner-restarted wakeups of the run since its last other wakeup. A file-extraction, a scoping-complete
// and a send-replies wakeup start no agent turn, so they do not count. A usage-limit wakeup is not a stop of the
// runner: it does not count, and it does not start the count again. A drained wakeup is a stop at a safe point of the
// agent: the same. A waiting run runs again only on an answer or a chat message, and each of them makes a
// wakeup, so a wait also starts the count again.
async function interruptsInARow(store: Reader, runId: string): Promise<number> {
  const reasons = await store
    .select({ reason: wakeups.reason })
    .from(wakeups)
    .where(
      and(eq(wakeups.runId, runId), notInArray(wakeups.reason, ["file-extraction", "scoping-complete", "send-replies", "usage-limit", "drained"])),
    )
    .orderBy(desc(wakeups.createdAt), desc(wakeups.seq));
  const other = reasons.findIndex((w) => w.reason !== "runner-restarted");
  return other === -1 ? reasons.length : other;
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

export type RunRouteOptions = {
  // The API lists an activity row for this many days, and deletes it after that.
  activityRetentionDays?: number;
};

export function runRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: RunRouteOptions = {}) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateRun);
      // The checks of a done watch and of the kind come first, as in startRun. A dev run needs an issue in
      // DEV_STATUSES, and a scoping run an issue that is not closed in the store.
      const row = await db.write(async (tx) => {
        // A team token queues a run only on a watch of its team (docs/team-tokens.md).
        await requireRowTeam(c, tx, "watch", input.watchId);
        const watch = await requireWatch(tx, input.watchId);
        requireNotDone(watch);
        await requireRunFits(tx, watch, input.kind);
        if (input.kind === "dev") await requireDevStatus(tx, issueOf(watch));
        if (input.kind === "scoping") await requireOpenIssue(tx, issueOf(watch));
        return insertRun(tx, watch, input.kind, input.prompt, { baseSha: input.baseSha, fromSighting: false });
      });
      return c.json(row satisfies Run, 201);
    })
    // The runs, newest first. With an issue: each run on the issue, and each run whose watch is on the issue. With
    // a team: only the runs of the watches of the team.
    .get("/", async (c) => {
      const { issue, status, team } = validate(RunListQuery, teamQuery(c));
      const onIssue = (key: string) =>
        or(
          eq(runs.issue, key),
          exists(
            db
              .select({ id: watches.id })
              .from(watches)
              .where(and(eq(watches.id, runs.watchId), eq(watches.issue, key))),
          ),
        );
      const rows = await selectRuns(db)
        .where(and(issue ? onIssue(issue) : undefined, status ? eq(runs.status, status) : undefined, team ? ofTeam(team) : undefined))
        .orderBy(desc(runs.createdAt), desc(runs.seq));
      return c.json((await toRuns(db, rows)) satisfies Run[]);
    })
    // The write lock comes before the select of the oldest queued run, so two claims never get the same run.
    // The WHERE also checks that the run is still queued, as a second check on the claim. A held run waits for
    // its blockers: the claim skips it until the runner clears heldBy. A run held for an overlap of paths waits for the
    // open work that changes its paths: the claim skips it until the runner clears heldByPaths, apart from a forced run
    // (ADR 0042), and the claim of a forced run clears it. A queued check run waits while another
    // check run is running, waiting or interrupted: the check runs share the one test watch (ADR 0027). The claim
    // gives the turn to the runner of the query. Only a run of a watch of the team of the query (ADR 0033). The claim
    // clears the bundle version and the settings version of an earlier turn: the runner of the turn sets the versions
    // that it loads with a write of bundleVersionId and settingsVersionId alone (ADR 0034, ADR 0036). The forced runs
    // go first, the oldest force first, then the other runs, the oldest first. forced: only a forced run, for the forced
    // slot of the runner. chat: only a chat run (ADR 0038), which takes no slot of the runner. Without chat, the claim
    // gives no chat run. skipDev: no dev run that is not forced, while the team is at its limit of open PRs.
    .post("/claim", async (c) => {
      const { kind, runner = null, team, forced, chat, skipDev } = validate(ClaimQuery, teamQuery(c));
      const run = await db.write(async (tx) => {
        const at = now();
        const checkBusy = await activeCheckRun(tx);
        const oldest = await first(
          tx
            .select({ id: runs.id, statusAt: runs.statusAt })
            .from(runs)
            .where(
              and(
                eq(runs.status, "queued"),
                sql`${runs.heldBy} = '[]'::jsonb`,
                or(sql`${runs.heldByPaths} = '[]'::jsonb`, isNotNull(runs.forcedAt)),
                ofClaimer(kind),
                ofTeam(team),
                checkBusy ? sql`${runs.kind} is distinct from 'check'` : undefined,
                forced ? isNotNull(runs.forcedAt) : undefined,
                chat ? eq(runs.kind, "chat") : sql`${runs.kind} is distinct from 'chat'`,
                skipDev ? sql`(${runs.kind} is distinct from 'dev' or ${runs.forcedAt} is not null)` : undefined,
              ),
            )
            .orderBy(sql`${runs.forcedAt} asc nulls last`, asc(runs.createdAt), asc(runs.seq))
            .limit(1),
        );
        if (!oldest) return undefined;
        const [row] = await tx
          .update(runs)
          .set({ status: "running", claimedAt: at, updatedAt: at, statusAt: at, turnWakeupId: null, turnRunner: runner, bundleVersionId: null, settingsVersionId: null, heldByPaths: [] })
          .where(and(eq(runs.id, oldest.id), eq(runs.status, "queued")))
          .returning(fields(runs));
        if (!row) return undefined;
        // startClaimTurn reads the statusAt from before the claim: a later turn with no cut wakeup waits from the time the
        // run went back to the queue.
        const exchangeHead = await startClaimTurn(tx, { ...row, statusAt: oldest.statusAt }, at);
        return withStack(tx, withHead(row, exchangeHead));
      });
      if (!run) return c.body(null, 204);
      return c.json(run satisfies Run);
    })
    .get("/:id", async (c) => c.json((await withStack(db, await requireRun(db, c.req.param("id")))) satisfies Run))
    .patch("/:id", async (c) => {
      const input = await readBody(c, UpdateRun);
      const run = await db.write(async (tx): Promise<Run> => {
        const run = await requireRun(tx, c.req.param("id"));
        // A change of status or error of a stopped run gets 409 before the runner check: a late end of the turn
        // that the user stopped does not overwrite the stop. A write with neither, for example of sdkSessionId,
        // goes on.
        if (input.status || input.error !== undefined) requireNotStopped(run);
        if (input.bundleVersionId && !(await findBundleVersion(tx, input.bundleVersionId))) {
          throw new HttpError(400, { error: `bundle version ${input.bundleVersionId} not found` });
        }
        if (input.settingsVersionId && !(await findSettingsVersion(tx, input.settingsVersionId))) {
          throw new HttpError(400, { error: `settings version ${input.settingsVersionId} not found` });
        }
        // bundleVersionId or settingsVersionId without a status (ADR 0034, ADR 0036): the turn that a claim started has
        // no change to running, so the runner of the turn sets the versions that it loaded with this write. Only on a
        // running run, and only from the runner of its turn, so that another runner does not change the versions of
        // the turn.
        if ((input.bundleVersionId !== undefined || input.settingsVersionId !== undefined) && input.status === undefined) {
          if (run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
          requireTurnRunner(run, input.runner);
        }
        if (input.status && turnEnds.has(input.status)) requireTurnRunner(run, input.runner);
        // A done of a dev run with no runner needs the PR of the run after the write. The runner keeps the checks of its
        // end (ADR 0028): a PR, a hand back, or a document with no branch work. A write with no runner also does not
        // clear the PR of a done dev run. A done dev run that the runner ended with no PR keeps the other writes.
        const prUrl = input.prUrl !== undefined ? input.prUrl : run.prUrl;
        const status = input.status ?? run.status;
        if (
          status === "done" &&
          run.kind === "dev" &&
          input.runner === undefined &&
          prUrl === null &&
          (input.status === "done" || run.prUrl !== null)
        ) {
          throw conflict(DEV_RUN_DONE_NEEDS_PR);
        }
        // Only a running handoff run takes a shape, from the runner of the turn (ADR 0031). The check comes
        // before the early return of a waiting run, so that a waiting run does not drop the shape with 200. The
        // same shape again is a retry. The compare ignores the key order, because jsonb can change it. Another
        // shape replaces the stored shape only while the run has no Agent SDK session: the agent did not run on the
        // stored shape, and the claim picks again when the stored shape is from before HEAD.
        if (input.handoffShape !== undefined) {
          if (run.kind !== "handoff") throw conflict(NOT_A_HANDOFF_RUN);
          requireNotStopped(run);
          if (run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
          requireTurnRunner(run, input.runner);
          if (run.handoffShape !== null && run.sdkSessionId !== null && !isDeepStrictEqual(run.handoffShape, input.handoffShape)) {
            throw conflict(HANDOFF_SHAPE_IS_SET);
          }
        }
        // The outcome of a handoff run (ADR 0031) has the same gate as the shape. A second write replaces it. Its nulls
        // follow the shape: the slice counts exist only in a full review (not in light or skim), and a shot-only count only
        // in a shots proof.
        if (input.handoffOutcome !== undefined) {
          if (run.kind !== "handoff") throw conflict(NOT_A_HANDOFF_RUN);
          const shape = input.handoffShape ?? run.handoffShape;
          if (shape === null) throw conflict(HANDOFF_SHAPE_NOT_SET);
          requireNotStopped(run);
          if (run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
          requireTurnRunner(run, input.runner);
          const outcome = input.handoffOutcome;
          const sliceSet = outcome.sliceBlocking !== null && outcome.sliceNonBlocking !== null;
          const sliceNull = outcome.sliceBlocking === null && outcome.sliceNonBlocking === null;
          if (shape.review === "full" && !sliceSet) {
            throw new HttpError(400, { error: "a full review gives sliceBlocking and sliceNonBlocking" });
          }
          if (shape.review !== "full" && !sliceNull) {
            throw new HttpError(400, { error: `a ${shape.review} review has no slice grill: sliceBlocking and sliceNonBlocking are null` });
          }
          if (shape.proof === "output" && outcome.shotOnlyDefects !== null) {
            throw new HttpError(400, { error: "an output proof takes no shot: shotOnlyDefects is null" });
          }
        }
        // Only a handoff run hands back with its PR (ADR 0039), and only the runner of its turn writes the flag: a late
        // write of a turn that another runner took gets 409. hand_back writes it alone, on the running run, and the
        // end of the turn writes it again with the status.
        if (input.handedBack !== undefined) {
          if (run.kind !== "handoff") throw conflict(NOT_A_HANDOFF_RUN);
          if (input.status === undefined && run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
          requireTurnRunner(run, input.runner);
        }
        // The hand_back of a handoff run or a dev run (Run.handBack) has the same gate as handedBack, for each kind.
        if (input.handBack !== undefined) {
          if (input.status === undefined && run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
          requireTurnRunner(run, input.runner);
        }
        const { wakeupId, runner = null } = input;
        // The change to running with a wakeup is the lock of the turn of that wakeup: a runner that read the
        // wakeup before another runner ended its turn gets 409. The global write lock (ADR 0014) keeps the
        // wakeup pending until the write ends.
        if (wakeupId !== undefined && !(await isPending(tx, run.id, wakeupId))) throw conflict(WAKEUP_NOT_PENDING);
        // A retry of a change to running whose response was lost: the turn of the wakeup and of the runner has
        // the lock. The run stays as it is, and the heartbeat is now, so the heartbeat check does not find the
        // turn stale. Another runner that read the same wakeup before the ack of the turn is not a retry.
        const retry = wakeupId !== undefined && run.turnWakeupId === wakeupId && runner !== null && run.turnRunner === runner;
        if (input.status === "running" && run.status === "running" && retry) {
          const [row] = await tx.update(runs).set({ lastHeartbeatAt: now() }).where(eq(runs.id, run.id)).returning(fields(runs));
          return withStack(tx, row!);
        }
        // A run has one agent turn at a time: the change to running is the lock of the turn.
        if (input.status === "running" && run.status === "running") throw conflict(RUN_IS_RUNNING);
        // Only a running run becomes waiting. A late change of a turn that another runner interrupted, or of a
        // run that ended, does not make the run active again. A waiting run stays waiting with no write and no
        // change event: the client sends a change again after a timeout, and the first change can be in the
        // store. The other keys of the body do not change the run.
        if (input.status === "waiting" && run.status === "waiting") return withStack(tx, run);
        if (input.status === "waiting" && run.status !== "running") throw conflict(RUN_IS_NOT_RUNNING);
        if (input.status && active.includes(input.status)) {
          // A done or failed run that becomes active again, for example on a chat message or an answer,
          // is work in the watch or the chat again. A closed chat gets no turn, as a done watch.
          if (run.watchId !== null) {
            const watch = await requireWatch(tx, run.watchId);
            requireNotDone(watch);
            await requireNoActiveRun(tx, run, run.id);
            // An ops run also stays inactive while another ops run of its team is active: 409 that names that run.
            const busy = run.kind === "ops" ? await activeOpsRun(tx, watch.team, run.id) : undefined;
            if (busy) throw conflict(`another ops run is active: ${busy.id}`);
          } else {
            requireChatOpen(await requireChat(tx, run.chatId!));
            await requireNoActiveRun(tx, run, run.id);
          }
        }
        // A check run does not start while another check run is active, as in the claim (ADR 0027): 409 that
        // names that run. A change to waiting or interrupted comes only from running, so only running needs it.
        if (input.status === "running" && run.kind === "check") {
          const check = await activeCheckRun(tx, run.id);
          if (check) throw conflict(`another check run is active: ${check.runId}`);
        }
        // The change to running also sets the heartbeat. A waiting run keeps the heartbeat of its last turn,
        // and the heartbeat check of another runner must not find the new turn stale before its first beat.
        // It also sets chatBefore for the new turn, null when the input has none, so that the status of an
        // earlier chat turn does not stay. Only a change to running sets chatBefore. The change to running also
        // sets bundleVersionId and settingsVersionId, null when the input has none.
        // Only an ops run has a summary and a follow-up. The API drops them on the other kinds, as it drops each key
        // that it does not know.
        const {
          chatBefore = null,
          bundleVersionId,
          settingsVersionId,
          summary,
          opsFollowUp,
          wakeupId: _wakeup,
          wakeupIds,
          runner: _runner,
          closeQuestions,
          head,
          commits,
          putBack,
          activityPartial,
          handBack,
          ...given
        } = input;
        const other = handBack === undefined ? given : { ...given, handBack: { ...handBack, at: now() } };
        const set = run.kind === "ops" ? { ...other, summary, opsFollowUp } : other;
        const at = now();
        // A chat turn that ends in the status of chatBefore does not change the status for the user: the end of the
        // turn sets statusAt back to the time before the turn. The change to running keeps that time in chatBefore. A
        // restart turn of an interrupted chat turn keeps the time of the chat turn.
        const kept =
          chatBefore === null
            ? undefined
            : run.status === chatBefore.status
              ? run.statusAt
              : run.status === "interrupted" && run.chatBefore?.status === chatBefore.status
                ? run.chatBefore.statusAt
                : undefined;
        const stored = chatBefore && { status: chatBefore.status, error: chatBefore.error, turnAt: at, ...(kept && { statusAt: kept }) };
        const turn =
          input.status === "running"
            ? { lastHeartbeatAt: at, chatBefore: stored, bundleVersionId: bundleVersionId ?? null, settingsVersionId: settingsVersionId ?? null }
            : {
                ...(bundleVersionId !== undefined ? { bundleVersionId } : {}),
                ...(settingsVersionId !== undefined ? { settingsVersionId } : {}),
              };
        // A change of status here sets turnWakeupId: that of a change to running, else null. A change to running
        // sets turnRunner, also without a wakeup, and a change to queued clears it. A change to waiting, done or
        // failed keeps turnRunner, so that a late end of an earlier turn of another runner gets 409.
        const turnWakeup =
          input.status === "running"
            ? { turnWakeupId: wakeupId ?? null, turnRunner: runner }
            : input.status === "queued"
              ? { turnWakeupId: null, turnRunner: null }
              : input.status
                ? { turnWakeupId: null }
                : {};
        // Only a queued run is held. A run that goes back to the queue waits for a new claim. The end of the run ends
        // its force (Run.forcedAt).
        const queue =
          input.status === "queued" ? { claimedAt: null } : input.status ? { heldBy: [], heldByPaths: [], ...(isEnded(input.status) ? { forcedAt: null } : {}) } : {};
        // The hold check of the runner reads the queue before it writes heldBy. A run that left the queue since
        // then is not held: the write of heldBy alone does not change it. A status other than queued clears heldBy,
        // also when the body sends one. The same applies to heldByPaths.
        const { heldBy, heldByPaths, ...rest } = set;
        const change = (input.status ?? run.status) === "queued" ? set : rest;
        // turnAt equal to statusAt: the status is still the running of the chat turn. After a claim, an interrupt or
        // another change of status, chatBefore is of an earlier turn, and the change of status gets the time of the write.
        const before = run.chatBefore?.turnAt === run.statusAt ? run.chatBefore : null;
        const back = before !== null && input.status === before.status ? before.statusAt : undefined;
        const statusAt = input.status && input.status !== run.status ? { statusAt: back ?? at } : {};
        const [row] = await tx
          .update(runs)
          .set({ ...queue, ...change, ...turn, ...turnWakeup, ...statusAt, updatedAt: at })
          .where(and(eq(runs.id, run.id), turnGate(input.status)))
          .returning(fields(runs));
        // The global write lock of db.write (ADR 0014) runs the writes one after the other on any pool
        // size, so the read checks above stop a second change to running and a change to waiting of a run that
        // is not running. The WHERE is a second protection.
        if (!row) throw conflict(input.status === "waiting" ? RUN_IS_NOT_RUNNING : RUN_IS_RUNNING);
        // The questions close before the end of the exchange, so that a closed question does not make its end question.
        if (closeQuestions !== undefined) await closeRunQuestions(tx, run.id, closeQuestions, at);
        // A put back drops the exchange that the change to running opened, before the end of the turn: the end then
        // closes no exchange. The API ignores activityPartial with putBack.
        const dropped = putBack ? await dropPutBackExchange(tx, run) : undefined;
        const partial = activityPartial === true && !putBack;
        // The retry of a change to running returned above, so it starts no second turn. back: a chat turn ended in the
        // status of its chatBefore, so its exchange ends as a reply. The batch of the turn: the wakeups that it delivers,
        // wakeupId first.
        const ended =
          input.status === "running"
            ? await startTurn(tx, run, at, wakeupIds ?? (wakeupId !== undefined ? [wakeupId] : []), chatBefore !== null, head)
            : input.status
              ? await endTurn(tx, run.id, input.status, at, { commits, kept: back !== undefined, partial })
              : head !== undefined
                ? await fillExchangeHead(tx, row, head)
                : undefined;
        // The end writes after the drop: it can close the exchange that the drop reopened.
        const exchangeHead = ended !== undefined ? ended : dropped;
        // The agent of the run has its first Agent SDK session: it can resume. Each user message of the
        // watch that waits then gets a chat-reply wakeup for the run. The wakeups come before the end of an
        // ops watch, so that its checks of Mark done see them and the watch stays open.
        if (!run.sdkSessionId && row.sdkSessionId) await wakeForWaitingMessages(tx, row);
        // The run ended with no session, for example a setup step of the claim failed: no agent reads a Fix here
        // message that waits.
        if (isEnded(row.status) && !row.sdkSessionId) await withdrawWaitingFixes(tx, row);
        await endOpsWatch(tx, run, row);
        await endParentWatch(tx, run, row);
        return withStack(tx, withHead(row, exchangeHead));
      });
      return c.json(run satisfies Run);
    })
    // The runner stopped before the turn of the run ended. The run is interrupted and gets a wakeup, so a
    // poll resumes it, or it fails after INTERRUPT_LIMIT interrupts in a row, so that a run that stops the
    // runner each time does not loop. The failed run closes its open questions (closeRunQuestions).
    // With resumeAt, the turn ended at a Claude usage limit: the wakeup is usage-limit, due at resumeAt, and the
    // limit does not count it. With drained, the agent stopped the turn at a safe point for a drain (drain_stop): the
    // wakeup is drained, and the limit does not count it. With a runner, 409 RUN_TURN_OF_OTHER_RUNNER when the turn is
    // of another runner. A stopped run gets 409 RUN_IS_STOPPED before the other checks, as in PATCH: the runner of the
    // turn then knows the stop, and sends the commits of the exchange with PUT.
    .post("/:id/interrupt", async (c) => {
      const { reason, resumeAt, runner, drained, commits, putBack, activityPartial } = await readBody(c, InterruptRun);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        requireNotStopped(run);
        if (run.status !== "running") throw conflict(`only a running run can be interrupted; the run is ${run.status}`);
        requireTurnRunner(run, runner);
        // A put back drops the exchange that the change to running opened, as in PATCH. An exchange that the turn
        // continued stays open. The API ignores activityPartial with putBack.
        const dropped = putBack ? await dropPutBackExchange(tx, run) : undefined;
        const partial = activityPartial === true && !putBack;
        if (!resumeAt && !drained && (await interruptsInARow(tx, run.id)) >= INTERRUPT_LIMIT) {
          const error = `Interrupted ${INTERRUPT_LIMIT} times in a row.`;
          const at = now();
          const [row] = await tx
            .update(runs)
            .set({ status: "failed", error, forcedAt: null, updatedAt: at, statusAt: at })
            .where(eq(runs.id, run.id))
            .returning(fields(runs));
          const ended = await endTurn(tx, run.id, "failed", at, { stopped: true, commits, partial });
          const exchangeHead = ended !== undefined ? ended : dropped;
          // The open questions close in the same write, before the checks of Mark done of an ops watch.
          await closeRunQuestions(tx, run.id, `The run failed: ${error} No run reads this answer.`, at);
          if (!row!.sdkSessionId) await withdrawWaitingFixes(tx, row!);
          await endOpsWatch(tx, run, row!);
          return withStack(tx, withHead(row!, exchangeHead));
        }
        const wakeup = resumeAt
          ? { reason: "usage-limit" as const, dueAt: resumeAt }
          : drained
            ? { reason: "drained" as const }
            : { reason: "runner-restarted" as const };
        await addWakeup(tx, { ...wakeup, runId: run.id, refId: run.id });
        const at = now();
        const [row] = await tx
          .update(runs)
          .set({ status: "interrupted", error: reason, updatedAt: at, statusAt: at })
          .where(eq(runs.id, run.id))
          .returning(fields(runs));
        await endTurn(tx, run.id, "interrupted", at, { partial });
        return withStack(tx, withHead(row!, dropped));
      });
      return c.json(row satisfies Run);
    })
    // The user or the overseer (writerOf) stops the run. The error is STOPPED_BY_OVERSEER for a stop of the overseer,
    // else STOPPED_BY_USER. stoppedAt is the lock: no later change of status, heartbeat or wakeup makes the run
    // active again. Each wakeup that the stop acks gets delivered false: no agent got it. A chat-reply message
    // goes to a later run of the watch. An ops run is the supervisor's: no stop. While a publish of the draft of the
    // run waits for the runner (a scoping-complete wakeup of the run), the stop gets 409: an ack of that wakeup
    // would end the publish while the runner does its steps.
    .post("/:id/stop", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot be stopped");
        if (!stoppable.has(run.status)) {
          throw conflict(`only a running, waiting or interrupted run can be stopped; the run is ${run.status}`);
        }
        const publish = await first(
          tx
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(and(eq(wakeups.runId, run.id), eq(wakeups.reason, "scoping-complete"), isNull(wakeups.ackedAt)))
            .limit(1),
        );
        if (publish) throw conflict("a publish of the draft waits for the runner");
        const writer = writerOf(c);
        const error = writer.actor === "overseer" ? STOPPED_BY_OVERSEER : STOPPED_BY_USER;
        return withStack(tx, await stopRun(tx, run, error, writer));
      });
      return c.json(row satisfies Run);
    })
    // A cancel is a stop before the claim (stopRun). The global write lock (ADR 0014) orders it after a claim that came
    // first: the run is then running, and the cancel gets 409. An ops run is the supervisor's: no cancel, as no stop.
    .post("/:id/cancel", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot be canceled");
        if (run.status !== "queued") throw conflict(`only a queued run can be canceled; the run is ${run.status}`);
        const writer = writerOf(c);
        const error = writer.actor === "overseer" ? CANCELED_BY_OVERSEER : CANCELED_BY_USER;
        return withStack(tx, await stopRun(tx, run, error, writer));
      });
      return c.json(row satisfies Run);
    })
    // The user starts a queued run now, past max_runs (WT-817): the run gets forcedAt, and the runner gives it a free
    // slot or its one forced slot. The force holds until the run ends. A forced run keeps its first forcedAt, so a second
    // press does not move it back in the order of the forced runs. An ops run is the supervisor's: no start now.
    .post("/:id/start-now", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.kind === "ops") throw conflict("an ops run cannot start now");
        if (run.status !== "queued") throw conflict(`only a queued run can start now; the run is ${run.status}`);
        if (run.forcedAt !== null) return withStack(tx, run);
        const at = now();
        const [row] = await tx.update(runs).set({ forcedAt: at, updatedAt: at }).where(eq(runs.id, run.id)).returning(fields(runs));
        return withStack(tx, row!);
      });
      return c.json(row satisfies Run);
    })
    .post("/:id/heartbeat", async (c) => {
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        requireNotStopped(run);
        const [row] = await tx
          .update(runs)
          .set({ lastHeartbeatAt: now() })
          .where(eq(runs.id, run.id))
          .returning(fields(runs));
        return withStack(tx, row!);
      });
      return c.json(row satisfies Run);
    })
    // The runner reports the stack of the worktree of the run (ADR 0010). The report replaces the last one.
    // The route takes a run id, never a project name. A run without a worktree has no stack: 409.
    .put("/:id/stack", async (c) => {
      const input = await readBody(c, PutRunStack);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (!run.worktree) throw conflict("the run has no worktree");
        const report = { ...input, reportedAt: now() };
        await tx
          .insert(runStacks)
          .values({ runId: run.id, ...report })
          .onConflictDoUpdate({ target: runStacks.runId, set: report });
        return withStack(tx, run);
      });
      return c.json(row satisfies Run);
    })
    // Record a Linear document that the run created or updated. See putRunDocument.
    .put("/:id/documents/:documentId", async (c) => {
      const input = await readBody(c, PutRunDocument);
      const row = await db.write((tx) => putRunDocument(tx, c.req.param("id"), c.req.param("documentId"), input));
      return c.json(row satisfies RunDocument);
    })
    .get("/:id/documents", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listRunDocuments(db, run.id)) satisfies RunDocument[]);
    })
    // The text of the agent goes into the messages of the watch or the chat of the run.
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateAgentMessage);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        const { text, subagent, note } = input;
        return insertMessage(tx, { ...ownerOf(run), author: "agent", runId: run.id, text, subagent, note });
      });
      return c.json(row satisfies Message, 201);
    })
    // The supervisor reports the end of the release of a release ops run (ADR 0023).
    .put("/:id/release", async (c) => {
      const input = await readBody(c, PutRelease);
      const release = await db.write((tx) => finishRelease(tx, c.req.param("id"), input));
      return c.json(release satisfies Release);
    })
    // The draft replies of an answer run.
    .post("/:id/reply-rounds", async (c) => {
      const input = await readBody(c, CreateReplyRound);
      const round = await db.write(async (tx) =>
        addReplyRound(tx, requireWatchRun(await requireRun(tx, c.req.param("id")), "reply round"), input),
      );
      return c.json(round satisfies ReplyRound, 201);
    })
    // The runner records what the agent of the run does. A run in each status takes it: the runner can
    // send the last activity of a turn after the run ended.
    .post("/:id/activity", async (c) => {
      const input = await readBody(c, CreateActivity);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        return insertActivity(tx, run.id, input, activityRetentionDays);
      });
      return c.json(row satisfies Activity, 201);
    })
    // The runner records the usage of each Agent SDK query of the run. A run in each status takes it: the usage is a
    // fact of the query. The same key again is a retry: 200, and no new row.
    .post("/:id/usage", async (c) => {
      const input = await readBody(c, CreateUsage);
      const { added, usage } = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        const added = await insertUsage(tx, run.id, input);
        return { added, usage: await runUsageTotals(tx, run.id) };
      });
      // The run has the key, so it has a row.
      return c.json(usage! satisfies UsageTotals, added ? 201 : 200);
    })
    .get("/:id/activity", async (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listRunActivity(db, run.id, limit, activityRetentionDays)) satisfies Activity[]);
    })
    // The closed exchanges of the run, by seq. The open exchange of a turn that runs is not in the list.
    .get("/:id/exchanges", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listExchanges(db, run.id)) satisfies Exchange[]);
    })
    // The labels of the exchanges of the run, by createdAt.
    .get("/:id/labels", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listLabels(db, run.id)) satisfies ExchangeLabel[]);
    })
    // The runner of a stopped turn sends the commits of the exchange that the stop closed (putStoppedCommits). 409
    // RUN_TURN_OF_OTHER_RUNNER when the turn of the run is not of the runner, also when the stop cleared it.
    .put("/:id/exchange-commits", async (c) => {
      const { runner, commits } = await readBody(c, PutExchangeCommits);
      const exchange = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.stoppedAt === null) throw conflict("the run is not stopped");
        if (run.turnRunner !== runner) throw conflict(RUN_TURN_OF_OTHER_RUNNER);
        return putStoppedCommits(tx, run, commits);
      });
      return c.json(exchange satisfies Exchange);
    });
}
