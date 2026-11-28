import {
  ApiRequestError,
  type Client,
  type InProgressWatch,
  isClosed,
  isUnfiledBlock,
  type PrStateKind,
  type ReplyRound,
  type ReplyRoundStatus,
  type Team,
  type TeamSettings,
  type WaitingChecks,
} from "@watchtower/contract";
import type { FetchQueue } from "./fetch-queue.ts";
import type { GitHubPort, PrState } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import { createMergeCheck } from "./merge-check.ts";
import { ACTIVE } from "./order.ts";
import { periodic } from "./periodic.ts";
import { createPublishCheck } from "./publish-check.ts";
import { prRepo, type RunnerRepos, staleReason, type TargetPass, targetPrRepo, withPrRepo } from "./repos.ts";
import type { SamePrOfRepo } from "./same-pr.ts";
import { isChecksTeam } from "./team.ts";

// The most base PRs that the merged check follows from the base of a stacked PR.
const MAX_BASE_LEVELS = 5;
// The statuses of a reply round whose fix commits are not on origin yet. A sent or superseded round lets a merge
// run go on, and so does a failed round with each reply posted (unsent()).
const UNSENT_ROUNDS: readonly ReplyRoundStatus[] = ["draft", "sending", "failed"];

// True when a reply round holds a merge run. A send posts only after its push, so a failed round with each reply
// that is not dropped posted has its fix commits on origin: only a resolve is left.
function unsent(round: ReplyRound): boolean {
  if (!UNSENT_ROUNDS.includes(round.status)) return false;
  if (round.status !== "failed") return true;
  const live = round.replies.filter((r) => !r.dropped);
  return live.length === 0 || live.some((r) => r.postedAt === null);
}

