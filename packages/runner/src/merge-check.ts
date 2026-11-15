import {
  type AutoMerge,
  type Client,
  type InProgressWatch,
  type MergeInput,
  mergeVerdict,
  type MergeVerdict,
  type Review,
  type Run,
  samePr,
  type Team,
} from "@watchtower/contract";
import { type GitHubPort, HeadMovedError, type PrMergeInput } from "./github.ts";
import { ACTIVE } from "./order.ts";
import { isTestPrUrl } from "./pr-url.ts";
import { type CurrentPrRepo, type RunnerRepos, staleReason, type TargetPass, targetPrRepo, withPrRepo } from "./repos.ts";

// The merge check (ADR 0021): for each open watch with a PR that is not merged and no active run, the runner gathers
// the input of the merge rule, stores the verdict on the watch and merges on merge. A closed PR gets a hold. Agents
// never merge: only this check calls mergePr, with the token of the runner process. The merged-PR check then ends
// the watch (ADR 0016).
export function createMergeCheck({
  client,
  team,
  github,
  root,
  autoMerge,
  holdPaths,
  testPr = () => null,
  repos,
  fetchOrigin,
  stopped,
  log,
}: {
  client: Client;
  // The team of the runner: the check acts only on the watches of the team (ADR 0033).
  team: Team;
  github: GitHubPort;
  // The checkout that gh runs in.
  root: string;
  // auto_merge, merge_hold_paths and release_test_pr of the settings of the team: each check of a watch reads them.
  autoMerge: () => AutoMerge;
  holdPaths: () => string[];
  // The test PR of release_test_pr (ADR 0027), with its owner/repo in lower case, or null for the number only. The
  // check holds it: a check run starts handoff runs on it, and a merge changes the base.
  testPr?: () => { pr: number; repo: string | null } | null;
  // The repo of root: target() is its owner/repo in lower case, or null when the runner cannot read it. git reads the
  // commits after the round in root, so the check reads them only for a PR of this repo. Each pass reads the target
  // once, after its list (targetPrRepo). Without it, or with a null target, each PR is of root, as in baseOf of
  // pr-flow.ts.
  repos?: RunnerRepos | undefined;
  // Fetches origin in root, in the queue of the fetches. The check fetches when git does not find the commits after
  // the round, or finds commits with changes of their own: root can have an old PR head or an old origin/<base>.
  fetchOrigin: (cwd: string) => Promise<void>;
  stopped: () => boolean;
  log: (message: string) => void;
}) {
  // The last line of each watch: a failed read or write. The same line logs once.
  const lines = new Map<string, string>();
  // The head of each watch whose merge failed for a reason other than a moved head, and the reason of its hold. At
  // that head the hold is the verdict: the check does not try the same merge each minute, and a wait does not
  // replace the hold. A failed write of the hold is written on the next check. A new head, a PR that is not open or
  // a restart clears it.
  const failedMerges = new Map<string, { headSha: string; reason: string }>();
  // The round head and the PR head of each watch at the last fetch for its commits after the round that did not fail.
  // The check fetches again only when one of the two moves.
  const fetchedHeads = new Map<string, string>();

  // One pass over the open watches of the team. A failure for one watch logs, and the next pass tries again.
  async function check(): Promise<void> {
    const pass = repos?.pass("merge verdict");
    const watches = (await client.inProgress.list()).filter((w) => w.team === team);
    const ids = new Set(watches.map((w) => w.id));
    for (const map of [lines, failedMerges, fetchedHeads]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    for (const w of watches) {
      if (stopped()) return;
      // A merged PR goes to the merged-PR check. A watch with an active run gets no check: the run can push.
      if (!w.prUrl || w.prMergedAt || (w.latestRun && ACTIVE.includes(w.latestRun.status))) continue;
      const name = w.issue ?? `watch ${w.id}`;
      let line: string | null;
      try {
        line = await checkWatch(w, w.prUrl, name, pass);
      } catch (err) {
        line = `merge verdict ${name}: ${err}`;
      }
      if (line && lines.get(w.id) !== line) log(line);
      if (line) lines.set(w.id, line);
      else lines.delete(w.id);
    }
  }

  // The line to log when the check of the watch failed, else null. A failed read keeps the stored verdict.
  async function checkWatch(w: InProgressWatch, prUrl: string, name: string, pass: TargetPass | undefined): Promise<string | null> {
    const pr = await github.prMergeInput({ cwd: root, url: prUrl });
    // The check covers a PR that is not merged. A merged PR, by this check or by a person: the merged-PR check ends
    // the watch. The rule holds a closed PR, so its verdict is the hold one time, and then the same verdict.
    if (pr.state === "MERGED") return null;
    // The hold of a failed merge is for an open PR. A closed PR gets the hold of the rule, also at the same head.
    if (pr.state !== "OPEN" || failedMerges.get(w.id)?.headSha !== pr.headSha) failedMerges.delete(w.id);
    const failed = failedMerges.get(w.id);
    // The repo of the PR by its current name (WT-691), read once for the gate of the test PR and for the commits after
    // the round, and compared with the read of the target in the pass. A URL with an old name of the target is of the
    // target. A failed read logs, and the PR holds. A stale PR holds: it can be the test PR after a rename (WT-900).
    let repoNow: RepoNow;
    let nameError: string | null = null;
    try {
      repoNow = await targetPrRepo(prUrl, pass, (repo) => github.repoInfo({ cwd: root, repo }));
    } catch (err) {
      repoNow = { current: null, target: (await pass?.read())?.target ?? null, stale: null };
      nameError = `the runner cannot read the current name of the repo of ${prUrl}: ${err instanceof Error ? err.message : String(err)}`;
      log(`merge verdict ${name}: ${nameError}`);
    }
    // The test PR of release_test_pr gets a hold, also when the rule gives merge (ADR 0027). The gate compares the
    // current name, so a URL with an old name of the target is the test PR. testPr gives the last target of the runner,
    // and another pass can read a new name of the target during this pass. So the gate holds the PR when its repo is
    // that target or the target of the read of this pass. Without one of the two, the gate holds each PR with the
    // number of the test PR: the PR can be of another repo, so the reason does not say that it is the test PR.
    const test = testPr();
    const gateUrl = repoNow.current?.repo ? withPrRepo(prUrl, repoNow.current.repo) : prUrl;
    const testRepos = test ? [test.repo, repoNow.target].filter((repo) => isTestPrUrl(gateUrl, test.pr, repo)) : [];
    const rule = async (): Promise<MergeVerdict> => {
      const v = await ruleVerdict(w, prUrl, name, pr, nameError === null ? repoNow : undefined);
      return nameError !== null && v.decision === "merge" ? { decision: "hold", reasons: [nameError] } : v;
    };
    const verdict =
      test && testRepos.length > 0
        ? { decision: "hold" as const, reasons: [testHold({ pr: test.pr, repo: testRepos.find((repo) => repo !== null) ?? null })] }
      : repoNow.stale
        ? { decision: "hold" as const, reasons: [staleReason(prUrl, repoNow.stale)] }
      : failed
        ? { decision: "hold" as const, reasons: [failed.reason] }
        : await rule();
    // The verdict is stored before the merge: a merge always has its verdict on the watch.
    if (!sameVerdict(w.mergeVerdict, verdict, pr.headSha)) {
      const stored = await client.watches.mergeVerdict(w.id, { prUrl, ...verdict, headSha: pr.headSha });
      // The user set a new PR during the check: the API wrote nothing, and the check merges nothing.
      if (!stored.prUrl || !samePr(stored.prUrl, prUrl)) return `merge verdict ${name}: no write: the PR of the watch is not ${prUrl}`;
      log(`merge verdict ${name}: ${verdict.decision} at ${pr.headSha.slice(0, 7)}${verdict.reasons.length ? `: ${verdict.reasons.join("; ")}` : ""}`);
    }
    // With auto_merge never, the rule gives no merge. The check of the config also stops a merge.
    if (verdict.decision !== "merge" || autoMerge() !== "rules") return null;
    // The pass reads the list of the watches once, and the user can start a run or set a new PR during the pass. So
    // the check reads the watch again directly before the merge.
    const current = await client.watches.get(w.id);
    if (!current.prUrl || !samePr(current.prUrl, prUrl)) return `merge verdict ${name}: no merge: the PR of the watch is not ${prUrl}`;
    const active = current.runs.find((r) => ACTIVE.includes(r.status));
    if (active) return `merge verdict ${name}: no merge: the ${active.kind} run ${active.id} is ${active.status}`;
    try {
      await github.mergePr({ cwd: root, url: prUrl, headSha: pr.headSha });
    } catch (err) {
      // A push after the read: the next check reads the new head.
      if (err instanceof HeadMovedError) return `merge verdict ${name}: no merge: ${err.message}`;
      // The error is logged before the write of the hold: a failed write does not lose it.
      const reason = `the merge failed: ${err instanceof Error ? err.message : String(err)}`;
      failedMerges.set(w.id, { headSha: pr.headSha, reason });
      log(`merge verdict ${name}: no merge at ${pr.headSha.slice(0, 7)}: ${reason}`);
      await client.watches.mergeVerdict(w.id, { prUrl, decision: "hold", reasons: [reason], headSha: pr.headSha });
      return `merge verdict ${name}: hold at ${pr.headSha.slice(0, 7)}: ${reason}`;
    }
    log(`merge verdict ${name}: merged ${prUrl} at ${pr.headSha.slice(0, 7)}`);
    return null;
  }

  // The verdict of the merge rule on the PR. current is the repo of the PR by its current name and the target that it
  // was compared with (targetPrRepo), or undefined when the runner cannot read it.
  async function ruleVerdict(w: InProgressWatch, prUrl: string, name: string, pr: PrMergeInput, current: RepoNow | undefined): Promise<MergeVerdict> {
    const round = await newestRound(prUrl);
    const { checks, files, ...facts } = pr;
    const covers = round?.coversSha ?? null;
    const ownCommits = covers === null || covers === pr.headSha ? [] : await commitsAfter(w.id, name, current, covers, pr);
    const reviewer = round === null ? null : await reviewerRun(w.id, round.reviewerRunId);
    return mergeVerdict({ pr: facts, checks, round, reviewer, ownCommits, files, openQuestions: w.openQuestions, config: { autoMerge: autoMerge(), holdPaths: holdPaths() } });
  }

  // The commits after the round with changes of their own. root can miss the PR head or have an old origin/<base>, so
  // a result that is not empty gets one fetch and a second read, one time for each pair of heads. A PR of another repo
  // than root, by the current name of its repo, or of a repo that gives 404, holds: root does not have its commits. A
  // failed read of the name (current undefined) or of git, or a failed fetch, holds. A failed fetch is not counted, so
  // the next check fetches again.
  async function commitsAfter(watchId: string, name: string, repoNow: RepoNow | undefined, from: string, pr: PrMergeInput): Promise<string[] | null> {
    if (repoNow === undefined) return null;
    if (repoNow.current && repoNow.current.repo !== repoNow.target) return null;
    const input = { cwd: root, from, to: pr.headSha, base: pr.base };
    const own = await readOwnCommits(name, input);
    const key = `${from} ${pr.headSha}`;
    if ((own !== null && own.length === 0) || fetchedHeads.get(watchId) === key) return own;
    try {
      await fetchOrigin(root);
    } catch (err) {
      log(`merge verdict ${name}: the fetch for the commits after the round failed: ${err instanceof Error ? err.message : String(err)}`);
      return own;
    }
    fetchedHeads.set(watchId, key);
    return readOwnCommits(name, input);
  }

  // The commits after the round with changes of their own, or null when git fails: the rule holds.
  async function readOwnCommits(name: string, input: { cwd: string; from: string; to: string; base: string }): Promise<string[] | null> {
    try {
      return await github.ownCommits(input);
    } catch (err) {
      log(`merge verdict ${name}: git cannot read the commits after the round: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // The status of the reviewer run of the round, and whether it handed back the PR, or otherWatch when the run is not a
  // run of the watch: the rule holds. A failed read throws: the check keeps the stored verdict and logs one line.
  async function reviewerRun(watchId: string, runId: string): Promise<MergeInput["reviewer"]> {
    let run: Run;
    try {
      run = await client.runs.get(runId);
    } catch (err) {
      throw new Error(`the runner cannot read the reviewer run ${runId} of the round: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (run.watchId !== watchId) return { otherWatch: true };
    return { status: run.status, handedBack: run.handedBack };
  }

  // The newest review round of the PR. The rounds name the repo as owner/name and the PR by its number.
  async function newestRound(prUrl: string): Promise<Review | null> {
    const match = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)$/.exec(prUrl);
    if (!match) throw new Error(`${prUrl} is not a GitHub pull request URL`);
    const rounds = await client.reviews.list({ repo: match[1]!, pr: Number(match[2]) });
    return rounds[0] ?? null;
  }

  return { check };
}

type RepoNow = { current: CurrentPrRepo; target: string | null; stale: "failed" | "waited" | null };

function sameVerdict(stored: InProgressWatch["mergeVerdict"], verdict: MergeVerdict, headSha: string): boolean {
  return (
    stored !== null &&
    stored.decision === verdict.decision &&
    stored.headSha === headSha &&
    stored.reasons.length === verdict.reasons.length &&
    stored.reasons.every((reason, i) => reason === verdict.reasons[i])
  );
}

// The reason of the hold of the test PR (ADR 0027).
function testHold({ pr, repo }: { pr: number; repo: string | null }): string {
  return repo === null
    ? `the runner cannot read the target repo, so it does not merge a PR with the number of the test PR #${pr} of release_test_pr (ADR 0027)`
    : `PR #${pr} is the test PR of release_test_pr: the runner does not merge it (ADR 0027)`;
}
