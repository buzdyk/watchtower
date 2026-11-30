import { type Client, type Run, samePr, type UnreadableRunError } from "@watchtower/contract";
import type { Working } from "./agent-turn.ts";
import { message, rawKind, unreadableLine } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import { afterRound } from "./review-range.ts";

// The deps of the queue of a handoff after the end of a turn (createTurns).
export type QueueHandoffDeps = {
  client: Client;
  linear: LinearPort;
  github: GitHubPort;
  // The primary checkout.
  root: string;
  log: (message: string) => void;
};

// Queues one handoff run for each PR of the watch, and one more after each merge run that ends done with commits of
// its own after the newest closed round. That handoff reviews only those commits (ADR 0031). An active handoff run is
// for the PR, and a done one when its statusAt is at or after prOpenedAt. A merged PR gets none. A failed queue logs
// one line, and the run stays done. turnPrUrl: the PR that open_pr gave in the turn, also when the write to the run
// failed. After a merge run, the PR is the PR of the watch.
// The watch can have runs that do not parse. The ended run r can be one of them: the api stored its done. Only dev
// runs and handoff runs change the decision. Another run that does not parse, of the kind dev or handoff or with no
// kind of type string, stops the queue: the runner does not know the state. A run of another kind does not stop it,
// also a kind that only a newer release of the api knows.
export async function queueHandoff(
  { client, linear, github, root, log }: QueueHandoffDeps,
  r: Working,
  turnPrUrl: string | undefined,
): Promise<void> {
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
