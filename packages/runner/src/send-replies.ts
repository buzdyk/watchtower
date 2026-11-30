import { ApiRequestError, type Client, type Reply, type Run, type Wakeup } from "@watchtower/contract";
import type { Outcome } from "./agent-turn.ts";
import { brief, message } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import { masked } from "./run-env.ts";

// The send of the reply rounds of the send-replies wakeups (createWakeupActions).
export function createSendReplies({
  client,
  github,
  queuedGithub,
  env,
  liveWorktree,
  log,
}: {
  client: Client;
  github: GitHubPort;
  // The GitHub port whose pushes wait in the queue of the fetches.
  queuedGithub: GitHubPort;
  env: NodeJS.ProcessEnv;
  // The worktree of the run, made again when the sweep removed it.
  liveWorktree: (r: Run, worktree: string) => Promise<{ path: string; made: boolean }>;
  log: (message: string) => void;
}) {
  // Send-replies wakeup ID to the replies that its send posted, until the API ends the send. The API also has the
  // postedAt of each reply, but a failed call leaves a posted reply with no postedAt: this set stops a second post.
  const sentReplies = new Map<string, Set<string>>();
  // The replies whose resolve went in a send, by wakeup, as sentReplies.
  const resolvedReplies = new Map<string, Set<string>>();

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

  return sendReplies;
}
