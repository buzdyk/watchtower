import {
  ApiRequestError,
  type Client,
  isClosed,
  type Question,
  type Run,
  RUN_IS_RUNNING,
  RUN_IS_STOPPED,
  STOPPED_BY_USER,
  UnreadableRunError,
  type Wakeup,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { abortable } from "./abort.ts";
import type { Acks } from "./acks.ts";
import { answerComment } from "./activity.ts";
import { NO_TURN, type Outcome, STOPPED } from "./agent-turn.ts";
import type { createClaim } from "./claim.ts";
import { isStopped, message, rawKind } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import { LinearLastingError, type LinearPort, LinearWorkspaceError } from "./linear.ts";
import { type Notes, ownerMessages, ownerState } from "./notes.ts";
import type { KillResult, ProcessPort } from "./processes.ts";
import { answersPrompt, chatReplyPrompt, resumePrompt } from "./prompts.ts";
import { masked } from "./run-env.ts";
import type { Slots } from "./slots.ts";
import type { Turns } from "./turns.ts";
import type { createWakeupActions } from "./wakeup-actions.ts";
import type { TeamClient } from "./team.ts";
import { waited } from "./waited.ts";

const NO_HEARTBEAT = "No heartbeat. The runner stopped without a clean shutdown.";
// The missed heartbeats after which a running run that no runner process runs is interrupted.
const STALE_BEATS = 3;

// The wakeups whose turn completes a turn that was cut: a stop of the runner, a usage limit, or a stop of the agent at
// a safe point for a drain.
const CUT = new Set<string>(["runner-restarted", "usage-limit", "drained"]);
// The wakeups of an answer of the user. A review-disputed wakeup is not in the set: it is a verdict of the reviewer
// run, so its block gets no "Your answer waits" note.
const ANSWERED = new Set<string>(["question-answered", "review-answered"]);
// A wakeup whose resume throws the same error GIVE_UP_THROWS times, over at least GIVE_UP_MS from the first throw,
// gets no more resumes.
const GIVE_UP_THROWS = 5;
const GIVE_UP_MS = 10 * 60_000;
// The kinds of run that need an open issue at each resume. A check, chat or ops run has no issue, and the runner
// starts no review run.
const ISSUE_KINDS = new Set<string>(["scoping", "dev", "handoff", "merge", "answer"]);

// The block of an answer or chat-reply wakeup whose change to running got a 409. owner and issue: the id of the watch
// or the chat, and the issue of the run. While a running run has the same watch or the same issue, each change to running
// gets a 409. seen: the count of runs changes at the start of the resume, or null when serve read no stream then.
// noted: the messages of the watch have the note of the wakeup.
type Block = { owner: string; issue: string | null; seen: number | null; noted: boolean };

// The id of the watch or the chat of the run (ADR 0038). The ids are UUIDs, so a watch and a chat never share one.
const ownerKey = (r: { watchId: string | null; chatId: string | null }) => (r.watchId ?? r.chatId)!;

// A handoff run with a shape loads the bundle version that it recorded on each resume (ADR 0031, ADR 0034). The change
// to running sends that version again, as the api clears a version that the change does not send: a turn that fails
// before it records its version keeps the version for the next resume. Each other run loads the current version.
const pinsVersion = (r: Run) => r.kind === "handoff" && !!r.handoffShape && r.bundleVersionId !== null;

// The log line of the stop of a run by the user.
export function haltLine(runId: string, { killed, left }: KillResult): string {
  if (left.length > 0) {
    return `stop run ${runId}: processes of the run are left after the kills: ${left.join(", ")}. The next poll tries again.`;
  }
  return `stop run ${runId}: the user stopped the run. The runner killed ${killed.length} processes of the run.`;
}

// The poll of the pending wakeups: the resume of a run with its lock and its blocks, the wakeups with no turn, the
// acks of the delivered wakeups, the interrupt of the stale runs, and the stop of a run by the user.
export function createPoll({
  client,
  linear,
  github,
  root,
  runner,
  env,
  pollMs,
  heartbeatMs,
  processes,
  slots,
  turns,
  actions,
  acks,
  notes,
  claiming,
  liveWorktree,
  inFetchQueue,
  diskHeld,
  leaseGone,
  runnerStopped,
  runsSeen,
  wake,
  now,
  log,
}: {
  client: TeamClient;
  linear: LinearPort;
  github: GitHubPort;
  // The primary checkout.
  root: string;
  // The ID of this runner process.
  runner: string;
  env: NodeJS.ProcessEnv;
  pollMs: number;
  heartbeatMs: number;
  processes: ProcessPort;
  slots: Slots;
  turns: Turns;
  actions: Pick<ReturnType<typeof createWakeupActions>, "sendReplies" | "publish" | "file" | "prune" | "withChangedIssues">;
  acks: Acks;
  notes: Notes;
  claiming: Pick<
    ReturnType<typeof createClaim>,
    "readPause" | "usagePaused" | "readDrain" | "drained" | "skipUnreadable" | "unfailed" | "devRunResumed" | "devRunEnded"
  >;
  // The worktree of the run, made again when the sweep removed it.
  // signal: the stop of the run. The call rejects after make worktree exits. made: true when make worktree made it again.
  liveWorktree: (r: Run, worktree: string, signal?: AbortSignal) => Promise<{ path: string; made: boolean }>;
  // Runs the task in the queue of the fetches and pushes of the runner. An abort of the signal while the task waits
  // rejects at once, and the task does not start.
  inFetchQueue: <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  // True when a disk has less free space than the limit.
  diskHeld: () => Promise<boolean>;
  // True after the abort deadline of the lease, or after a lost lease.
  leaseGone: () => boolean;
  // True after stop().
  runnerStopped: () => boolean;
  // The count of the "runs" changes of the stream of serve, or null when serve reads no stream now.
  runsSeen: () => number | null;
  // Starts a tick of serve at once.
  wake: () => void;
  now: () => number;
  log: (message: string) => void;
}) {
  // The answer and chat-reply wakeups whose run cannot run now, by wakeup ID: the run is running, or another
  // run is active. The runner logged them. A poll skips such a wakeup until the block can be gone. See stillBlocked.
  const blocked = new Map<string, Block>();
  // IDs of the answer wakeups whose run has an open question. The runner logged them.
  const answersWait = new Set<string>();
  // From the ID of the first wakeup of a turn to the run that resume read before the change to running. A lost
  // response leaves the run running, so a retry reads the run as running: the entry gives it the read of the
  // first try. A success or a 409 of the change clears the entry, and so does a poll that does not list it.
  const readBefore = new Map<string, Run>();
  // IDs of the wakeups whose resume could not read the live issue of the run. The runner logged them. A read that
  // succeeds clears the entry, and so does a poll that does not list it.
  const issueUnread = new Set<string>();
  // Run ID to the stop in progress of the run: the abort and the kills (halt). A second stop of the run shares it.
  const halting = new Map<string, Promise<KillResult>>();
  // Wakeup ID to the work on its run-stopped wakeup. One at a time for each wakeup.
  const stopping = new Map<string, Promise<void>>();
  // IDs of the pending wakeups that wait for a free slot. The runner logged them.
  const slotWaits = new Set<string>();
  // Wakeup ID to true when its run is forced (Run.forcedAt), from one read of the run while no slot of maxRuns was free.
  // Only a queued run gets the force, and the end of the run clears it, so the answer holds while the wakeup is pending.
  const forcedRuns = new Map<string, boolean>();
  // Run ID to the kind of the run (Run.kind), from one read of the run. The kind of a run does not change, so the entry
  // holds while a wakeup of the run is pending.
  const runKinds = new Map<string, Run["kind"]>();
  // IDs of the pending wakeups whose poll could not read the kind of the run. The runner logged them. A read that
  // succeeds clears the entry, and so does a poll that does not list it.
  const kindUnread = new Set<string>();
  // Run IDs of the resume turns of the chat runs. Their end frees no slot of maxRuns.
  const chatResumes = new Set<string>();
  // Run IDs of the resumes that changed the run to running, so that the turn of the agent started. The end of the
  // resume reads and clears the entry.
  const turnStarted = new Set<string>();
  // From the ID of a wakeup whose resume started no turn or threw, to the end time of that resume. at: the end
  // time. skipped: a poll skipped the wakeup. See resumeEnded.
  const resumeSkips = new Map<string, { at: number; skipped: boolean }>();
  // From the ID of a wakeup whose resume threw, to the series of its throws with the same error. error: the message of
  // the error. count: the throws of the series. since: the end time of the first throw. givingUp: the next poll gives up
  // the wakeup. See resumeEnded and giveUp.
  const throwSeries = new Map<string, { error: string; count: number; since: number; givingUp: boolean }>();
  // IDs of the chat-reply wakeups that their resume gave up and acked. A poll that read the pending list before the
  // ack skips them, and a poll that does not list them clears the entry. The end of the resume gets no skip.
  const givenUp = new Set<string>();
  // From the ID of a chat-reply wakeup whose change to running succeeded, to the run that its first such resume read
  // before the change. A throw after the change leaves the run running with no turn, so a give-up of the wakeup that
  // reads the run as running puts it back to that status and error (putBack). A later resume does not replace the
  // entry. A give-up, or a resume that starts the turn and does not throw, clears it, and so does a poll that does not
  // list it.
  const chatRunning = new Map<string, Run>();
  // From the ID of a chat-reply wakeup whose resume found its message gone, to the error of that resume. When the ack of
  // that give-up fails long enough, the series give-up posts this note, not the note of a message that waits. A give-up
  // clears the entry, and so does a poll that does not list it.
  const messageGone = new Map<string, string>();
  // IDs of the wakeups whose resume ended at the 409 that blocked them. The end of the resume reads and clears the
  // entry. An entry in blocked from an earlier resume does not count: see resumeEnded.
  const blockEnds = new Set<string>();

  // Gives a run that this runner set running, with no turn, the status and the error of read. PATCH cannot set
  // interrupted, so an interrupted run is interrupted again, as at a stop before the turn. Both calls carry this
  // runner: 409 when another runner resumed the run. putBack: the API drops the exchange that the change to running
  // opened, so the next turn of the input opens it again.
  async function putBack(read: Run): Promise<void> {
    if (read.status === "waiting" || read.status === "failed" || read.status === "done") {
      await client.runs.update(read.id, { status: read.status, error: read.error, runner: runner, putBack: true });
    } else {
      await client.runs.interrupt(read.id, read.error ?? STOPPED, { runner: runner, putBack: true });
    }
  }

  // Resumes the run of the wakeup with its Agent SDK session ID. A done or failed run runs again: the same run, not
  // a new one. The resume has its own controller of the run (slots.runStop): a stop of the run by the user ends the
  // setup of the turn and the turn, and the resume then writes no status.
  async function resume(wakeup: Wakeup): Promise<Outcome> {
    const runStop = slots.runStop(wakeup.runId);
    try {
      return await resumeRun(wakeup, runStop.signal);
    } catch (err) {
      // 409 RUN_IS_STOPPED on a write before the turn, for example the change to queued or failed of a run with no
      // session: the user stopped the run, and the api acked its wakeups.
      if (!runStop.signal.aborted && !isStopped(err)) throw err;
      log(`run ${wakeup.runId}: the user stopped the run before its turn. The runner starts no turn.`);
      return "failed";
    } finally {
      slots.dropRunStop(wakeup.runId, runStop);
    }
  }

  async function resumeRun(wakeup: Wakeup, signal: AbortSignal): Promise<Outcome> {
    const step = <T>(promise: Promise<T>) => abortable(promise, signal);
    // Before each read of the run: a change of the runs after it lets a later poll try the wakeup again.
    const seen = runsSeen();
    // One turn gets each pending answer of the run. The poll starts it only when the run has no open
    // question, so no answer to a question of this turn comes later. A delivered answer is in an earlier turn.
    // A restart, usage-limit or drained turn also gets the pending answers: the poll starts it first, and an answer
    // can come while the run is running with no turn, for example when the change to waiting failed.
    let wakeups = [wakeup];
    let answered: Wakeup[] = [];
    if (wakeup.reason === "question-answered" || CUT.has(wakeup.reason)) {
      answered = (await client.wakeups.pending()).filter(
        (w) => w.runId === wakeup.runId && w.reason === "question-answered" && !acks.has(w.id),
      );
      // Each read of the resume can answer after the abort deadline of the lease. Then the resume writes nothing: the
      // wakeup stays pending, and another runner can hold the lease.
      if (leaseGone()) return "waiting";
    }
    if (wakeup.reason === "question-answered") wakeups = answered.some((w) => w.id === wakeup.id) ? answered : [wakeup];
    let found: Run;
    try {
      found = await client.runs.get(wakeup.runId);
    } catch (err) {
      // No turn and no ack: the wakeup waits for a runner that can read the run.
      if (!(err instanceof UnreadableRunError)) throw err;
      claiming.skipUnreadable("resume", err, wakeup.runId);
      return "waiting";
    }
    if (leaseGone()) return "waiting";
    // A retry of a change to running whose response was lost: the status, the error and chatBefore are
    // those before the change, which wrote them. Each check below and the turn then read them as a first try.
    const prior = readBefore.get(wakeups[0]!.id);
    const retried = prior !== undefined && found.status === "running";
    const read = retried ? { ...found, status: prior.status, error: prior.error, chatBefore: prior.chatBefore } : found;
    // A run from before the kind was stored: a dev run has a branch.
    const r = { ...read, kind: read.kind ?? (read.branch ? "dev" : "scoping") } satisfies Run;
    // A resumed dev run counts as an open PR until the end of the resume.
    claiming.devRunResumed(r);
    // Only an interrupted run has a turn to resume. A run of a second stop, before the ack of the first
    // wakeup, has two runner-restarted wakeups: the first resumes it, and the second ends here. A run that
    // is running again has a turn in progress, or the heartbeat check interrupts it.
    if (CUT.has(wakeup.reason) && r.status !== "interrupted") {
      await client.wakeups.ack(wakeup.id);
      return "done";
    }
    if (!r.sdkSessionId) {
      // The run has no Agent SDK session ID. A chat message does not change its status or its error, and
      // the runner gives it back: it waits for a run with a session.
      if (wakeup.reason === "chat-reply") {
        await client.wakeups.ack(wakeup.id, { delivered: false });
        return "failed";
      }
      // A restart, a drain or a usage limit cut the run before its agent started (WT-869). The run goes back to the
      // queue with its ID, its watch and its force, and a claim starts its first turn. The update comes before the
      // ack: when the ack fails, the next poll finds the run not interrupted and acks the wakeup. INTERRUPT_LIMIT
      // still fails a run that each restart cuts.
      if (CUT.has(wakeup.reason)) {
        await client.runs.update(r.id, { status: "queued", error: null });
        for (const w of wakeups) await client.wakeups.ack(w.id);
        log(`run ${r.id}: ${wakeup.reason} cut the run before its agent started. The run goes back to the queue, and a claim starts its first turn.`);
        return "done";
      }
      // The update comes before the ack. When the update fails, the wakeup stays pending, and the next poll
      // tries again: an interrupted run with no wakeup blocks its watch.
      await client.runs.update(r.id, { status: "failed", error: "No Agent SDK session to resume." });
      for (const w of wakeups) await client.wakeups.ack(w.id);
      return "failed";
    }
    // The claim reads the live issue only for the first turn. A wakeup can come after a close of the issue in
    // Linear, so a run of ISSUE_KINDS reads it again before each turn.
    if (r.issue !== null && ISSUE_KINDS.has(r.kind)) {
      // The cause of a refusal of the wakeup, for the log of a running run, the note of a chat message and the
      // error of a failed run. Undefined when the issue is open.
      let refusal: { cause: string; note: string; error: string } | undefined;
      try {
        const issue = await linear.getIssue(r.issue);
        issueUnread.delete(wakeup.id);
        if (isClosed(issue)) {
          const status = issue.status || "closed";
          refusal = {
            cause: `${issue.key} is ${status}`,
            note: `${issue.key} is ${status} in Linear.`,
            error: `${issue.key} is ${status}. A ${r.kind} run needs an open issue.`,
          };
        }
      } catch (err) {
        // A lasting error of the issue, for example an issue that Linear purged from the trash or that the token
        // cannot read any more, never ends: the runner refuses the wakeup, as for a closed issue (WT-702). For another
        // error, no turn and no ack: a later poll tries the wakeup again, with no time limit, so that a Linear outage
        // does not fail healthy runs. A bad token or a usage limit (LinearWorkspaceError) is lasting, but it is a fault
        // of the whole runner, not of the issue, so it also waits. One log line for each wakeup, not one for each poll.
        if (!(err instanceof LinearLastingError) || err instanceof LinearWorkspaceError) {
          if (!issueUnread.has(wakeup.id)) {
            issueUnread.add(wakeup.id);
            // The log line goes on after the message, so the message has no sentence mark at its end.
            const cause = message(err).replace(/[.!?]$/, "");
            log(`resume ${r.id}: read ${r.issue} in Linear: ${cause}. A later poll tries ${wakeup.reason} ${wakeup.refId} again.`);
          }
          return "waiting";
        }
        issueUnread.delete(wakeup.id);
        const text = message(err);
        refusal = {
          // The log line goes on after the cause, so the cause has no sentence mark at its end.
          cause: text.replace(/[.!?]$/, ""),
          note: text,
          error: `${/[.!?]$/.test(text) ? text : `${text}.`} A ${r.kind} run needs an issue that the runner can read.`,
        };
      }
      // The read can last up to the Linear timeout, so the lease can lapse during it. Then the runner writes nothing, as before the
      // change to running below: the wakeup stays pending.
      if (leaseGone()) return "waiting";
      if (refusal) {
        // The run has a turn of another wakeup, or the heartbeat check interrupts it. As after a 409 RUN_IS_RUNNING
        // below, nothing is written or acked, and a later resume reads the issue again. A retry after a lost response
        // has the status of its first read. It gets here only when that read was also running.
        if (r.status === "running") {
          for (const w of wakeups) {
            const block = blocked.get(w.id);
            blocked.set(w.id, { owner: ownerKey(r), issue: r.issue, seen, noted: block?.noted ?? false });
            if (block) continue;
            log(`${w.reason} ${w.refId}: ${refusal.cause}, and run ${r.id} is running. The runner reads the issue again when it stops running.`);
          }
          return "waiting";
        }
        // The run keeps its status and its error. The agent does not read the message, and the note tells the user.
        // The ack is a refusal: the api decides where the message goes (WT-701).
        if (wakeup.reason === "chat-reply") {
          // A retry after a lost response: the change to running of the first try applied. The run gets its status
          // and its error back, as at a stop before the turn.
          if (retried) await putBack(r);
          // After the writes: when a write fails, the next poll still has the read of the first try.
          readBefore.delete(wakeups[0]!.id);
          for (const w of wakeups) blocked.delete(w.id);
          await client.wakeups.ack(wakeup.id, { delivered: false, refused: true });
          await notes.postNote(r.id, `Your message did not reach the agent: ${refusal.note}`);
          return "failed";
        }
        // The update comes before the acks, as for a run with no session. On a retry after a lost response, the
        // update also ends the running status of the first try. The same write answers each open question of the
        // run, with no wakeup: the failed run reads no answer, and an open question would block Mark done (WT-704).
        const closeQuestions = `${/[.!?]$/.test(refusal.note) ? refusal.note : `${refusal.note}.`} No run reads this answer.`;
        await client.runs.update(r.id, { status: "failed", error: refusal.error, closeQuestions });
        readBefore.delete(wakeups[0]!.id);
        for (const w of wakeups) blocked.delete(w.id);
        for (const w of wakeups) await client.wakeups.ack(w.id);
        return "failed";
      }
    }
    // A chat message to a run that waits for an answer: after the turn, the run waits for the answer
    // again. A waiting run can have an answer whose wakeup is not done yet. An interrupted run can have an
    // open question: the runner can stop after the status update and before the ack.
    // A scoping run on an issue waits for the publish of its draft, not for an answer: its turn
    // leaves it waiting anyway.
    const draftRun = r.kind === "scoping" && r.issue !== null;
    // A review-answered or review-disputed turn on a waiting run also leaves the run waiting, as a chat turn does.
    // A question-answered turn needs no check: the poll starts it only when the run has no open question.
    const review = wakeup.reason === "review-answered" || wakeup.reason === "review-disputed";
    const between = wakeup.reason === "chat-reply" || CUT.has(wakeup.reason) || review;
    const asked = between && (await client.questions.list({ runId: r.id, status: "open" })).length > 0;
    // The status and the error of the run before the chat turn. The change to running of a chat turn keeps
    // them on the run, so a restart, usage-limit or drained turn after a stop, a crash, a usage limit or a drain in
    // that turn runs as the chat turn, and ends as the chat turn would have ended. A review turn keeps only a waiting
    // status, so its restart turn also leaves the run waiting.
    const before =
      wakeup.reason === "chat-reply" && (r.status === "done" || r.status === "failed" || r.status === "waiting")
        ? { status: r.status, error: r.error }
        : review && r.status === "waiting"
          ? { status: r.status, error: r.error }
          : CUT.has(wakeup.reason)
            ? (r.chatBefore ?? undefined)
            : undefined;
    // A review turn is not a chat turn. The restart turn of a review turn on a waiting run reads chatBefore, so it
    // is a chat turn. This has no effect: keepWaiting is true, and turn() returns at the keepWaiting branch, or goes
    // on to the end of the draft of a scoping run, before it reads chat. After a hand back, missingPr does not run,
    // and the note of a chat turn that did not start needs a done or failed status.
    const chat = wakeup.reason === "chat-reply" || (CUT.has(wakeup.reason) && before !== undefined);
    const keepWaiting = between && (before?.status === "waiting" || asked);
    // A waiting run without an open question waits for an answer whose wakeup is not done yet, or for the
    // publish of its draft.
    const questionOpen = asked || (keepWaiting && !draftRun);
    let prompt: string;
    // The message of the user at the end of the prompt of a chat-reply turn. The turn gives a /<name> of a skill its
    // name in the plugin.
    let userMessage: string | undefined;
    if (wakeup.reason === "chat-reply") {
      const text = (await ownerMessages(client, r)).find((m) => m.id === wakeup.refId)?.text;
      // The read succeeded, so a later resume finds no message either. The runner gives the wakeup up at once, so that
      // the later wakeups of the run go on (WT-707). The run keeps its status and its error, as for a closed issue.
      if (text === undefined) {
        const error = `No message ${wakeup.refId} in ${r.chatId !== null ? `chat ${r.chatId}` : `watch ${r.watchId}`}.`;
        messageGone.set(wakeup.id, error);
        // A run that an earlier resume set running, with no turn, gets its status and its error from before that resume.
        // A read of running before that resume gives no status to put back: putBack would interrupt the run.
        const saved = chatRunning.get(wakeup.id) ?? (retried ? r : undefined);
        const back = saved?.status === "running" ? undefined : saved;
        if (back && found.status === "running") await putBack(back);
        chatRunning.delete(wakeup.id);
        readBefore.delete(wakeups[0]!.id);
        blocked.delete(wakeup.id);
        await client.wakeups.ack(wakeup.id, { delivered: false });
        givenUp.add(wakeup.id);
        messageGone.delete(wakeup.id);
        log(`${wakeup.reason} ${wakeup.refId}: ${error} The runner gives the wakeup up.`);
        await notes.postNote(r.id, `Your message did not reach the agent: ${error}`);
        return "failed";
      }
      prompt = chatReplyPrompt(text, questionOpen, r.chatId !== null ? "chat" : "watch");
      userMessage = text.trim();
    } else if (wakeup.reason === "question-answered") {
      prompt = answersPrompt(await batchQuestions(r.id, wakeups));
    } else {
      prompt = await resumePrompt(client, wakeup, questionOpen, r.error);
      // A run with another open question waits for that answer too: its answer turn gets all the answers. A
      // restart turn that leaves the run waiting, for example of a chat turn on a waiting run, keeps the answers
      // pending too: the answer turn after it gets them.
      if (CUT.has(wakeup.reason) && !keepWaiting && answered.length > 0) {
        wakeups = [wakeup, ...answered];
        prompt = [prompt, answersPrompt(await batchQuestions(r.id, answered))].join("\n\n");
      }
    }
    // After the abort deadline of the lease, or after a renew in the work of the tick gave lost, the runner starts
    // no turn, as the claim does: the wakeup stays pending. A poll that began before the deadline gets here.
    if (leaseGone()) return "waiting";
    // The run runs again for the turn, so the page shows the agent at work. The change to running is the lock of the
    // turn: the runner sends it also for a run that it read as running, and starts the turn only when the change
    // succeeds. It carries the first wakeup of the batch, the batch (for the input of the exchange), this runner and
    // chatBefore of the turn (a change without it clears it). 409: the run is running, the wakeup is not pending, the
    // watch is done or another run is active. A retry of this runner after a lost response gets the run as it is.
    readBefore.set(wakeups[0]!.id, r);
    // The HEAD of the worktree, for an exchange that the turn opens. The API keeps the HEAD of an exchange that the turn
    // continues, and gives it in exchangeHead. A worktree that the sweep removed has none.
    const head = r.worktree ? await github.exchangeHead({ cwd: r.worktree }) : null;
    let exchangeHead: string | null = null;
    try {
      const started = await client.runs.update(r.id, {
        status: "running",
        error: null,
        wakeupId: wakeups[0]!.id,
        wakeupIds: wakeups.map((w) => w.id),
        runner: runner,
        ...(before ? { chatBefore: before } : {}),
        ...(head ? { head } : {}),
        ...(pinsVersion(r) ? { bundleVersionId: r.bundleVersionId } : {}),
      });
      exchangeHead = started?.exchangeHead ?? null;
      readBefore.delete(wakeups[0]!.id);
      if (wakeup.reason === "chat-reply" && !chatRunning.has(wakeup.id)) chatRunning.set(wakeup.id, r);
    } catch (err) {
      if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      readBefore.delete(wakeups[0]!.id);
      // A 409 writes nothing, and it can answer after the abort deadline. Then the runner sends no ack and no note.
      if (leaseGone()) return "waiting";
      // The user stopped the run: the api failed it and locked it. The wakeups of the batch end, and no turn starts. A
      // chat message goes back, so that it waits for the next run of the watch, as the api does at the stop.
      if (err.message === RUN_IS_STOPPED) {
        for (const w of wakeups) {
          await (w.reason === "chat-reply" ? client.wakeups.ack(w.id, { delivered: false }) : client.wakeups.ack(w.id));
          blocked.delete(w.id);
        }
        log(`${wakeup.reason} ${wakeup.refId}: ${err.message}. Run ${r.id} does not resume.`);
        return "done";
      }
      // Another process acked the wakeup. The run stays as it is, and the next poll does not list the wakeup.
      if (err.message === WAKEUP_NOT_PENDING) {
        const w = wakeups[0]!;
        blocked.delete(w.id);
        log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} does not resume for it.`);
        return "done";
      }
      // Another turn runs the run: the turn of another wakeup, or of this wakeup from another runner. As for a
      // second stop above, the wakeup ends.
      if (err.message === RUN_IS_RUNNING && CUT.has(wakeup.reason)) {
        await client.wakeups.ack(wakeup.id);
        blocked.delete(wakeup.id);
        return "done";
      }
      // A done watch or a closed chat never lets the run run again. The runner gives a chat message back, and drops
      // an answer. The api refuses done while an answer waits for its run, and Close of a chat acks the wakeups, so
      // only an answer that is older than that check gets here. A chat message also goes back when a later run of
      // the watch or the chat exists: that run reads it.
      const owner = await ownerState(client, r);
      if (leaseGone()) return "waiting";
      const reply = wakeup.reason === "chat-reply";
      const later = reply && (owner.runs.at(-1)?.id ?? r.id) !== r.id;
      if (owner.ended || later) {
        for (const w of wakeups) {
          log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} does not resume.`);
          await (reply ? client.wakeups.ack(w.id, { delivered: false }) : client.wakeups.ack(w.id));
          blocked.delete(w.id);
        }
        return "done";
      }
      // The run is running, or another run is active: the wakeup stays pending, and a later poll resumes the run.
      // A running run with no turn gets no heartbeat: the heartbeat check interrupts it, and its runner-restarted
      // wakeup goes first, with the pending answers. The error of the 409 gives the case, as the watch can change
      // after the update. One log line for each wakeup. A message or an answer of the user gets one note for each
      // batch, marked when its post succeeds. A restart, usage-limit or drained wakeup gets none. A 409 on a run that was
      // not running at the read is a race with the resume of another runner: no note.
      const until = err.message === RUN_IS_RUNNING ? "it stops running" : "the other run ends";
      const many = wakeups.length > 1;
      const answers = many ? "Your answers wait" : "Your answer waits";
      const what = wakeup.reason === "chat-reply" ? "Your message waits" : ANSWERED.has(wakeup.reason) ? answers : null;
      const raced = err.message === RUN_IS_RUNNING && r.status !== "running";
      let unnoted = false;
      for (const w of wakeups) {
        const block = blocked.get(w.id);
        if (!block?.noted) unnoted = true;
        blocked.set(w.id, { owner: ownerKey(r), issue: r.issue, seen, noted: block?.noted ?? false });
        if (block) continue;
        log(`${w.reason} ${w.refId}: ${err.message}. Run ${r.id} resumes when ${until}.`);
      }
      blockEnds.add(wakeup.id);
      if (what !== null && !raced && unnoted) {
        const text = `${what}: ${err.message}. The agent gets ${many && what === answers ? "them" : "it"} when ${until}.`;
        if (await notes.postNote(r.id, text)) {
          for (const w of wakeups) {
            const block = blocked.get(w.id);
            if (block) block.noted = true;
          }
        }
      }
      return "done";
    }
    for (const w of wakeups) blocked.delete(w.id);
    turnStarted.add(r.id);
    // The change to running set the heartbeat. The beats start now, not at the turn: the Linear calls below
    // and the PR check of the turn have no time limit, and the heartbeat check of another runner must not
    // find the run stale. The turn stops the beats at its end. The stop below is for an error before that.
    const stopBeats = turns.beat(r.id);
    try {
      let afterTurn: (() => Promise<void>) | undefined;
      if (wakeup.reason === "chat-reply" && draftRun) {
        ({ prompt, afterTurn } = await step(actions.withChangedIssues(r.issue!, r.id, prompt)));
      }
      // The run is running now. liveWorktree waits for the slot of the sweep that runs, and makes the worktree again
      // when the sweep removed it (WT-635). It gets the signal, not step: a stop ends the resume after make exits.
      const live = r.worktree ? await liveWorktree(r, r.worktree, signal) : null;
      const worktree = live?.path ?? null;
      const cwd = worktree ?? root;
      // The directory of the turn, for the command on the run card that resumes the session in a terminal. Only
      // the run card reads it, so a failed write does not stop the turn. The sweep can clear the cwd after the read of
      // r (WT-700), so a worktree that liveWorktree made again gets the write also when r.cwd is the same path.
      // An open exchange with no HEAD gets the HEAD of the live worktree: the read before the change to running found
      // no worktree when the sweep removed it.
      const lateHead = exchangeHead === null && worktree ? await github.exchangeHead({ cwd: worktree }) : null;
      const setCwd = r.cwd !== cwd || live?.made;
      if (setCwd || lateHead) {
        const updated = await client.runs
          .update(r.id, { ...(setCwd ? { cwd } : {}), ...(lateHead ? { head: lateHead } : {}) })
          .catch((err: unknown) => log(`run ${r.id}: set ${setCwd ? "cwd" : "head"}: ${message(err)}`));
        if (lateHead) exchangeHead = updated?.exchangeHead ?? null;
      }
      // The agent of a dev run or a merge run has no GitHub token (ADR 0012, ADR 0013), so the runner
      // fetches origin before each resume of these runs. The first turn gets fresh refs from the fetch of
      // ensureWorktree. It gets the signal, not step: a stop ends the resume after git exits.
      if ((r.kind === "dev" || r.kind === "merge") && worktree) await fetchBeforeTurn(r.id, cwd, signal);
      // The prompt has each wakeup, so a failed ack does not fail the turn: a later poll acks the wakeup and
      // starts no turn. The acks come before the answer logs, so that a resume that runs again does not log
      // an answer again.
      // delivered: false when the agent did not start. A chat-reply wakeup then gets an ack with delivered false, so
      // its message waits for a run again, and a Fix here message of it can be withdrawn.
      const onStart = async (delivered: boolean): Promise<boolean> => {
        const reached = (w: Wakeup) => delivered || w.reason !== "chat-reply";
        const sent = await Promise.allSettled(wakeups.map((w) => (reached(w) ? client.wakeups.ack(w.id) : client.wakeups.ack(w.id, { delivered: false }))));
        sent.forEach((ack, i) => {
          if (ack.status === "fulfilled") return;
          const w = wakeups[i]!;
          acks.add(w, reached(w));
          log(`ack ${w.reason} ${w.refId}: ${ack.reason}. A later poll or the stop acks it.`);
        });
        for (const w of wakeups) if (w.reason === "question-answered") await logAnswer(w.refId);
        // A failed give-back ack of a chat-reply wakeup: the API did not drop the exchange of the turn, so the end of
        // the turn puts it back (TurnEnd.putBack).
        return sent.some((ack, i) => ack.status === "rejected" && !reached(wakeups[i]!));
      };
      return await turns.run({ ...r, worktree, exchangeHead }, prompt, cwd, {
        resumeId: r.sdkSessionId,
        onStart,
        keepWaiting,
        chat,
        chatBefore: before,
        afterTurn,
        stopBeats,
        before: { status: r.status, error: r.error },
        ...(userMessage !== undefined && { message: userMessage }),
      });
    } finally {
      stopBeats();
    }
  }

  // The questions of the answer wakeups, in the order of the questions. The API lists the questions of a
  // run new first, and breaks a tie on the time with the order of the writes. A question that the list does
  // not have comes at the end.
  async function batchQuestions(runId: string, wakeups: Wakeup[]): Promise<Question[]> {
    const ids = new Set(wakeups.map((w) => w.refId));
    const listed = (await client.questions.list({ runId })).filter((q) => ids.has(q.id)).reverse();
    const found = new Set(listed.map((q) => q.id));
    const missing = [...ids].filter((id) => !found.has(id));
    return [...listed, ...(await Promise.all(missing.map((id) => client.questions.get(id))))];
  }

  // A question with no issue, for example of an ops or a check run, gets no Linear comment.
  async function logAnswer(questionId: string): Promise<void> {
    try {
      const q = await client.questions.get(questionId);
      if (q.issue) await linear.comment(q.issue, answerComment(q));
    } catch (err) {
      log(`log answer ${questionId}: ${err}`);
    }
  }

  // True when the run of the answer has an open question, or the check fails. The agent can ask more than
  // one question in a turn: the answer waits, and the last answer resumes the run with all the answers. The
  // check is in the poll, so that a chat reply to the run does not wait behind the answer. One log line for
  // each wakeup, not one for each poll.
  async function asking(wakeup: Wakeup): Promise<boolean> {
    let open: number;
    try {
      open = (await client.questions.list({ runId: wakeup.runId, status: "open" })).length;
    } catch (err) {
      log(`read the open questions of run ${wakeup.runId}: ${err}`);
      return true;
    }
    if (open === 0) {
      answersWait.delete(wakeup.id);
      return false;
    }
    if (!answersWait.has(wakeup.id)) {
      answersWait.add(wakeup.id);
      log(`question-answered ${wakeup.refId}: run ${wakeup.runId} has an open question. It resumes with all the answers.`);
    }
    return true;
  }

  // After each await, the poll returns when the signal aborted, stop() came, or the runner has no held renew of the
  // lease (a lapse, or a lost lease). The poll can end after the stop or in a lapse, and then starts no resume,
  // publish, send of replies, filing, ack, stop of a run or interrupt: another runner can hold the lease. A renew that
  // holds the lease again ends the lapse, and the next check goes on.
  async function poll(signal?: AbortSignal): Promise<void> {
    const stopped = () => runnerStopped() || signal?.aborted === true || leaseGone();
    // A poll that fails before its wakeups clears the gate, so the claim goes on.
    slots.clearWait();
    // Before the wakeups: a pending answer to a run that is running with no turn starts a resume on each
    // poll, and the check skips a run that a resume holds. The interrupt then makes a runner-restarted
    // wakeup that this poll reads, and that goes first.
    const running = await interruptStale(stopped).catch((err) => {
      log(`heartbeat check: ${err}`);
      return null;
    });
    if (stopped()) return;
    const pending = await client.wakeups.pending();
    if (stopped()) return;
    claiming.readPause(pending);
    await claiming.readDrain();
    if (stopped()) return;
    const ids = new Set(pending.map((w) => w.id));
    actions.prune(ids);
    for (const id of blocked.keys()) if (!ids.has(id)) blocked.delete(id);
    for (const id of answersWait) if (!ids.has(id)) answersWait.delete(id);
    acks.prune(ids);
    for (const id of readBefore.keys()) if (!ids.has(id)) readBefore.delete(id);
    for (const id of slotWaits) if (!ids.has(id)) slotWaits.delete(id);
    for (const id of forcedRuns.keys()) if (!ids.has(id)) forcedRuns.delete(id);
    const runIds = new Set(pending.map((w) => w.runId));
    for (const id of runKinds.keys()) if (!runIds.has(id)) runKinds.delete(id);
    for (const id of kindUnread) if (!ids.has(id)) kindUnread.delete(id);
    for (const id of resumeSkips.keys()) if (!ids.has(id)) resumeSkips.delete(id);
    for (const id of throwSeries.keys()) if (!ids.has(id)) throwSeries.delete(id);
    for (const id of chatRunning.keys()) if (!ids.has(id)) chatRunning.delete(id);
    for (const id of givenUp) if (!ids.has(id)) givenUp.delete(id);
    for (const id of messageGone.keys()) if (!ids.has(id)) messageGone.delete(id);
    for (const id of issueUnread) if (!ids.has(id)) issueUnread.delete(id);
    // A runner-restarted, usage-limit or drained wakeup goes before the other wakeups of its run. Its turn completes the
    // turn that the stop or the limit cut, and a later wakeup then resumes the run. Else a chat turn ends the
    // run, and the restart turn then resumes a run that has no work to continue.
    const restarted = (w: Wakeup) => CUT.has(w.reason);
    // A run-stopped wakeup goes first: the stop ends the work on its run before a later wakeup of the run starts work.
    const stoppedRun = (w: Wakeup) => w.reason === "run-stopped";
    // A usage limit, a drain of this runner and a full disk hold the agent turns. A publish and a filing write
    // only to Linear, so they go on.
    // Both checks run, so that each logs its start and its end.
    const usage = claiming.usagePaused();
    const draining = claiming.drained();
    const paused = usage || draining;
    const held = pending.some((w) => !NO_TURN.has(w.reason)) && ((await diskHeld()) || paused);
    // True after this poll left a wakeup for lack of a slot. The poll then starts no later resume: a slot can free
    // during an await of the poll, and a later wakeup must not take it before the wakeup that waits.
    let waiting = false;
    // The runs of the wakeups that this poll skipped for a resume that started no turn or threw. The poll resumes no
    // later wakeup of such a run, so a restart wakeup stays first.
    const skippedRuns = new Set<string>();
    const ordered = [
      ...pending.filter(stoppedRun),
      ...pending.filter(restarted),
      ...pending.filter((w) => !restarted(w) && !stoppedRun(w)),
    ];
    for (const wakeup of ordered) {
      // An ack or a check of an earlier wakeup awaits. The stop can come in that time.
      if (stopped()) return;
      if (wakeup.reason === "run-stopped") {
        if (stopping.has(wakeup.id)) continue;
        const task = stopRun(wakeup)
          .catch((err) => log(`stop run ${wakeup.runId}: ${err}`))
          .finally(() => stopping.delete(wakeup.id));
        stopping.set(wakeup.id, task);
        continue;
      }
      if (wakeup.reason === "scoping-complete") {
        // No agent turn and no publish of the run at the same time.
        if (turns.isActive(wakeup.runId)) continue;
        turns.exclusive(wakeup.runId, () => actions.publish(wakeup)).catch((err) => log(`publish ${wakeup.refId}: ${err}`));
        continue;
      }
      if (wakeup.reason === "send-replies") {
        // No agent turn of this run while the runner sends, and one send at a time. Another run of the watch can
        // commit in the shared worktree, so the send pushes the checked sha, not HEAD.
        if (turns.isActive(wakeup.runId)) continue;
        turns.exclusive(wakeup.runId, () => actions.sendReplies(wakeup)).catch((err) => log(`send the replies of round ${wakeup.refId}: ${err}`));
        continue;
      }
      if (wakeup.reason === "file-extraction") {
        actions.file(wakeup);
        continue;
      }
      if (acks.has(wakeup.id)) {
        // After a stop, the acks of the stop are the only acks of the delivered wakeups. The loop checks the stop
        // before this ack.
        await acks.ackDelivered(wakeup);
        continue;
      }
      if (held || turns.isActive(wakeup.runId) || halting.has(wakeup.runId)) continue;
      if (stillBlocked(wakeup.id, running)) continue;
      if (skippedRuns.has(wakeup.runId)) continue;
      // The runner gave the wakeup up after this poll read the pending list. The later wakeups of its run go on.
      if (givenUp.has(wakeup.id)) continue;
      // A wakeup whose resume threw the same error long enough: the runner gives it up, and the later wakeups of its
      // run go on in this poll. When a write of the give-up fails, or the poll stops before the ack, the wakeup stays
      // pending, and the next poll tries again.
      if (throwSeries.get(wakeup.id)?.givingUp) {
        if (await giveUp(wakeup, stopped)) continue;
        if (stopped()) return;
        skippedRuns.add(wakeup.runId);
        continue;
      }
      const skip = resumeSkips.get(wakeup.id);
      if (skip && (!skip.skipped || !waited(now(), skip.at, pollMs))) {
        skip.skipped = true;
        skippedRuns.add(wakeup.runId);
        continue;
      }
      // The check awaits. Another caller of poll can start the run in that time.
      if (wakeup.reason === "question-answered" && ((await asking(wakeup)) || turns.isActive(wakeup.runId))) continue;
      if (stopped()) return;
      // A turn of a chat run (ADR 0038) takes no slot: it resumes at once, also when no slot is free or an earlier
      // wakeup waits for one. A chat-reply turn on a watch run takes a slot: that run can write code and push. The
      // read of the kind awaits, so the poll checks the stop and the turn of the run again after it: another caller of
      // poll can start the run in that time.
      const kind = await kindOf(wakeup);
      if (stopped()) return;
      if (turns.isActive(wakeup.runId) || halting.has(wakeup.runId)) continue;
      const chat = kind.kind === "chat";
      // No free slot, or an earlier wakeup waits for one: the wakeup stays pending, and a later poll tries it again.
      // The order of the wakeups thus holds, and a restart wakeup goes first. The poll runs before the claim, and
      // slots.wait() stops the claim of a run that is not forced, so the resumes take the free slots first. A
      // forced run takes the forced slot when it is free: the read of the run awaits, so the poll checks the slot and
      // the stop again after it.
      const noSlot = !chat && (waiting || !slots.free());
      const inForced = noSlot && slots.forcedFree() && (await forced(wakeup, kind.run));
      if (stopped()) return;
      if (noSlot && !(inForced && slots.forcedFree())) {
        waiting = true;
        slots.wait();
        if (!slotWaits.has(wakeup.id)) {
          slotWaits.add(wakeup.id);
          log(`${wakeup.reason} ${wakeup.refId}: run ${wakeup.runId} waits for a free slot: max_runs is ${slots.maxRuns()}.`);
        }
        continue;
      }
      slotWaits.delete(wakeup.id);
      const runId = wakeup.runId;
      resumeSkips.delete(wakeup.id);
      if (inForced) log(`${wakeup.reason} ${wakeup.refId}: run ${runId} is forced, and takes the forced slot: max_runs is ${slots.maxRuns()}.`);
      slots.resumeStarted(runId, chat ? "chat" : inForced ? "forced" : "maxRuns");
      if (chat) chatResumes.add(runId);
      let threw: { err: unknown } | undefined;
      turns.exclusive(runId, () => resume(wakeup))
        .catch((err) => {
          threw = { err };
          log(`resume ${runId}: ${masked(String(err), env)}`);
        })
        .finally(() => {
          slots.resumeEnded(runId);
          claiming.devRunEnded(runId);
          resumeEnded(wakeup, threw, chatResumes.delete(runId));
        });
    }
  }

  // The kind of the run of the wakeup, and the run when this call read it. A read that fails gives the kind null: the
  // turn takes a slot of maxRuns, and a later poll reads the run again. The runner logs the first failed read of each
  // wakeup. A run that the contract cannot read gets no log here: the resume reads the run again and logs it once.
  async function kindOf(wakeup: Wakeup): Promise<{ kind: Run["kind"]; run?: Run }> {
    const known = runKinds.get(wakeup.runId);
    if (known !== undefined) return { kind: known };
    try {
      const run = await client.runs.get(wakeup.runId);
      runKinds.set(wakeup.runId, run.kind);
      kindUnread.delete(wakeup.id);
      return { kind: run.kind, run };
    } catch (err) {
      if (!(err instanceof UnreadableRunError) && !kindUnread.has(wakeup.id)) {
        kindUnread.add(wakeup.id);
        log(`${wakeup.reason} ${wakeup.refId}: the runner cannot read the kind of run ${wakeup.runId}: ${masked(String(err), env)}`);
      }
      return { kind: null };
    }
  }

  // True when the run of the wakeup is forced. A read that fails gives false, and a later poll reads it again. read:
  // the run that this poll read for its kind, so that the poll reads the run once.
  async function forced(wakeup: Wakeup, read?: Run): Promise<boolean> {
    const known = forcedRuns.get(wakeup.id);
    if (known !== undefined) return known;
    try {
      const isForced = (read ?? (await client.runs.get(wakeup.runId))).forcedAt !== null;
      forcedRuns.set(wakeup.id, isForced);
      return isForced;
    } catch (err) {
      log(`${wakeup.reason} ${wakeup.refId}: the runner cannot read whether run ${wakeup.runId} is forced: ${err}`);
      return false;
    }
  }

  // The work on a run-stopped wakeup: the stop of the work on its run in this runner (halt). When the kills leave no
  // process of the run, the wakeup gets its ack. Else it stays pending, and the next poll tries again.
  async function stopRun(wakeup: Wakeup): Promise<void> {
    const result = await halt(wakeup.runId);
    if (result.left.length === 0) await client.wakeups.ack(wakeup.id);
    log(haltLine(wakeup.runId, result));
  }

  // Stops the work on the run in this runner, and only on this run: aborts its controller with STOPPED_BY_USER, then
  // kills each process with the marker of the run. When the work on the run in this runner ends, it kills again: a
  // process can start between the first kill and the end of the turn. A run with no work in this runner (waiting,
  // interrupted, or after a restart of the runner) gets the kills only. A second call during a stop shares it.
  function halt(runId: string): Promise<KillResult> {
    const inFlight = halting.get(runId);
    if (inFlight) return inFlight;
    const stop = (async () => {
      slots.abort(runId, STOPPED_BY_USER);
      const first = await processes.killRun(runId);
      const tasks = [turns.activeTask(runId), slots.claimTask(runId)].filter((t) => t !== undefined);
      if (tasks.length === 0) return first;
      await Promise.allSettled(tasks);
      const second = await processes.killRun(runId);
      // A process that the first call killed can still be in its exit at the second call: it counts once.
      return {
        killed: [...new Set([...first.killed, ...second.killed])],
        left: second.left,
        children: [...new Set([...first.children, ...second.children])],
      };
    })().finally(() => halting.delete(runId));
    halting.set(runId, stop);
    return stop;
  }

  // A resume that started a turn frees a slot. A resume that started no turn or threw gets a skip for pollMs, so the
  // later wakeups and the claim get the slot. A resume that ended at its own 409, with a count of the stream, gets no
  // skip and wakes serve. A resume that gave its wakeup up gets no skip: givenUp holds the wakeup back. chat: the
  // resume was a turn of a chat run, which frees no slot of maxRuns.
  function resumeEnded(wakeup: Wakeup, threw: { err: unknown } | undefined, chat: boolean): void {
    const started = turnStarted.delete(wakeup.runId);
    const blockEnd = blockEnds.delete(wakeup.id);
    if (givenUp.has(wakeup.id)) {
      throwSeries.delete(wakeup.id);
      return;
    }
    if (threw) countThrow(wakeup, message(threw.err));
    else throwSeries.delete(wakeup.id);
    if (started && !threw) {
      chatRunning.delete(wakeup.id);
      if (!chat) slots.slotFreed();
      return;
    }
    if (!threw && blockEnd && (blocked.get(wakeup.id)?.seen ?? null) !== null) {
      wake();
      return;
    }
    resumeSkips.set(wakeup.id, { at: now(), skipped: false });
  }

  // Adds a throw to the series of the wakeup. The same error as the earlier throws counts up, and another error starts
  // a new series. A series of GIVE_UP_THROWS throws or more whose first throw is GIVE_UP_MS old or older gives the
  // wakeup up in the next poll. The series is in memory only: a restart of the runner starts it again.
  function countThrow(wakeup: Wakeup, error: string): void {
    const series = throwSeries.get(wakeup.id);
    const at = now();
    if (series?.error !== error) {
      throwSeries.set(wakeup.id, { error, count: 1, since: at, givingUp: false });
      return;
    }
    series.count += 1;
    if (series.count >= GIVE_UP_THROWS && at - series.since >= GIVE_UP_MS) series.givingUp = true;
  }

  // Gives up a wakeup whose resume threw the same error long enough: puts the run back or fails it, acks the wakeup
  // with delivered false, then posts the note. A chat-reply wakeup puts the run back only when the run reads running:
  // the heartbeat check or a stop can end the running status first, and only when it read another status before the
  // change. The error gets the mask. True when the ack succeeds. Else the wakeup keeps its series, and the next poll
  // tries again.
  async function giveUp(wakeup: Wakeup, stopped: () => boolean): Promise<boolean> {
    const series = throwSeries.get(wakeup.id)!;
    const error = masked(series.error, env);
    const reply = wakeup.reason === "chat-reply";
    const read = reply ? (chatRunning.get(wakeup.id) ?? readBefore.get(wakeup.id)) : undefined;
    const saved = read?.status === "running" ? undefined : read;
    try {
      const back = saved && (await client.runs.get(wakeup.runId)).status === "running" ? saved : undefined;
      if (stopped()) return false;
      if (!reply) await client.runs.update(wakeup.runId, { status: "failed", error });
      else if (back) await putBack(back);
      if (stopped()) return false;
      await client.wakeups.ack(wakeup.id, { delivered: false });
    } catch (err) {
      log(`give up ${wakeup.reason} ${wakeup.refId}: ${masked(message(err), env)}. The next poll tries again.`);
      return false;
    }
    throwSeries.delete(wakeup.id);
    chatRunning.delete(wakeup.id);
    readBefore.delete(wakeup.id);
    const gone = messageGone.get(wakeup.id);
    messageGone.delete(wakeup.id);
    const minutes = Math.floor((now() - series.since) / 60_000);
    log(`${wakeup.reason} ${wakeup.refId}: the resume of run ${wakeup.runId} threw ${series.count} times: ${error} The runner gives the wakeup up.`);
    // The message of an at-once give-up whose ack failed is gone, so it does not wait.
    if (gone !== undefined) {
      await notes.postNote(wakeup.runId, `Your message did not reach the agent: ${gone}`);
      return true;
    }
    const waits = reply ? " Your message waits, and goes to the agent with your next message." : "";
    await notes.postNote(wakeup.runId, `The runner gave up on this wakeup after ${series.count} tries over ${minutes} min: ${error.replace(/\.+$/, "")}.${waits}`);
    return true;
  }

  // A crash leaves a run running with no agent at work. When no process of this runner runs it and its
  // last sign of life is older than STALE_BEATS heartbeats, the runner interrupts it, so a poll resumes it.
  // The last sign of life is the last heartbeat, else the claim: a crash before the first heartbeat of
  // startRun leaves a run with no heartbeat. Its resume puts it back in the queue. The runner that
  // claimed a run beats from the claim, so a slow start in another runner does not go stale.
  // The supervisor checks the ops runs, so the runner skips them (ADR 0017). It skips a run that it cannot
  // read: a newer runner can run it. An unreadable ops run or a run in unfailed does not log.
  // Returns the readable runs that are running after the check. After the stop and in a lapse of the lease, the check
  // interrupts no run: another runner can hold the lease and run the turn of the run.
  async function interruptStale(stopped: () => boolean): Promise<Run[]> {
    const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
    if (stopped()) return [];
    for (const err of unreadable) {
      if ((err.runId !== null && claiming.unfailed(err.runId)) || rawKind(err) === "ops") continue;
      claiming.skipUnreadable("heartbeat check", err);
    }
    const running = new Map<string, Run>();
    for (const r of runs) {
      running.set(r.id, r);
      if (r.kind === "ops" || turns.isActive(r.id) || slots.claimed(r.id)) continue;
      const alive = r.lastHeartbeatAt ?? r.claimedAt;
      if (alive === null || now() - Date.parse(alive) <= STALE_BEATS * heartbeatMs) continue;
      // An interrupt before this one awaits. The stop can come in that time.
      if (stopped()) return [];
      try {
        await client.runs.interrupt(r.id, NO_HEARTBEAT);
        log(`run ${r.id}: ${NO_HEARTBEAT}`);
      } catch (err) {
        // 409: the run is not running any more, for example since its runner ended it.
        if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      }
      running.delete(r.id);
    }
    return [...running.values()];
  }

  // True when a poll skips the blocked wakeup with no call, as the block cannot be gone yet. A run in running,
  // the runs that this poll read as running, has the watch or the issue of the blocked run. This run can be the
  // blocked run, another run of the watch, or a run of another watch on the same issue. Or the stream of serve gave no change of the runs
  // since the start of the resume that found the block. A heartbeat is a change of the runs, so the count holds
  // the wakeup only while no run beats. running is null when the poll could not read the runs.
  function stillBlocked(wakeupId: string, running: Run[] | null): boolean {
    const block = blocked.get(wakeupId);
    if (!block) return false;
    const blocks = (o: Run) => ownerKey(o) === block.owner || (block.issue !== null && o.issue === block.issue);
    if (running?.some(blocks)) return true;
    const seen = runsSeen();
    return seen !== null && block.seen === seen;
  }

  // A fetch that fails does not stop the turn: the agent works on the refs that it has. After stop(), the turn
  // aborts at its start, so it gets no fetch, also when its fetch waits in the queue. signal: the stop of the run. An
  // abort sends SIGTERM to git, and the call rejects with the reason after git exits.
  async function fetchBeforeTurn(runId: string, cwd: string, signal: AbortSignal): Promise<void> {
    try {
      await inFetchQueue(async () => {
        if (!runnerStopped()) await github.fetch({ cwd, signal });
      }, signal);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      log(`run ${runId}: git fetch origin failed: ${masked(message(err), env)}. The turn starts on the refs that it has.`);
    }
  }

  return {
    poll,
    halt,
    // The stops of the runs and their wakeups in progress.
    tasks: () => [...stopping.values(), ...halting.values()],
  };
}