// The PR flow of the runner in the background: the merge queue, the merged PRs, the waiting checks, the leftover
// extractions, the merge check (merge-check.ts) and the publish check (publish-check.ts).
export function createPrFlow({
  client,
  team,
  github,
  linear,
  root,
  queue,
  prBase,
  repos,
  samePrOfRepo,
  mergeMs,
  maxMergeRuns,
  settings,
  publishCwd,
  stopped,
  leaseGone,
  now,
  log,
}: {
  client: Client;
  // The team of the runner: the PR flow acts only on the watches of the team. Only the WT runner polls the waiting
  // checks (ADR 0033).
  team: Team;
  github: GitHubPort;
  linear: LinearPort;
  // The primary checkout: git and gh of the merge queue, the merged check and the merge check run there.
  root: string;
  // The merge queue fetches origin in the queue of the fetches.
  queue: FetchQueue;
  prBase: string;
  repos: RunnerRepos | undefined;
  // True when the open PR of a branch is the PR of the watch, by the current repo name and the number (same-pr.ts).
  samePrOfRepo: SamePrOfRepo;
  mergeMs: number;
  maxMergeRuns: number;
  // The settings of the team: merge_main, auto_merge and merge_hold_paths. Each check reads them.
  settings: () => TeamSettings;
  // Without it, the runner publishes no release.
  publishCwd: string | undefined;
  // True after stop() of the runner.
  stopped: () => boolean;
  // True after the abort deadline of the lease, or after a lost lease.
  leaseGone: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  // True when the runner polls the waiting checks: only the WT runner (ADR 0033).
  const checks = isChecksTeam(team);
  // The open watches of the team of the runner. The runner of another team owns the others.
  async function ownWatches(): Promise<InProgressWatch[]> {
    return (await client.inProgress.list()).filter((w) => w.team === team);
  }
  // Checks for open PRs that are behind origin/<prBase> in the background, at most once each mergeMs, and queues a
  // merge run as mergeMain says.
  const queueing = periodic({ name: "merge check", every: mergeMs, run: () => checkMerges(), now, log });
  // The last error of the merge check of each issue. The same error logs once, not on each check.
  const mergeErrors = new Map<string, string>();
  // The branch of each issue that the merge check took from Linear, for a watch where no run has a branch. The
  // branch of an issue in Linear changes when its title changes, so a branch of a run of the watch comes first.
  const mergeBranches = new Map<string, string>();
  // The commits of origin/<branch> and origin/<prBase> of each issue that got no merge run at the last
  // check: its branch had no open PR, another open PR, or a PR whose base is not prBase. GitHub gets no
  // new question, and the log no new line, until one of the two commits moves. base: the base of the PR of the
  // watch at that check, null when the branch had no open PR or another open PR.
  const noOpenPr = new Map<string, { commits: string; base: string | null }>();
  // The count of retargets. A merge check that a retarget passed keeps no entry of a base that is not prBase: gh
  // can give it the base from before the retarget.
  let retargets = 0;
  // The same commits of each issue whose merge had no conflicts at the last check, with mergeMain conflicts.
  // The API and git merge-tree get no new call until one of the two commits moves.
  const noConflicts = new Map<string, string>();
  // The same commits of each issue that Linear gave closed at the last check. The claim fails a merge run of a
  // closed issue (claim.ts), so the check queues none. Linear gets no new read, and the log no new line, until one
  // of the two commits moves.
  const closedIssues = new Map<string, string>();
  // Checks the PRs of the open watches for a merge in the background, at most once each mergeMs, and ends the
  // watch of a merged PR. Then the WT runner polls the watches with waiting checks. mergeMain does not turn it off.
  // Each of the two passes reads the target once, after its list (RunnerRepos).
  const endingMerged = periodic({
    name: "merged check",
    every: mergeMs,
    run: () => {
      const merged = repos?.pass("merged check");
      const waiting = checks ? repos?.pass("waiting checks") : undefined;
      return endMergedWatches(merged)
        .catch((err) => log(`merged check: ${err}`))
        .then(() => (checks ? pollWaitingChecks(waiting).catch((err) => log(`merged check of waiting checks: ${err}`)) : undefined));
    },
    now,
    log,
  });
  // The last line of the check of merged PRs for each watch: a blocked Mark done or an error. The same line
  // logs once.
  const mergedLines = new Map<string, string>();
  // The same for each watch of the poll of waiting checks.
  const waitingLines = new Map<string, string>();
  // The PR URL of each open watch whose PR closed with no merge at the last merged check.
  const closedPrs = new Map<string, string>();
  // The PR state that the merged check last reported to the PR log of the API (POST /watches/:id/pr-state) for each
  // open watch: its PR URL and closed or open. The first check after a start of the runner reports each state once,
  // so a PR that opened again while the runner was down gets its open.
  const reportedPrs = new Map<string, { prUrl: string; state: PrStateKind }>();
  // Runs the merge rule on the PRs of the open watches in the background, at most once each mergeMs, stores each
  // verdict and merges on merge (merge-check.ts).
  const checkingVerdicts = periodic({ name: "merge verdict", every: mergeMs, run: () => mergeCheck.check(), now, log });
  const mergeCheck = createMergeCheck({
    client,
    team,
    github,
    root,
    autoMerge: () => settings().autoMerge,
    holdPaths: () => settings().mergeHoldPaths,
    repos,
    fetchOrigin: queue.fetchOrigin,
    stopped,
    log,
  });
  // The publish check also stops after the abort deadline of the lease, and after a lost lease: another runner can
  // then hold the lease and publish the same release.
  const publishCheck =
    publishCwd === undefined
      ? undefined
      : createPublishCheck({ client, github, linear, root: publishCwd, stopped: () => stopped() || leaseGone(), log });
  // Publishes the done releases to GitHub and Linear in the background, at most once each mergeMs (publish-check.ts,
  // ADR 0026).
  const publishing =
    publishCheck && periodic({ name: "publish", every: mergeMs, run: () => publishCheck.check(), now, log });
  // True after the list of the pass over the unsettled PRs (settlePrs) succeeded: no pass runs again until the next
  // start of the runner. A failed list counts no pass, so the pass runs again at most once each mergeMs.
  let listed = false;
  const settling = periodic({ name: "unsettled PRs", every: mergeMs, run: (signal) => (listed ? Promise.resolve() : settlePrs(signal)), now, log });
  // The last error line of the filing of each leftover extraction. The same line logs once.
  const fileLines = new Map<string, string>();

  // Starts the merge check of queueing, unless mergeMain or maxMergeRuns turns it off.
  async function queueMerges(): Promise<void> {
    if (settings().mergeMain === "never" || maxMergeRuns < 1) return;
    await queueing.kick();
  }

  // A watch gets a merge run when it is not done, has an issue, has no active run, and its PR is the open PR
  // of its branch, has the base prBase, is behind origin/<prBase> and passes mergeMain. No merge run of the
  // watch may have the commit of origin/<prBase> already: a failed merge run does not run again until the base
  // moves. A watch with an active run gets its merge run on a later check, after the run ends.
  async function checkMerges(): Promise<void> {
    // One fetch updates the remote refs of all the worktrees.
    await queue.fetchOrigin(root);
    const baseSha = await github.head({ cwd: root, ref: `origin/${prBase}` });
    if (!baseSha) throw new Error(`origin/${prBase} does not exist.`);
    const watches = await ownWatches();
    // An issue that left the list loses its entries, so that the maps do not grow.
    const issues = new Set(watches.map((w) => w.issue));
    for (const map of [mergeErrors, mergeBranches, noOpenPr, noConflicts, closedIssues]) {
      for (const issue of map.keys()) if (!issues.has(issue)) map.delete(issue);
    }
    let merging = watches.filter((w) => w.latestRun?.kind === "merge" && ACTIVE.includes(w.latestRun.status)).length;
    // Oldest first: the inProgress list is newest first.
    for (const w of [...watches].reverse()) {
      if (stopped() || merging >= maxMergeRuns) return;
      if (!w.issue || !w.prUrl || (w.latestRun && ACTIVE.includes(w.latestRun.status))) continue;
      try {
        if (await queueMerge(w, w.issue, baseSha)) merging++;
        mergeErrors.delete(w.issue);
      } catch (err) {
        const line = `merge check ${w.issue}: ${err}`;
        if (mergeErrors.get(w.issue) !== line) log(line);
        mergeErrors.set(w.issue, line);
      }
    }
  }

  // True when the runner queued a merge run in the watch.
  async function queueMerge(w: InProgressWatch, issue: string, baseSha: string): Promise<boolean> {
    const retargetsAtStart = retargets;
    // w.branch: the branch of the newest run that has one, the PR branch. The newest run can have no branch: it
    // failed before its turn, or it is queued.
    let branch = w.branch ?? mergeBranches.get(issue);
    if (!branch) {
      branch = (await linear.getIssue(issue)).branch;
      mergeBranches.set(issue, branch);
    }
    const head = await github.head({ cwd: root, ref: `origin/${branch}` });
    if (!head) return false;
    if ((await github.behind({ cwd: root, branch, base: prBase })) === 0) return false;
    // The fetch does not prune, so the branch of a merged or closed PR stays on origin.
    const commits = `${head} ${baseSha}`;
    // One value of merge_main for the whole check of the watch. The skip of noConflicts is only for conflicts.
    const { mergeMain } = settings();
    if (mergeMain === "never") return false;
    if (
      noOpenPr.get(issue)?.commits === commits ||
      closedIssues.get(issue) === commits ||
      (mergeMain === "conflicts" && noConflicts.get(issue) === commits)
    ) {
      return false;
    }
    const { runs } = await client.watches.get(w.id);
    if (runs.some((r) => r.kind === "merge" && r.baseSha === baseSha)) return false;
    // The fix commits of an answer run stay local until the user sends its round (ADR 0025). A merge run pushes
    // them, so it waits while the newest round is a draft, sends, or failed before each reply went out. Only an
    // answer run saves a round.
    if (runs.some((r) => r.kind === "answer")) {
      const [round] = await client.watches.replyRounds(w.id);
      if (round && unsent(round)) return false;
    }
    // A merge with no conflicts can wait for the user: "Merge main" on the watch page, or a handoff run.
    if (mergeMain === "conflicts" && !(await github.conflicts({ cwd: root, branch, base: prBase }))) {
      noConflicts.set(issue, commits);
      return false;
    }
    // A merge run works on the PR of the watch, whose base is prBase (ADR 0013). Another open PR of the branch, or
    // another base, fails the run at its start. A failed read of the repo name throws: the check logs it and keeps
    // no noOpenPr, so the next check asks again.
    const open = await github.findOpenPr({ cwd: root, branch });
    if (!open || !w.prUrl || !(await samePrOfRepo(open.url, w.prUrl))) {
      if (open) log(`merge check ${issue}: the open PR of ${branch} is ${open.url}, not the PR of the watch ${w.prUrl}`);
      // A retarget changes the base of the PR, not which PR is open.
      noOpenPr.set(issue, { commits, base: null });
      return false;
    }
    if (open.base !== prBase) {
      log(`merge check ${issue}: the base of ${open.url} is ${open.base}, not ${prBase}`);
      if (retargets === retargetsAtStart) noOpenPr.set(issue, { commits, base: open.base });
      return false;
    }
    noOpenPr.delete(issue);
    // The live issue decides, as at the claim: the in-progress list keeps a watch of a closed issue until it is done.
    const live = await linear.getIssue(issue);
    if (isClosed(live)) {
      log(`merge check ${issue}: ${issue} is ${live.status || "closed"}, no merge run`);
      closedIssues.set(issue, commits);
      return false;
    }
    closedIssues.delete(issue);
    try {
      const r = await client.runs.create({ watchId: w.id, kind: "merge", baseSha });
      log(`run ${r.id}: queued a merge of origin/${prBase} at ${baseSha.slice(0, 7)} into ${branch}`);
      return true;
    } catch (err) {
      // 409: the watch got an active run, or it is done, since the list. A later check tries again.
      if (err instanceof ApiRequestError && err.status === 409) return false;
      throw err;
    }
  }

  async function checkMergedPrs(): Promise<void> {
    await endingMerged.kick();
  }

  async function checkMergeVerdicts(): Promise<void> {
    await checkingVerdicts.kick();
  }

  async function checkPublishes(): Promise<void> {
    await publishing?.kick();
  }

  async function checkUnsettledPrs(): Promise<void> {
    await settling.kick();
  }

  // Each open watch with a PR, also a watch without an issue. The merge marks a watch done once: a watch with
  // mergeDoneAt that the user reopened stays open. A failure for one watch logs, and the next check tries again.
  async function endMergedWatches(pass: TargetPass | undefined): Promise<void> {
    const watches = await ownWatches();
    const ids = new Set(watches.map((w) => w.id));
    for (const id of mergedLines.keys()) if (!ids.has(id)) mergedLines.delete(id);
    for (const id of closedPrs.keys()) if (!ids.has(id)) closedPrs.delete(id);
    for (const id of reportedPrs.keys()) if (!ids.has(id)) reportedPrs.delete(id);
    for (const w of watches) {
      if (stopped()) return;
      if (!w.prUrl || w.mergeDoneAt) continue;
      const name = w.issue ?? `watch ${w.id}`;
      let line: string | null;
      try {
        line = await endMergedWatch(w, w.prUrl, name, pass);
      } catch (err) {
        line = `merged check ${name}: ${err}`;
      }
      if (line && mergedLines.get(w.id) !== line) log(line);
      if (line) mergedLines.set(w.id, line);
      else mergedLines.delete(w.id);
    }
  }

  // The line to log when the watch stays open after the merge of its PR, else null. A watch whose merge the
  // API stored (prMergedAt) gets no new question to GitHub: only the checks of Mark done can still fail.
  // A stacked PR has the branch of another PR as its base. Its merge ends the watch only when its
  // code is on the base of its repo (baseOf): each base PR of the chain merged at or after the PR above it merged
  // into its branch, and the lowest base PR merged into the base. An open stacked PR whose base PR landed gets that base.
  async function endMergedWatch(w: InProgressWatch, prUrl: string, name: string, pass: TargetPass | undefined): Promise<string | null> {
    let mergedAt = w.prMergedAt;
    if (!mergedAt) {
      const pr = await github.prState({ cwd: root, url: prUrl });
      await reportPrState(w.id, prUrl, pr, name);
      if (pr.state === "CLOSED") {
        closedPrs.set(w.id, prUrl);
        return null;
      }
      closedPrs.delete(w.id);
      const at = await baseOf(prUrl, pass);
      if (pr.state === "OPEN" && pr.base === at.base) {
        // GitHub can retarget a stacked PR when it deletes the branch of the merged base PR. The entry of a merge
        // check that saw the old base then stays, because the commits do not move. Without the entry, the next
        // merge check asks GitHub again. An entry of no open PR, or of another open PR, stays. The merge check
        // knows only prBase, so the clean-up applies only to that base.
        const entry = w.issue && at.base === prBase ? noOpenPr.get(w.issue) : undefined;
        if (w.issue && entry?.base && entry.base !== prBase) noOpenPr.delete(w.issue);
        return null;
      }
      if (pr.state === "MERGED" && pr.base === at.base) {
        mergedAt = pr.mergedAt;
      } else {
        // An open PR has no merge time, so the order of the merges does not apply to it.
        const chain = await landing(pr.base, pr.state === "MERGED" ? { url: prUrl, mergedAt: pr.mergedAt } : null, at);
        if (pr.state === "OPEN") {
          if (chain.landed) return await retarget(w, prUrl, at.base, name);
          return chain.line && `merged check ${name}: no retarget of ${prUrl}: ${chain.line}`;
        }
        if (!chain.landed) {
          return chain.line && `merged check ${name}: ${prUrl} merged into ${pr.base}, but the watch stays open: ${chain.line}`;
        }
        mergedAt = chain.mergedAt;
      }
    }
    const { watch, blocked } = await client.watches.merged(w.id, { prUrl, mergedAt });
    if (blocked && isUnfiledBlock(blocked)) await fileLeftovers(w.id, prUrl, name);
    if (blocked) return `merged check ${name}: ${prUrl} merged, but the watch stays open: ${blocked}`;
    if (watch.mergeDoneAt) log(`merged check ${name}: ${prUrl} merged, so the watch is done`);
    return null;
  }

  // Reports the state of the PR of the watch to its PR log when it is not the state that the runner last reported:
  // closed for a PR closed with no merge, open for a PR that is open or merged. at is the close time of GitHub for a
  // close (closeTime), and the time of the check for an open. A failed report logs and gives false, and the next check
  // reports again.
  async function reportPrState(watchId: string, prUrl: string, pr: PrState & { closedAt: string | null }, name: string): Promise<boolean> {
    const state: PrStateKind = pr.state === "CLOSED" ? "closed" : "open";
    const last = reportedPrs.get(watchId);
    if (last?.prUrl === prUrl && last.state === state) return true;
    try {
      const at = state === "closed" ? closeTime(pr) : new Date(now()).toISOString();
      await client.watches.prState(watchId, { prUrl, state, at });
      reportedPrs.set(watchId, { prUrl, state });
      return true;
    } catch (err) {
      log(`merged check ${name}: report of ${prUrl} ${state}: ${err}`);
      return false;
    }
  }

  // The watches with a PR and waiting checks (ADR 0024). A failure for one watch logs, and the next check tries again.
  async function pollWaitingChecks(pass: TargetPass | undefined): Promise<void> {
    if (stopped()) return;
    const items = await client.checks.waiting();
    const ids = new Set(items.map((w) => w.watchId));
    for (const id of waitingLines.keys()) if (!ids.has(id)) waitingLines.delete(id);
    for (const w of items) {
      if (stopped()) return;
      let line: string | null;
      try {
        line = await pollWaiting(w, pass);
      } catch (err) {
        line = `merged check watch ${w.watchId}: ${err}`;
      }
      if (line && waitingLines.get(w.watchId) !== line) log(line);
      if (line) waitingLines.set(w.watchId, line);
      else waitingLines.delete(w.watchId);
    }
  }

  // The line to log for a watch with waiting checks, else null. Only a release of Watch Tower runs a check. A PR of
  // another repo by its current name or of a repo that gives 404 drops its checks, after a read of the target in the
  // pass. A stale PR (targetPrRepo) waits for the next pass. A done watch with an old name of the target gets the URL
  // with the current name, as GitHub gives it, so that a release lists it. An open watch keeps its URL. For a done
  // watch with no known merge, a closed PR goes to the PR log and drops its checks, and a merge (also through a chain)
  // sets prMergedAt.
  async function pollWaiting({ watchId, prUrl, doneAt, prMergedAt }: WaitingChecks, pass: TargetPass | undefined): Promise<string | null> {
    if (!prUrl) return null;
    const name = `watch ${watchId}`;
    const { current, target, stale } = await targetPrRepo(prUrl, pass, (repo) => github.repoInfo({ cwd: root, repo }));
    if (stale) return `merged check ${name}: ${staleReason(prUrl, stale)}, so its checks wait for the next check`;
    if (current && current.repo !== target) return drop(watchId, prUrl, "other-repo", name);
    if (doneAt && current?.repo && prRepo(prUrl) !== current.repo) {
      const renamed = await rename(watchId, prUrl, current.gitHubName ?? current.repo, name);
      if (!renamed) return null;
      prUrl = renamed;
    }
    if (!doneAt || prMergedAt) return null;
    const pr = await github.prState({ cwd: root, url: prUrl });
    // The close goes to the PR log before the drop: a failed report keeps the checks, so the next check reports again.
    if (pr.state === "CLOSED") return (await reportPrState(watchId, prUrl, pr, name)) ? drop(watchId, prUrl, "closed", name) : null;
    if (pr.state !== "MERGED") return null;
    const landed = await landedAt(prUrl, pr, pass);
    if (!landed.landed) return landed.line && `merged check ${name}: ${prUrl} merged into ${pr.base}, but its release checks wait: ${landed.line}`;
    await client.watches.merged(watchId, { prUrl, mergedAt: landed.mergedAt });
    log(`merged check ${name}: ${prUrl} of the done watch merged, so a release after the merge starts its release checks`);
    return null;
  }

  // The close time of a closed PR, as GitHub gives it. The PR log keeps the first close, so each write of a close takes
  // this time, not the time of the check. The GitHub port gives a close time for each closed PR.
  function closeTime(pr: { closedAt: string | null }): string {
    if (!pr.closedAt) throw new Error("GitHub gave no close time");
    return pr.closedAt;
  }

  // The time that the code of a merged PR landed on the base of its repo (baseOf): the merge time of the PR, or for a
  // stacked PR the time that its chain of base PRs landed (landing). Not landed: the line of why, or null.
  async function landedAt(
    prUrl: string,
    pr: { mergedAt: string; base: string },
    pass: TargetPass | undefined,
  ): Promise<{ landed: true; mergedAt: string } | { landed: false; line: string | null }> {
    const at = await baseOf(prUrl, pass);
    if (pr.base === at.base) return { landed: true, mergedAt: pr.mergedAt };
    return landing(pr.base, { url: prUrl, mergedAt: pr.mergedAt }, at);
  }

  // One pass at the start of the runner over the done watches of the team whose current PR has no merge and no close
  // in the PR log (WT-1056). The merged check reads only the PRs of open watches, and the poll of waiting checks only
  // the PRs of done watches with waiting release checks, so these PRs stay open in the Path without the pass. A merge
  // goes to POST /watches/:id/merged with the rule of pollWaiting, a close to the PR log with the close time of
  // GitHub. An open PR gets no write. A failure for one watch logs, and the pass goes on with the next watch.
  async function settlePrs(signal: AbortSignal): Promise<void> {
    const items = await client.watches.unsettledPrs({ team });
    listed = true;
    const pass = items.length > 0 ? repos?.pass("unsettled PRs") : undefined;
    let merged = 0;
    let closed = 0;
    for (const { watchId, prUrl } of items) {
      if (stopped() || signal.aborted) return;
      const name = `watch ${watchId}`;
      try {
        const pr = await github.prState({ cwd: root, url: prUrl });
        if (pr.state === "CLOSED") {
          await client.watches.prState(watchId, { prUrl, state: "closed", at: closeTime(pr) });
          closed++;
        } else if (pr.state === "MERGED") {
          const landed = await landedAt(prUrl, pr, pass);
          if (!landed.landed) {
            if (landed.line) log(`unsettled PRs ${name}: ${prUrl} merged into ${pr.base}, but no merge goes to the PR log: ${landed.line}`);
            continue;
          }
          // The API writes nothing for another PR of the watch, a watch that a merge ended, or a merge that it has: it
          // gives the watch with its own prMergedAt.
          const { watch } = await client.watches.merged(watchId, { prUrl, mergedAt: landed.mergedAt });
          if (watch.prMergedAt !== null && Date.parse(watch.prMergedAt) === Date.parse(landed.mergedAt)) merged++;
        }
      } catch (err) {
        log(`unsettled PRs ${name}: ${prUrl}: ${err}`);
      }
    }
    if (items.length > 0) log(`unsettled PRs: read ${items.length} PRs of done watches: ${merged} merged, ${closed} closed`);
  }

  // Sets the PR URL of the watch to the URL with the current name of its repo, and gives that URL. The watch keeps
  // prOpenedAt. Null when the PR of the watch is another URL now: the next poll reads that URL. The API writes only
  // while the stored URL is still prUrl (expectedPrUrl), so a PR that a turn sets after the read stays.
  async function rename(watchId: string, prUrl: string, repo: string, name: string): Promise<string | null> {
    const { watch } = await client.watches.getReadable(watchId);
    if (watch.prUrl !== prUrl) return null;
    const url = withPrRepo(prUrl, repo);
    const set = await client.watches.setPr(watchId, { prUrl: url, ...(watch.prOpenedAt && { openedAt: watch.prOpenedAt }), expectedPrUrl: prUrl });
    if (set.prUrl !== url) return null;
    log(`merged check ${name}: the repo of ${prUrl} is now ${repo}, so the watch gets the PR URL ${url}`);
    return url;
  }

  // Drops the waiting checks of the watch for the reason, with one line for the checks that the API dropped.
  async function drop(watchId: string, prUrl: string, reason: "closed" | "other-repo", name: string): Promise<null> {
    const dropped = await client.watches.dropChecks(watchId, { prUrl, reason });
    const why = reason === "closed" ? "closed without a merge" : "is in another repo than Watch Tower";
    const n = dropped.length;
    if (n > 0) log(`merged check ${name}: ${prUrl} ${why}, so the runner dropped ${n} waiting release ${n === 1 ? "check" : "checks"}`);
    return null;
  }

  // The base that a PR merges into, and the repo of its chain of base PRs (ADR 0024). A PR of the target repo, by its
  // current name and the read of the target in the pass (targetPrRepo), gets prBase and its chain is read in root. A
  // PR of another repo gets the default branch of its repo and its chain is read there. No target or a URL that is not
  // a GitHub PR: prBase. A 404 of the repo or a stale PR throws, and the next check tries again.
  async function baseOf(prUrl: string, pass: TargetPass | undefined): Promise<{ base: string; repo?: string }> {
    const { current, target, stale } = await targetPrRepo(prUrl, pass, (repo) => github.repoInfo({ cwd: root, repo }));
    if (stale) throw new Error(staleReason(prUrl, stale));
    if (!current || current.repo === target) return { base: prBase };
    if (current.repo === null) throw new Error(`gh api gave HTTP 404 for the repo of ${prUrl}`);
    return { base: current.defaultBranch!, repo: current.repo };
  }

  // Sets the base of an open stacked PR to the base of its repo (baseOf), after its base PR landed. The merge queue
  // of queueMerges then applies to a PR of the target repo. The line of a failure, else null: the next check tries again.
  async function retarget(w: InProgressWatch, prUrl: string, base: string, name: string): Promise<string | null> {
    try {
      await github.retargetPr({ cwd: root, url: prUrl, base });
    } catch (err) {
      return `merged check ${name}: retarget of ${prUrl} to ${base} failed: ${err}`;
    }
    // The merge check kept "no open PR on prBase" for the commits of the branch and of prBase. The new base does
    // not change them, so the next merge check asks GitHub again.
    retargets++;
    if (w.issue) noOpenPr.delete(w.issue);
    log(`merged check ${name}: the base PR of ${prUrl} landed, so the runner retargets it to ${base}`);
    return null;
  }

  // Follows the chain of base PRs from the branch until a PR merged into the base: prBase, or at.base for the
  // branches of at.repo. landed: the merge time of that PR. Else a line for the log, or null while a base PR is open: a later check looks again. The walk
  // stops after MAX_BASE_LEVELS levels, or at a branch that it saw before, so that a cycle of bases cannot loop.
  // child is the PR that merged into the branch, null for an open PR. A base PR carries the code of the child
  // only when the child merged at or before the base PR merged.
  async function landing(
    branch: string,
    child: { url: string; mergedAt: string } | null,
    at: { base: string; repo?: string } = { base: prBase },
  ): Promise<{ landed: true; mergedAt: string } | { landed: false; line: string | null }> {
    const seen = new Set<string>();
    for (let level = 0; level < MAX_BASE_LEVELS; level++) {
      if (seen.has(branch)) return { landed: false, line: `the chain of base PRs comes back to ${branch}` };
      seen.add(branch);
      const step = carrier(branch, child, await github.branchPrs({ cwd: root, branch, repo: at.repo }), at.base);
      if (!step.pr) return { landed: false, line: step.line };
      const pr = step.pr;
      child = { url: pr.url, mergedAt: pr.mergedAt };
      if (pr.base === at.base) return { landed: true, mergedAt: pr.mergedAt };
      branch = pr.base;
    }
    return { landed: false, line: `the chain of base PRs has more than ${MAX_BASE_LEVELS} levels` };
  }

  // The merged PR of the branch that carries the code of the child to the next base. prs: the PRs of the branch,
  // newest first. A merged child: the earliest PR that merged at or after the child. An open child: the newest
  // merged PR, only when no PR of the branch is open: an open PR can carry new commits that a retarget would show
  // in the diff of the child. Else a line for the log, or null while the code of the child can still land.
  function carrier(
    branch: string,
    child: { url: string; mergedAt: string } | null,
    prs: Array<PrState & { url: string; base: string }>,
    base: string,
  ): { pr: { url: string; mergedAt: string; base: string }; line?: never } | { pr?: never; line: string | null } {
    const merged = prs.flatMap((pr) => (pr.state === "MERGED" ? [{ url: pr.url, mergedAt: pr.mergedAt, base: pr.base }] : []));
    const newestMerged = merged[0];
    const open = prs.find((pr) => pr.state === "OPEN");
    if (child) {
      const childAt = Date.parse(child.mergedAt);
      let earliest: (typeof merged)[number] | undefined;
      for (const pr of merged) {
        const at = Date.parse(pr.mergedAt);
        if (at >= childAt && (!earliest || at < Date.parse(earliest.mergedAt))) earliest = pr;
      }
      if (earliest) return { pr: earliest };
      if (open) return { line: null };
      if (newestMerged) {
        return {
          line: `${child.url} merged into ${branch} after the PR of ${branch} merged into ${newestMerged.base}, so its code is not on ${base}`,
        };
      }
    } else {
      if (open && newestMerged) return { line: `${branch} has the open PR ${open.url}, so its code can change` };
      if (open) return { line: null };
      if (newestMerged) return { pr: newestMerged };
    }
    const newest = prs[0];
    if (!newest) return { line: `${branch} has no PR` };
    return { line: `the PR of ${branch}, ${newest.url}, closed without a merge` };
  }

  // Files each leftover extraction of the watch of a merged PR to Backlog, in the team of the extraction
  // (ADR 0016). Only an unfiled extraction that is not filing and has no error: the runner files it once, and
  // after a failed filing the user files or drops it. The link of the issue lets a later check close the watch.
  async function fileLeftovers(watchId: string, prUrl: string, name: string): Promise<void> {
    for (const e of await client.watches.extractions(watchId)) {
      if (stopped()) return;
      if (e.status !== "unfiled" || e.filing || e.error) continue;
      // An extraction with no body gets only the line, with no empty lines before it.
      const line = `Filed by Watch Tower when ${prUrl} merged.`;
      try {
        // leftover: the API files only an unfiled extraction, so a drop since the list stays, and it records
        // the action as of "watchtower", not of the user.
        await client.extractions.file(e.id, { body: e.body.trim() ? `${e.body}\n\n${line}` : line, leftover: true });
      } catch (err) {
        // 409: the user or Jev filed, dropped or fixed the extraction since the list. Another error logs, and the
        // runner goes on to the next extraction. The next check tries this extraction again. The same error
        // line logs once.
        if (err instanceof ApiRequestError && err.status === 409) {
          fileLines.delete(e.id);
        } else {
          const errLine = `merged check ${name}: file extraction ${e.id}: ${err}`;
          if (fileLines.get(e.id) !== errLine) log(errLine);
          fileLines.set(e.id, errLine);
        }
        continue;
      }
      fileLines.delete(e.id);
      log(`merged check ${name}: ${prUrl} merged, so the runner files extraction ${e.id} to Backlog`);
    }
  }

  return {
    queueMerges,
    checkMergedPrs,
    checkMergeVerdicts,
    checkPublishes,
    checkUnsettledPrs,
    // True when the last merged check saw the PR of the watch closed with no merge.
    closedPr: (watchId: string, prUrl: string) => closedPrs.get(watchId) === prUrl,
    // Aborts the checks, and waits for them.
    async stop(): Promise<void> {
      await Promise.all([queueing.stop(), endingMerged.stop(), checkingVerdicts.stop(), publishing?.stop(), settling.stop()]);
    },
  };
}
