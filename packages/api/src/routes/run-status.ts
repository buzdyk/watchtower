import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, isNull, ne, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  DEV_RUN_DONE_NEEDS_PR,
  HANDOFF_SHAPE_IS_SET,
  HANDOFF_SHAPE_NOT_SET,
  INTERRUPT_LIMIT,
  InterruptRun,
  NOT_A_HANDOFF_RUN,
  Run,
  RUN_IS_NOT_RUNNING,
  RUN_IS_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
  UpdateRun,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, questions, runs, teamSettingsVersions, wakeups } from "../db/schema.ts";
import { conflict, HttpError, now, readBody } from "../http.ts";
import {
  active,
  activeCheckRun,
  activeOpsRun,
  endOpsWatch,
  isEnded,
  requireNoActiveRun,
  requireNotStopped,
  requireRun,
  type RunRow,
  withHead,
  withStack,
} from "../store/runs.ts";
import { closePublishedParent, requireNotDone, requireWatch } from "../store/watches.ts";
import { findBundleVersion } from "./bundles.ts";
import { requireChat, requireChatOpen } from "./chats.ts";
import { dropPutBackExchange, fillExchangeHead } from "./exchanges.ts";
import { withdrawWaitingFixes } from "../store/extractions.ts";
import { wakeForWaitingMessages } from "./messages.ts";
import { endTurn, startTurn } from "./turns.ts";
import { addWakeup } from "./wakeups.ts";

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

// The status writes of a run: the change of status and of the other keys of the run, the interrupt of a turn, and
// the heartbeat. runRoutes mounts them.
export function runStatusRoutes(db: Api) {
  return new Hono()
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
    });
}
