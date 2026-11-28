import { type BundleVersion, type Client, drainedError, type EpicMember, type ExchangeCommit, type HandoffAfterDev, type Run, RunKind, samePr, STOPPED_BY_USER, UnreadableBodyError, UnreadableRunError } from "@watchtower/contract";
import { type createAgentTurn, type Outcome, STOPPED, type TurnEnd, type TurnOptions, type Working } from "./agent-turn.ts";
import { isStopped, message, rawKind, unreadableLine } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import { haltLine } from "./poll.ts";
import { retryPost } from "./post.ts";
import { afterRound } from "./review-range.ts";
import type { KillResult, ProcessPort } from "./processes.ts";
import type { Slots } from "./slots.ts";

export type StartInput = {
  // The kind of the run. A run without a kind gets it from the Linear status of its issue.
  kind: RunKind;
  prompt: string;
  cwd: string;
  // A scoping run has no worktree and no branch.
  branch: string | null;
  worktree: string | null;
  // The open PR of the branch that a handoff, merge or answer run works on. The start checked that it is the PR of
  // the watch.
  prUrl?: string;
  // The commit of origin/<base> that a merge run merges.
  baseSha?: string;
  // In a dev run: the branch on origin that its worktree started from, and that its PR goes into. The API keeps
  // it, so that a resume and a worktree that is made again from origin keep it.
  base?: string;
  // A scoping run on an issue opens the draft of the epic with these members: the issue first,
  // then its children.
  epic?: EpicMember[];
  // The bundle version that the claim of a handoff run read for its shape and its first message: the turn loads it.
  bundle?: BundleVersion;
};

