import { ApiRequestError, type Client, type DevAfterScoping, type Reply, type Run, SCOPED_STATUS, type ScopingDraft, type Wakeup } from "@watchtower/contract";
import type { Outcome } from "./agent-turn.ts";
import { brief, message } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import { LinearLastingError, type LinearPort } from "./linear.ts";
import { changedIssues, changedSection, epicMember, PublishError, publishDraft, publishedIssues, readEpic } from "./publish.ts";
import { masked } from "./run-env.ts";
import { waited } from "./waited.ts";

// The Linear status of the issue of a filed extraction, from the then of its file-extraction wakeup.
export function filingStatus(then: Wakeup["then"]): string {
  if (then === "scope") return "Scoping";
  if (then === "dev") return SCOPED_STATUS;
  return "Backlog";
}

// The wakeups that the runner works on with no agent turn: the filing of an extraction, the send of a reply round
// (ADR 0025), and the publish of a draft with the queue of the dev runs after it (ADR 0020). It also gives a chat turn
// of a scoping run the issues that a publish found changed.
export function createWakeupActions({
  client,
  linear,
  github,
  queuedGithub,
  env,
  fileGiveUpMs,
  devAfterScoping,
  liveWorktree,
  syncIssues,
  stopped,
  now,
  log,
}: {
  client: Client;
  linear: LinearPort;
  github: GitHubPort;
  // The GitHub port whose pushes wait in the queue of the fetches.
  queuedGithub: GitHubPort;
  env: NodeJS.ProcessEnv;
  fileGiveUpMs: number;
  // dev_after_scoping of the settings of the team, at each publish.
  devAfterScoping: () => DevAfterScoping;
  // The worktree of the run, made again when the sweep removed it.
  liveWorktree: (r: Run, worktree: string) => Promise<{ path: string; made: boolean }>;
  // A sync of the Linear issues. False when it failed or the runner stopped during it.
  syncIssues: (force?: boolean) => Promise<boolean>;
  // True after stop().
  stopped: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  // Wakeup ID to the filing of its extraction. One filing for each wakeup at a time.
  const filing = new Map<string, Promise<void>>();
  // Send-replies wakeup ID to the replies that its send posted, until the API ends the send. The API also has the
  // postedAt of each reply, but a failed call leaves a posted reply with no postedAt: this set stops a second post.
  const sentReplies = new Map<string, Set<string>>();
  // The replies whose resolve went in a send, by wakeup, as sentReplies.
  const resolvedReplies = new Map<string, Set<string>>();
  // Wakeup ID to the start of the give-up window of its filing: the first failed try, or the first failed try
  // after the clock stepped back.
  const fileFailures = new Map<string, number>();

  // Files the extraction to Linear: a new issue, with no model call. No run resumes. The issue is in
  // Backlog, in Scoping after Scope, or in SCOPED_STATUS after Dev. The link then starts the watch.
  async function fileExtraction(wakeup: Wakeup): Promise<void> {
    const extraction = await client.extractions.get(wakeup.refId);
    // A filed extraction: the runner stopped after the link and before the ack.
    if (extraction.status === "unfiled") {
      // The issue gets the id of the extraction. A retry after Linear created the issue gets the
      // same issue, not a second one.
      const key = await linear.createIssue({
        id: extraction.id,
        team: extraction.team,
        title: extraction.title,
        description: extraction.body,
        status: filingStatus(wakeup.then),
      });
      await client.extractions.link(extraction.id, { issue: key });
    }
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
  }

  // The next poll tries again. When fileGiveUpMs has passed since the start of the window, or on a
  // lasting error, the API gets the error and ends the filing: the user can then file the extraction
  // again or drop it. When the report fails, the next poll tries the filing and the report again.
  async function fileFailed(wakeup: Wakeup, err: unknown): Promise<void> {
    log(`file extraction ${wakeup.refId}: ${err}`);
    const lasting = err instanceof LinearLastingError;
    const first = fileFailures.get(wakeup.id) ?? now();
    // A first failure in the future means that the clock stepped back. The window then starts again, so a
    // step back does not end the filing before fileGiveUpMs. A lasting error ends the filing at once.
    if (!lasting && now() < first) {
      fileFailures.set(wakeup.id, now());
      return;
    }
    fileFailures.set(wakeup.id, first);
    if (!lasting && !waited(now(), first, fileGiveUpMs)) return;
    // Linear can create the issue and then lose the response. A lasting error comes before Linear
    // creates the issue, so only the other errors need the lookup.
    if (!lasting && (await linkFound(wakeup))) return;
    try {
      await client.extractions.fail(wakeup.refId, { wakeupId: wakeup.id, error: brief(masked(message(err), env)) });
    } catch (e) {
      // 409: the filing of the wakeup ended, and no poll gives the wakeup again.
      if (e instanceof ApiRequestError && e.status === 409) fileFailures.delete(wakeup.id);
      throw e;
    }
    fileFailures.delete(wakeup.id);
  }

  // Before the filing fails, a last lookup finds the issue that Linear created with the id of the
  // extraction. The runner links it and acks the wakeup, so no issue stays in Linear without a link.
  // False when Linear has no such issue. A failed lookup also gives false: the filing then fails, as a
  // pending filing would try again for as long as Linear is down.
  async function linkFound(wakeup: Wakeup): Promise<boolean> {
    let key: string | null;
    try {
      key = await linear.findIssue(wakeup.refId);
    } catch (err) {
      log(`look up the issue of extraction ${wakeup.refId}: ${err}`);
      return false;
    }
    if (!key) return false;
    await client.extractions.link(wakeup.refId, { issue: key });
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
    return true;
  }

  // Sends the reply round of a send-replies wakeup, with no model call (ADR 0025). The PR must be open, its head must be
  // the pinned head or the push sha, and the worktree HEAD must be the push sha. The runner pushes the push sha, posts
  // each reply that is not posted, and resolves each thread with resolve. The API gets each post before the next. A
  // failed check or push posts nothing. A failed post, resolve or record of a post stops the send, and the round fails
  // when work is left. The posted replies stay posted. A failed resolve is work left, so a new Send resolves the
  // thread again. When each reply is posted and each resolve went, the round is sent.
  async function sendReplies(wakeup: Wakeup): Promise<Outcome> {
    const r = await client.runs.get(wakeup.runId);
    const round = (await client.watches.replyRounds(r.watchId!)).find((x) => x.id === wakeup.refId);
    if (!round) throw new Error(`the watch ${r.watchId} has no reply round ${wakeup.refId}`);
    const posted = sentReplies.get(wakeup.id) ?? new Set<string>();
    sentReplies.set(wakeup.id, posted);
    // A send resolves the thread of a posted reply again, so a posted reply with resolve is work left until its
    // resolve goes. A pass after a failed end of the send keeps the resolves of the earlier pass.
    const resolved = resolvedReplies.get(wakeup.id) ?? new Set<string>();
    resolvedReplies.set(wakeup.id, resolved);
    const finish = async (failure: string | null): Promise<Outcome> => {
      const left = round.replies.some(
        (reply) =>
          !reply.dropped &&
          ((reply.postedAt === null && !posted.has(reply.id)) || (reply.resolve && !resolved.has(reply.id))),
      );
      if (failure !== null && !left) {
        log(`send the replies of round ${round.id}: ${masked(failure, env)}. Each reply went out, so the round is sent.`);
      }
      const end =
        failure !== null && left
          ? { status: "failed" as const, error: brief(masked(failure, env), "The send failed with no error text.") }
          : { status: "sent" as const };
      try {
        await client.replyRounds.finish(round.id, { wakeupId: wakeup.id, ...end, posted: [...posted] });
      } catch (err) {
        // 409: the send of the wakeup already ended, and the response was lost.
        if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
      }
      sentReplies.delete(wakeup.id);
      resolvedReplies.delete(wakeup.id);
      return "done";
    };
    // The end of the send acks the wakeup, so a pending wakeup has its round in sending.
    if (round.status !== "sending") throw new Error(`the reply round is ${round.status}, not sending`);
    if (!r.worktree || !r.branch) return finish("The run of the round has no worktree.");
    let cwd: string;
    let prHead: string;
    try {
      cwd = (await liveWorktree(r, r.worktree)).path;
      const pr = await github.prHead({ cwd, url: `https://github.com/${round.repo}/pull/${round.pr}` });
      // A push for a merged or closed PR moves its branch or makes it again, and the replies go on a closed PR.
      if (pr.state !== "OPEN") return finish(`The PR is ${pr.state.toLowerCase()}. The send posts and resolves nothing more.`);
      prHead = pr.head;
      // After a push of an earlier send, the PR head is the push sha.
      if (prHead !== round.headSha && prHead !== round.pushSha) {
        return finish(`The PR moved since ${round.headSha.slice(0, 7)}. Start a new answer round.`);
      }
      if ((await github.head({ cwd, ref: "HEAD" })) !== round.pushSha) {
        return finish("The worktree moved since the drafts were saved.");
      }
      // The checked sha, not HEAD: another run of the watch can commit in the worktree after the check.
      if (prHead !== round.pushSha) await queuedGithub.pushHead({ cwd, branch: r.branch, sha: round.pushSha });
    } catch (err) {
      return finish(message(err));
    }
    // The API sets the postedAt of the reply, so a runner that stops before the end of the send does not post it
    // again. Returns the error of a failed call.
    const record = async (reply: Reply): Promise<string | null> => {
      posted.add(reply.id);
      try {
        await client.replyRounds.posted(round.id, { wakeupId: wakeup.id, replyId: reply.id });
        return null;
      } catch (err) {
        return `The API did not record the reply to ${reply.threadId}: ${message(err)}`;
      }
    };
    for (const reply of round.replies) {
      if (reply.dropped) continue;
      // A posted reply does not go out again, but its resolve does: it can have failed after the post. A resolve of
      // a resolved thread changes nothing.
      const sent = reply.postedAt !== null || posted.has(reply.id);
      if (sent && !reply.resolve) continue;
      // After a failed record, the resolve of the reply goes, but no other reply.
      let unrecorded: string | null = null;
      try {
        if (!sent && reply.body !== "") {
          await github.replyToThread({ cwd, threadId: reply.threadId, body: reply.body });
          unrecorded = await record(reply);
        }
        if (reply.resolve) {
          await github.resolveThread({ cwd, threadId: reply.threadId });
          resolved.add(reply.id);
        }
        if (!sent && reply.body === "") unrecorded = await record(reply);
      } catch (err) {
        return finish(unrecorded ?? message(err));
      }
      if (unrecorded !== null) return finish(unrecorded);
    }
    return finish(null);
  }

  // On success the run is done. A failed step or a drift is stored on the draft, and the run stays waiting.
  // When that report fails, the wakeup stays pending, and the next poll goes on from the step. When the API
  // completed the draft but the response of the ack did not come, the publish is done: the API acked the wakeup.
  async function publish(wakeup: Wakeup): Promise<Outcome> {
    let draft: ScopingDraft;
    try {
      draft = await publishDraft(client, linear, wakeup);
    } catch (err) {
      if (!(err instanceof PublishError)) {
        // The draft is gone: no publish can end the wakeup.
        if (err instanceof ApiRequestError && err.status === 404) await client.wakeups.ack(wakeup.id);
        throw err;
      }
      const error = brief(masked(err.message, env), "The publish failed with no error text.");
      log(`publish ${wakeup.refId}: ${err.step}${err.ref ? ` ${err.ref}` : ""}: ${error}`);
      const read = await client.drafts.get(wakeup.refId);
      if (err.step === "complete" && read.completedAt !== null) {
        log(`publish ${wakeup.refId}: the API completed the draft, so the publish is done`);
        return published(wakeup, read);
      }
      const failure = { step: err.step, ref: err.ref, error, changed: err.changed };
      await client.drafts.failPublish(wakeup.refId, { runId: read.runId, wakeupId: wakeup.id, failure });
      return "waiting";
    }
    return published(wakeup, draft);
  }

  // The end of a publish that completed the draft.
  async function published(wakeup: Wakeup, draft: ScopingDraft): Promise<Outcome> {
    // The store gets the moved issues at once, so the watch page shows Start dev run. A direct upsert of
    // the root would move the sync cursor past the issues that changed in Linear after the last sync.
    const synced = syncIssues(true);
    if (devAfterScoping() === "auto") await queueDevRuns(wakeup, draft, synced);
    return "done";
  }

  // Queues a dev run for each issue that the publish gave a spec and that Linear has in Todo (dev_after_scoping:
  // auto), in the order of publishedIssues with the Linear blockers of the children. The root goes in the watch of
  // the scoping run, a child in its open watch, else in a new watch. The queue waits for a sync of the moved issues,
  // as the API gates a dev run on its issue store. A failed sync, a sync that the check of the Linear team
  // skipped, a stop during the sync or a failed queue logs one line, and the publish stays done. The publish
  // queues once: a click on a completed draft gets 409.
  async function queueDevRuns(wakeup: Wakeup, draft: ScopingDraft, synced: Promise<boolean>): Promise<void> {
    const root = wakeup.refId;
    const issues = publishedIssues(draft);
    if (issues.length === 0) return;
    let keys: string[];
    let statuses: Map<string, string>;
    try {
      if (!(await synced)) {
        const why = stopped() ? "the runner stopped during the sync" : "the sync failed or the check of the Linear team skipped it";
        log(`queue no dev run after the publish of ${root}: ${why}. Start the dev runs by hand.`);
        return;
      }
      statuses = new Map((await readEpic(linear, root)).map((i) => [i.key, i.status]));
      // A Linear relation that the draft does not have also orders the queue, so that a blocker gets its run first.
      // Only an issue in Todo gets a run, so only its blockers can change the order of the runs.
      const todo = issues.length > 1 ? issues.filter((k) => statuses.get(k) === SCOPED_STATUS) : [];
      const blockers = new Map(
        await Promise.all(todo.map(async (k) => [k, (await linear.blockers(k)).map((b) => b.key)] as const)),
      );
      keys = publishedIssues(draft, blockers);
    } catch (err) {
      log(`queue the dev runs after the publish of ${root}: ${message(err)}`);
      return;
    }
    for (const key of keys) {
      try {
        const status = statuses.get(key);
        if (status !== SCOPED_STATUS) {
          log(`queue no dev run of ${key} after the publish of ${root}: it is ${status ?? "not in the epic"}`);
          continue;
        }
        let queued: Run;
        if (key === root) {
          const { watchId } = await client.runs.get(wakeup.runId);
          queued = await client.runs.create({ watchId: watchId!, kind: "dev" });
        } else {
          const open = (await client.watches.list({ issue: key })).find((w) => w.doneAt === null);
          queued = open
            ? await client.runs.create({ watchId: open.id, kind: "dev" })
            : (await client.watches.create({ issue: key, kind: "dev", startedBy: "watchtower" })).run;
        }
        log(`run ${queued.id}: queued a dev run of ${key} after the publish of ${root}`);
      } catch (err) {
        log(`queue a dev run of ${key} after the publish of ${root}: ${message(err)}`);
      }
    }
  }

  // A publish found issues that changed in Linear. The runner reads the epic again, opens the draft with the
  // new members, and gives the agent the changed issues before the message. Thus save_draft accepts a child
  // that came into the epic. The failure stays on the draft, and the publish stops on it. afterTurn clears
  // it. The runner calls afterTurn only after a turn with no error that was not stopped. When the read or
  // the open fails, the agent gets the message only.
  async function withChangedIssues(
    root: string,
    runId: string,
    prompt: string,
  ): Promise<{ prompt: string; afterTurn?: () => Promise<void> }> {
    try {
      const draft = await client.drafts.get(root).catch((err) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      });
      const stored = draft?.publishFailure?.changed ?? [];
      if (!draft || draft.runId !== runId || stored.length === 0) return { prompt };
      const epic = await readEpic(linear, root);
      // The open below takes the new text of every member, so the agent gets every change since the read.
      const changed = [...new Set([...stored, ...changedIssues(draft, epic)])];
      const members = epic.map(epicMember);
      const keys = new Set(epic.map((i) => i.key));
      const left = changed.filter((key) => !keys.has(key));
      await client.drafts.open(root, { runId, members });
      return {
        prompt: [...changedSection(epic.filter((i) => changed.includes(i.key)), left), prompt].join("\n"),
        afterTurn: async () => {
          await client.drafts.readChanges(root, { runId }).catch((err) => log(`clear the changes of ${root}: ${err}`));
        },
      };
    } catch (err) {
      log(`read the changed issues of ${root}: ${err}`);
      return { prompt };
    }
  }

  // Starts the filing of the extraction of the wakeup, when no filing of the wakeup is in progress.
  function file(wakeup: Wakeup): void {
    if (filing.has(wakeup.id)) return;
    const task = fileExtraction(wakeup)
      .catch((err) => fileFailed(wakeup, err))
      .catch((err) => log(`report the failed filing of extraction ${wakeup.refId}: ${err}`))
      .finally(() => filing.delete(wakeup.id));
    filing.set(wakeup.id, task);
  }

  return {
    sendReplies,
    publish,
    withChangedIssues,
    file,
    // The API can end a filing and lose the response, so the runner does not know that it ended. A wakeup that is
    // not in ids, the IDs of the pending wakeups, and that has no filing in progress needs no failure time.
    prune(ids: Set<string>): void {
      for (const id of fileFailures.keys()) if (!ids.has(id) && !filing.has(id)) fileFailures.delete(id);
    },
    // The filings in progress.
    tasks: () => [...filing.values()],
  };
}
