import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, exists, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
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
  RUN_TURN_OF_OTHER_RUNNER,
  STOPPED_BY_OVERSEER,
  STOPPED_BY_USER,
  UpdateRun,
  CreateUsage,
  WAKEUP_NOT_PENDING,
  type Activity,
  type Exchange,
  type ExchangeLabel,
  type Message,
  type ReplyRound,
  type RunDocument,
  type UsageTotals,
  PutRelease,
  type Release,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, questions, runStacks, runs, teamSettingsVersions, wakeups, watches } from "../db/schema.ts";
import { conflict, HttpError, now, readBody, teamQuery, validate } from "../http.ts";
import { requireRowTeam } from "../row-team.ts";
import {
  active,
  activeCheckRun,
  activeOpsRun,
  endOpsWatch,
  insertRun,
  isEnded,
  ofClaimer,
  ofTeam,
  requireNoActiveRun,
  requireNotStopped,
  requireRun,
  requireRunFits,
  type RunRow,
  selectRuns,
  stopRun,
  toRuns,
  withHead,
  withStack,
} from "../store/runs.ts";
import { writerOf } from "../writer.ts";
import { ACTIVITY_RETENTION_DAYS, insertActivity, listRunActivity } from "./activity.ts";
import { findBundleVersion } from "./bundles.ts";
import { requireChat, requireChatOpen } from "./chats.ts";
import { withdrawWaitingFixes } from "../store/extractions.ts";
import { insertMessage, wakeForWaitingMessages } from "./messages.ts";
import { ownerOf, requireWatchRun } from "./owner.ts";
import { finishRelease } from "./releases.ts";
import { addReplyRound } from "./reply-rounds.ts";
import { listRunDocuments, putRunDocument } from "./run-documents.ts";
import { insertUsage, runUsageTotals } from "./usage.ts";
import { dropPutBackExchange, fillExchangeHead, listExchanges, putStoppedCommits } from "./exchanges.ts";
import { listLabels } from "./labels.ts";
import { endTurn, startClaimTurn, startTurn } from "./turns.ts";
import { addWakeup } from "./wakeups.ts";
import { closePublishedParent, issueOf, requireDevStatus, requireNotDone, requireOpenIssue, requireWatch } from "../store/watches.ts";

// The settings version with this id, or undefined.
const findSettingsVersion = (store: Reader, id: string) =>
  first(store.select({ id: teamSettingsVersions.id }).from(teamSettingsVersions).where(eq(teamSettingsVersions.id, id)).limit(1));

// The condition of the update of a run on the status before: a change to running needs a run that is not
// running, and a change to waiting needs a run that is running.
const turnGate = (status: RunRow["status"] | undefined) =>
  status === "running" ? ne(runs.status, "running") : status === "waiting" ? eq(runs.status, "running") : undefined;

// Throws 409 RUN_TURN_OF_OTHER_RUNNER when the call carries a runner and the turn of the run is of another
// runner: a late end or interrupt of a turn that the api gave to another runner since then (WT-589). An
// interrupted run has no turn, so a call with a runner also gets 409: the heartbeat check interrupted the turn
// of the caller, and the runner-restarted wakeup stays pending. A call with no runner gets no check. A run with
// no runner of its turn gets only the check of the interrupted run.
function requireTurnRunner(run: RunRow, runner: string | undefined) {
  if (runner === undefined) return;
  if (run.status === "interrupted" || (run.turnRunner !== null && run.turnRunner !== runner)) throw conflict(RUN_TURN_OF_OTHER_RUNNER);
}

// The statuses of a run that the user can stop.
const stoppable: ReadonlySet<RunRow["status"]> = new Set(["running", "waiting", "interrupted"]);

// The statuses that end a turn. A change to one of them with a runner checks the runner of the turn.
const turnEnds: ReadonlySet<RunRow["status"]> = new Set(["waiting", "done", "failed"]);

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

// The wakeup is a wakeup of the run that no runner acked.
const isPending = async (store: Reader, runId: string, wakeupId: string) =>
  !!(await first(
    store
      .select({ id: wakeups.id })
      .from(wakeups)
      .where(and(eq(wakeups.id, wakeupId), eq(wakeups.runId, runId), isNull(wakeups.ackedAt)))
      .limit(1),
  ));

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
        // Run.handBack has the gate of handedBack, for each kind of run.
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
        const at = now();
        const other = handBack === undefined ? given : { ...given, handBack: { ...handBack, at } };
        const set = run.kind === "ops" ? { ...other, summary, opsFollowUp } : other;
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