// The runs of the agent: the start of a claimed run, the end of each turn with the status of the run, the handoff
// after a dev or merge run, and the beats. This module is the one owner of active: one agent for each run at a time.
export function createTurns({
  client,
  linear,
  github,
  root,
  runner,
  handoffAfterDev,
  heartbeatMs,
  slots,
  agentTurn,
  holdUsage,
  halt,
  processes,
  log,
}: {
  client: Client;
  linear: LinearPort;
  github: GitHubPort;
  // The primary checkout.
  root: string;
  // The ID of this runner process.
  runner: string;
  // handoff_after_dev of the settings of the team, at the end of each turn.
  handoffAfterDev: () => HandoffAfterDev;
  heartbeatMs: number;
  slots: Slots;
  agentTurn: Pick<ReturnType<typeof createAgentTurn>, "turn" | "dropDocuments">;
  // Holds the agent turns until the end of a usage limit (claim.ts).
  holdUsage: (resumeAt: number, limit: string | null) => void;
  // Stops the work on the run in this runner (poll.ts).
  halt: (runId: string) => Promise<KillResult>;
  // Kills the processes of the run that are left at the end of each turn, by the env marker of the run.
  processes: ProcessPort;
  log: (message: string) => void;
}) {
  const active = new Map<string, Promise<Outcome>>();

  // Starts the agent of a claimed run. When the agent gets its Agent SDK session, the API makes a
  // chat-reply wakeup for each message that the user sent while the run started, and a poll gives it
  // to the agent only after the first turn, since the run is active. stopBeats: the beats of the claim. The
  // turn stops them at its end. Without it, the turn starts its own beats.
  async function startRun(
    claimed: Run,
    { kind, prompt, cwd, branch, worktree, prUrl, baseSha, base, epic, bundle }: StartInput,
    stopBeats?: () => void,
  ): Promise<Outcome> {
    return exclusive(claimed.id, async () => {
      const set = { ...(baseSha ? { baseSha } : {}), ...(base ? { base } : {}) };
      // head: the HEAD of the worktree at the start of the exchange that the claim opened (Run.exchangeHead).
      const head = worktree ? await github.exchangeHead({ cwd: worktree }) : null;
      // cwd: the directory of the session, for the command on the run card that resumes it in a terminal.
      await client.runs.update(claimed.id, { worktree, branch, cwd, ...set, ...(head ? { head } : {}) });
      await client.runs.heartbeat(claimed.id);
      const r: Working = { ...claimed, kind, worktree, branch, ...set, exchangeHead: head, ...(prUrl ? { checkedPr: prUrl } : {}), ...(bundle ? { bundle } : {}) };
      if (r.issue && epic) await client.drafts.open(r.issue, { runId: r.id, members: epic });
      return run(r, prompt, cwd, { stopBeats });
    });
  }

  // Sends a heartbeat of the run each heartbeatMs, until a call of the function that it returns. A second
  // call does nothing.
  // A heartbeat that gets 409 RUN_IS_STOPPED stops the work on the run, as a run-stopped wakeup does. The poll acks
  // that wakeup later.
  function beat(runId: string): () => void {
    const heartbeat = () =>
      client.runs.heartbeat(runId).catch((err) => {
        log(`heartbeat ${runId}: ${err}`);
        if (!isStopped(err)) return;
        halt(runId).then(
          (result) => log(haltLine(runId, result)),
          (err) => log(`stop run ${runId}: ${err}`),
        );
      });
    const timer = setInterval(heartbeat, heartbeatMs);
    return () => clearInterval(timer);
  }

  // A turn of the agent, then the run ends done or failed, or waits. A run that asked a question gets waiting
  // only now, after the turn: until then an answer's change to running gets 409, and no second turn starts on
  // the session. When the update fails, the run stays running with no beats, and the heartbeat check
  // interrupts it. The beats of the run start before the turn: the beats of stopBeats from
  // the change to running, or else new beats. The turn stops them at its end, before the activity flush.
  async function run(r: Working, prompt: string, cwd: string, options: TurnOptions = {}): Promise<Outcome> {
    const outcome = await endTurn(r, prompt, cwd, options);
    // A done or failed run ends: its created documents go. A waiting or interrupted run keeps them.
    if (outcome === "done" || outcome === "failed") agentTurn.dropDocuments(r.id);
    return outcome;
  }

  async function endTurn(r: Working, prompt: string, cwd: string, options: TurnOptions): Promise<Outcome> {
    const stop = options.stopBeats ?? beat(r.id);
    // The stop of the run by the user. It can come after the turn, while a write of its end is in flight: the api then
    // gives 409, and the end treats it as the stop, with no error line.
    const userStop = slots.stopSignal(r.id);
    const byUser = (err: unknown) => isStopped(err) || userStop?.reason === STOPPED_BY_USER;
    let ended: TurnEnd;
    try {
      ended = await agentTurn.turn(r, prompt, cwd, { ...options, stopBeats: stop });
    } finally {
      stop();
    }
    const { outcome, error, usageLimit, prUrl, handedBack, handBack, stoppedBeforeStart, stoppedByUser, drained, leaseLapsed, closeQuestions, putBack, activityPartial } = ended;
    // No status and no interrupt: the api failed the run at the stop, and each such write gets 409 RUN_IS_STOPPED.
    // afterStop kills the processes of the run before it reads the commits.
    if (stoppedByUser || userStop?.reason === STOPPED_BY_USER) return afterStop(r);
    // No process of the run outlives its turn: a waiting run can wait for days. After a lapse of the lease, another
    // runner can hold the run: only the end of a later turn of the run on this host kills the leftovers.
    if (!leaseLapsed) await sweep(r.id);
    // PATCH cannot set interrupted, so an interrupted run is interrupted again: its new runner-restarted wakeup
    // ends at the CUT check. When the PATCH fails, the run stays running, and the heartbeat check of the next
    // runner interrupts it.
    const back = options.before;
    if (stoppedBeforeStart && back && (back.status === "waiting" || back.status === "failed" || back.status === "done")) {
      // The put back carries this runner: 409 when another runner resumed the run. putBack: the API drops the exchange
      // that the change to running opened, so the next turn of the input opens it again.
      let stoppedNow = false;
      await client.runs.update(r.id, { status: back.status, error: back.error, runner: runner, putBack: true }).catch((err) => {
        if (byUser(err)) stoppedNow = true;
        else log(`put back run ${r.id} after a stop before its turn: ${err}`);
      });
      return stoppedNow ? afterStop(r) : back.status;
    }
    if (outcome === "interrupted") {
      // The API sets the run interrupted with a runner-restarted wakeup, or failed after too many in a row.
      // At a usage limit, the wakeup is usage-limit, due at resumeAt, and the run does not fail. The pause
      // also holds in this runner, so it holds when the call fails. After drain_stop, the wakeup is drained, the
      // error of the run keeps the note, and the run does not fail.
      // The drained interrupt is tried again when the api does not answer: the heartbeat check loses the note.
      if (usageLimit) holdUsage(usageLimit.resumeAt, usageLimit.limit);
      // An interrupt that the limit counts can fail the run: it carries the commits of the exchange that the fail closes.
      // Another interrupt does not close the exchange: its commits are not read, and not known.
      const commits = !usageLimit && drained === undefined ? await exchangeCommits(r) : null;
      // The interrupt carries this runner: 409 when another runner resumed the run.
      // A refused turn whose give-back ack failed, and that a stop of the runner ended, is a put back too
      // (TurnEnd.putBack): the restart turn does not continue the exchange of a message that no agent read.
      // activityPartial: the wait for the activity posts timed out. The open exchange keeps the mark. A put back sends none.
      const putsBack = (putBack || (stoppedBeforeStart && back !== undefined)) && !usageLimit && drained === undefined;
      const more = {
        ...(usageLimit ? { resumeAt: new Date(usageLimit.resumeAt).toISOString() } : {}),
        ...(drained !== undefined ? { drained: true as const } : {}),
        commits,
        ...(putsBack ? { putBack: true as const } : {}),
        ...(activityPartial && !putsBack ? { activityPartial: true as const } : {}),
        runner: runner,
      };
      // A stop before the turn started interrupts an interrupted run again with its error, as the put back of the
      // poll does: the error of a drained run keeps the note for its pending drained wakeup. It is a put back too.
      const reason =
        drained !== undefined
          ? drainedError(drained)
          : stoppedBeforeStart && back?.status === "interrupted"
            ? (back.error ?? STOPPED)
            : (error ?? STOPPED);
      let stoppedNow = false;
      const interrupt =
        drained !== undefined
          ? retryPost((o) => client.runs.interrupt(r.id, reason, more, o))
          : client.runs.interrupt(r.id, reason, more);
      const stored = await interrupt.catch((err) => {
        if (byUser(err)) stoppedNow = true;
        else log(`interrupt run ${r.id}: ${err}`);
        return null;
      });
      if (stoppedNow) return afterStop(r);
      return stored?.status === "failed" ? "failed" : outcome;
    }
    // The end carries this runner: 409 when another runner resumed the run. A handoff run that handed back says so, so
    // the queue of a later handoff does not count it (ADR 0039). A dev run and a handoff run that handed back send the
    // reason and the gap of the hand_back (Run.handBack).
    const handBackKeys = { ...(r.kind === "handoff" && handedBack ? { handedBack: true as const } : {}), ...(handBack ? { handBack } : {}) };
    // The commits of the exchange that the end closes: null when they are not known.
    const commits = await exchangeCommits(r);
    // A failed end with closeQuestions answers the open questions of the run in the same write. A refused turn whose
    // give-back ack failed puts the run back (TurnEnd.putBack): the API drops the exchange of the turn.
    // activityPartial: the wait for the activity posts timed out, so the facts of the exchange can miss activity. A put
    // back sends none.
    const exchangeEnd = putBack ? { putBack: true as const } : activityPartial ? { activityPartial: true as const } : {};
    const update =
      outcome === "failed"
        ? { status: outcome, error, runner: runner, ...(closeQuestions !== undefined ? { closeQuestions } : {}), ...exchangeEnd, commits }
        : { status: outcome, runner: runner, ...handBackKeys, ...exchangeEnd, commits };
    let stoppedNow = false;
    // The client throws UnreadableRunError and UnreadableBodyError only on a 2xx: the api stored the end, and only its
    // reply is not readable, for example a run with a field value that a newer release of the api added.
    const stored = await client.runs.update(r.id, update).then(
      () => true,
      (err) => {
        if (err instanceof UnreadableRunError || err instanceof UnreadableBodyError) {
          const why = err instanceof UnreadableRunError ? unreadableLine(err) : message(err);
          log(`end run ${r.id}: the api stored the end, and the reply is not readable: ${why}`);
          return true;
        }
        if (byUser(err)) stoppedNow = true;
        else log(`end run ${r.id}: ${err}`);
        return false;
      },
    );
    if (stoppedNow) return afterStop(r);
    // The end of a merge run also queues the handoff: a merge run queued after the dev run makes its queue get
    // 409 (WT-590).
    const handoffDue = (r.kind === "dev" && !handedBack) || r.kind === "merge";
    if (stored && outcome === "done" && handoffDue && handoffAfterDev() === "auto") {
      await queueHandoff(r, prUrl);
    }
    return outcome;
  }

  // The first-parent commits of the worktree of the run since the start of its open exchange (Run.exchangeHead). Empty
  // for a run with no worktree. Null when they are not known: a worktree with no HEAD of the exchange, or a failed read
  // of git, which logs one line.
  async function exchangeCommits(r: Working): Promise<ExchangeCommit[] | null> {
    if (!r.worktree) return [];
    if (!r.exchangeHead) return null;
    try {
      return await github.exchangeCommits({ cwd: r.worktree, from: r.exchangeHead });
    } catch (err) {
      log(`run ${r.id}: the commits of the exchange: ${message(err)}`);
      return null;
    }
  }

  // The turn found the stop of the run: the stop closed the open exchange with commits null. The runner of the turn
  // reads them as at the end of a turn, and sends them when it has a list. A failed send logs one line. The run failed.
  // The kills of halt can still go on when the turn ends: the sweep kills the processes of the run before the read of
  // git, so that no commit ends after the read. Not halt: halt waits for this task. The sweep comes also after a lapse
  // of the lease: no runner starts a turn of a stopped run, so each process of the run is of the stopped turn.
  async function afterStop(r: Working): Promise<Outcome> {
    await sweep(r.id);
    const commits = await exchangeCommits(r);
    if (commits !== null) {
      await client.runs.exchangeCommits(r.id, { runner, commits }).catch((err) => log(`run ${r.id}: the commits of the stopped exchange: ${message(err)}`));
    }
    return "failed";
  }

  // Kills the processes of the run that the turn left, for example a dev server that the agent started with nohup or
  // setsid. The Claude Code process of the turn can still be in its exit: the sweep kills it, and it does not count in
  // the line, so that a line names only the leftovers of the agent. A failed or partial sweep logs one line, and the
  // run gets its status: the next end of a turn or a stop tries again.
  async function sweep(runId: string): Promise<void> {
    try {
      const result = await processes.killRun(runId);
      const leftover = (pid: number) => !result.children.includes(pid);
      const killed = result.killed.filter(leftover);
      const left = result.left.filter(leftover);
      if (left.length > 0) {
        log(`run ${runId}: processes of the run are left after the end of the turn: ${left.join(", ")}. The next end of a turn or a stop tries again.`);
      } else if (killed.length > 0) {
        log(`run ${runId}: the end of the turn killed ${killed.length} leftover processes of the run: ${killed.join(", ")}.`);
      }
    } catch (err) {
      log(`run ${runId}: the sweep of the processes of the run at the end of the turn: ${message(err)}`);
    }
  }

  // Queues one handoff run for each PR of the watch, and one more after each merge run that ends done with commits of
  // its own after the newest closed round. That handoff reviews only those commits (ADR 0031). An active handoff run is
  // for the PR, and a done one when its statusAt is at or after prOpenedAt. A merged PR gets none. A failed queue logs
  // one line, and the run stays done. turnPrUrl: the PR that open_pr gave in the turn, also when the write to the run
  // failed. After a merge run, the PR is the PR of the watch.
  // The watch can have runs that do not parse. The ended run r can be one of them: the api stored its done. Only dev
  // runs and handoff runs change the decision. Another run that does not parse, of the kind dev or handoff or with no
  // kind of type string, stops the queue: the runner does not know the state. A run of another kind does not stop it,
  // also a kind that only a newer release of the api knows.
  async function queueHandoff(r: Working, turnPrUrl: string | undefined): Promise<void> {
    try {
      const { watch, unreadable } = await client.watches.getReadable(r.watchId!);
      const blocks = (u: UnreadableRunError) => {
        const kind = rawKind(u);
        return kind === null || kind === "dev" || kind === "handoff";
      };
      const other = unreadable.find((u) => u.runId !== r.id && blocks(u));
      if (other) {
        log(`queue a handoff after run ${r.id}: no handoff: ${unreadableLine(other)}`);
        return;
      }
      const afterMerge = r.kind === "merge";
      const prUrl = afterMerge ? watch.prUrl : (turnPrUrl ?? watch.runs.find((x) => x.id === r.id)?.prUrl);
      // The PR of a dev run whose run does not parse is only in turnPrUrl.
      if (!prUrl && unreadable.some((u) => u.runId === r.id)) {
        log(`queue a handoff after run ${r.id}: no handoff: the run does not parse, and no PR is known`);
        return;
      }
      if (!prUrl || !watch.prUrl || !watch.prOpenedAt || watch.prMergedAt || !samePr(prUrl, watch.prUrl)) return;
      const opened = Date.parse(watch.prOpenedAt);
      // An ended handoff run counts by its statusAt: a later write to the old run can move its updatedAt past the open
      // of a newer PR (WT-896). A handed-back run counts only after a merge run, until a later dev run ends done
      // (ADR 0039). After a merge run, a done run counts only after the last merge run that ended done or is r: each
      // merge run pushes an unreviewed head (ADR 0021). A turn can end on an older merge run. When r does not parse,
      // its place is not known, and no done run counts. The runs come in the order of their creation.
      const devDoneAfter = (i: number) => watch.runs.some((d, j) => j > i && d.kind === "dev" && d.status === "done");
      const mergeAt = watch.runs.some((x) => x.id === r.id)
        ? watch.runs.findLastIndex((x) => x.kind === "merge" && (x.status === "done" || x.id === r.id))
        : -1;
      const counts = (x: Run, i: number) => {
        if (x.kind !== "handoff" || x.status === "failed") return false;
        if (x.status === "done" && Date.parse(x.statusAt) < opened) return false;
        if (x.handedBack) return afterMerge && !devDoneAfter(i);
        return !afterMerge || x.status !== "done" || (mergeAt >= 0 && i > mergeAt);
      };
      if (watch.runs.some(counts)) return;
      // After a merge run, only when the last dev run ended done with the PR. The run data stores no hand back of a dev
      // run: the Scoping check below finds a dev run that handed back.
      const dev = watch.runs.findLast((x) => x.kind === "dev");
      if (afterMerge && (dev?.status !== "done" || !dev.prUrl || !samePr(dev.prUrl, watch.prUrl))) return;
      // An issue in Scoping is not finished: a hand back left it there.
      if (r.issue && (await linear.getIssue(r.issue)).status === "Scoping") return;
      // After a merge run, only when the PR is open on GitHub: the api stores no close, and the user can close the
      // PR during the merge run. When GitHub does not answer, no handoff.
      if (afterMerge) {
        const pr = await github.prState({ cwd: root, url: watch.prUrl }).catch((err) => {
          log(`queue a handoff after run ${r.id}: the state of ${watch.prUrl}: ${message(err)}`);
          return null;
        });
        if (pr?.state !== "OPEN") return;
        // Only when the merge run made commits with changes of their own after the newest closed round, the test of the
        // merge verdict: a clean merge of the base passes the verdict as it is (ADR 0021). A PR with no closed round,
        // or commits that git cannot read, gets the handoff. A failed read logs one line, and the PR gets the handoff.
        const after = await afterRound({ rounds: client.reviews.list, github, cwd: r.worktree ?? root, prUrl: watch.prUrl, head: `origin/${r.branch}`, base: pr.base }).catch(
          (err: unknown) => {
            log(`queue a handoff after run ${r.id}: the commits after the newest round: ${message(err)}`);
            return null;
          },
        );
        if (after?.kind === "commits" && after.commits.length === 0) {
          log(`queue a handoff after run ${r.id}: no handoff: no commit with changes of its own after ${after.from.slice(0, 7)}, the head of the newest round`);
          return;
        }
      }
      const queued = await client.runs.create({ watchId: r.watchId!, kind: "handoff" });
      log(`run ${queued.id}: queued a handoff of ${watch.prUrl} after run ${r.id}`);
    } catch (err) {
      log(`queue a handoff after run ${r.id}: ${message(err)}`);
    }
  }

  // One agent for each run at a time.
  function exclusive(runId: string, task: () => Promise<Outcome>): Promise<Outcome> {
    const running = task().finally(() => active.delete(runId));
    active.set(runId, running);
    return running;
  }

  return {
    startRun,
    run,
    exclusive,
    beat,
    // True when the run has an agent turn, a publish or a send of replies in progress.
    isActive: (runId: string) => active.has(runId),
    // The work in progress on the run, or undefined.
    activeTask: (runId: string) => active.get(runId),
    // The work in progress on each run.
    tasks: () => [...active.values()],
  };
}

export type Turns = ReturnType<typeof createTurns>;
