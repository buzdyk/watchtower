import type { AutoMerge, InProgressWatch, Review } from "@watchtower/contract";
import { fixedSettings } from "../src/config.ts";
import { describe, expect, it } from "vitest";
import { createGitHub, HeadMovedError, MergePendingError, MergeRetryError } from "../src/github.ts";
import { createRunner, type RunnerDeps } from "../src/runner.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, fixedRepos, HEAD_SHA, review, run, type Script, storeSettings, watchWithRuns, memoryBundleFs, fakeProcesses } from "./fakes.ts";

const idle: Script = async function* () {};
const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
const at = "2026-10-23T10:00:00.000Z";

const watchRow = (over: Partial<InProgressWatch> = {}): InProgressWatch => ({
  id: "w1",
  issue: "WT-12",
  team: "WT",
  createdAt: run().createdAt,
  doneAt: null,
  prUrl,
  prOpenedAt: run().createdAt,
  prMergedAt: null,
  mergeDoneAt: null,
  mergeVerdict: null,
  startedBy: null,
  startedVia: null,
  fullHandoff: false,
  testPr: false,
  issueTitle: "Store the runs",
  issueStatus: "In Review",
  runCount: 1,
  doneRuns: 1,
  latestRun: run({ kind: "handoff", status: "done" }),
  branch: null,
  openQuestions: 0,
  unfiledExtractions: 0,
  messageWaits: false,
  ...over,
});

// A round that the reviewer closed at the PR head, with no finding.
const closedRound = (): Review => ({ ...review(), pr: 9, headSha: HEAD_SHA, coversSha: HEAD_SHA, findings: [] });

// A runner with a clock that the test moves. mergeMain is never, so only the merge check asks GitHub about the PR.
// settings null: the runner gets no settings, so it uses the defaults of its team.
function setup(
  rows: InProgressWatch[],
  {
    autoMerge = "rules",
    repos,
    team = "WT",
    settings,
  }: { autoMerge?: AutoMerge; repos?: RunnerDeps["repos"]; team?: string; settings?: RunnerDeps["settings"] | null } = {},
) {
  let now = 0;
  const lines: string[] = [];
  const { fake, client } = fakeClient();
  const github = fakeGitHub(prUrl);
  const q = fakeQuery(idle);
  const runner = createRunner({
    processes: fakeProcesses(),
    team,
    bundleFs: memoryBundleFs(),
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(),
    github,
    worktrees: fakeWorktrees(),
    settings: settings === null ? undefined : (settings ?? fixedSettings(team, { mergeMain: "never", autoMerge })),
    ...(repos ? { repos } : {}),
    now: () => now,
    log: (line) => lines.push(line),
  });
  fake.inProgress.list.mockResolvedValue(rows);
  // The watch that the check reads again before a merge: the same PR, and no active run.
  fake.watches.get.mockImplementation(async (id) => watchWithRuns({ id, prUrl, runs: [run({ watchId: id, kind: "handoff", status: "done" })] }));
  fake.reviews.list.mockResolvedValue([closedRound()]);
  // The reviewer run of the round (run2): a done handoff run of the watch.
  fake.runs.get.mockImplementation(async (id) => run({ id, watchId: "w1", kind: "handoff", status: "done" }));
  const later = () => (now += 60_000);
  return { fake, github, runner, lines, later };
}

describe("the merge check", () => {
  // ADR 0033: the merge verdict and the auto-merge act only on the watches of the team of the runner.
  it("checks and merges only the watches of the team of the runner", async () => {
    const ns = watchRow({ id: "w-ns", issue: "NS-4", team: "NS" });
    const wt = setup([ns, watchRow()]);
    await wt.runner.checkMergeVerdicts();
    expect(wt.fake.watches.mergeVerdict.mock.calls.map((c) => c[0])).toEqual(["w1"]);
    expect(wt.github.mergePr).toHaveBeenCalledTimes(1);
    const other = setup([ns, watchRow()], { team: "NS" });
    await other.runner.checkMergeVerdicts();
    expect(other.fake.watches.mergeVerdict.mock.calls.map((c) => c[0])).toEqual(["w-ns"]);
  });

  // ADR 0036, Team: a runner with no settings holds the CI and devcontainer paths of another team, not the WT list.
  it("with no settings, holds a PR of another team with the hold paths of that team", async () => {
    const { fake, github, runner } = setup([watchRow({ issue: "NS-4", team: "NS" })], { team: "NS", settings: null });
    const input = await github.prMergeInput({ cwd: "/repo", url: prUrl });
    github.prMergeInput.mockResolvedValue({ ...input, files: [".github/workflows/ci.yml", "packages/runner/src/run-env.ts"] });
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons: ["the PR touches hold paths: .github/workflows/ci.yml"], headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("stores the merge verdict first, then merges at the head that it read", async () => {
    const { fake, github, runner, lines } = setup([watchRow()]);
    await runner.checkMergeVerdicts();
    expect(github.prMergeInput).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/watchtower", pr: 9 });
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(github.mergePr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, headSha: HEAD_SHA });
    expect(fake.watches.mergeVerdict.mock.invocationCallOrder[0]!).toBeLessThan(github.mergePr.mock.invocationCallOrder[0]!);
    expect(lines).toEqual([`merge verdict WT-12: merge at ccccccc`, `merge verdict WT-12: merged ${prUrl} at ccccccc`]);
  });

  // The Quint witness runnerHoldsAfterFailedHandoffTest: a handoff run that closes its round at the head and then
  // fails, as after a crash.
  it("holds a PR whose reviewer run of the round failed after it closed the round, and merges after a resume ends it done", async () => {
    const { fake, github, runner, later } = setup([watchRow({ latestRun: run({ id: "run2", kind: "handoff", status: "failed" }) })]);
    fake.runs.get.mockResolvedValue(run({ id: "run2", watchId: "w1", kind: "handoff", status: "failed" }));
    await runner.checkMergeVerdicts();
    expect(fake.runs.get).toHaveBeenCalledWith("run2");
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons: ["the reviewer run of the round failed"], headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
    // A resume ends the run done: the next check merges.
    fake.runs.get.mockResolvedValue(run({ id: "run2", watchId: "w1", kind: "handoff", status: "done" }));
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: ["the reviewer run of the round failed"], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(github.mergePr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, headSha: HEAD_SHA });
  });

  // The api refuses a resume of a stopped run: the hold stays.
  it("holds a PR whose reviewer run of the round the user stopped", async () => {
    const { fake, github, runner, later } = setup([watchRow({ latestRun: run({ id: "run2", kind: "handoff", status: "failed" }) })]);
    fake.runs.get.mockResolvedValue(run({ id: "run2", watchId: "w1", kind: "handoff", status: "failed", stoppedAt: at }));
    const verdict = { prUrl, decision: "hold", reasons: ["the reviewer run of the round failed"], headSha: HEAD_SHA };
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", verdict);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(2);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", verdict);
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("holds a PR whose reviewer run handed back the PR", async () => {
    const { fake, github, runner } = setup([watchRow()]);
    fake.runs.get.mockResolvedValue(run({ id: "run2", watchId: "w1", kind: "handoff", status: "done", handedBack: true }));
    await runner.checkMergeVerdicts();
    const reasons = ["the reviewer run of the round handed back the PR"];
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons, headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("keeps the stored verdict when the check cannot read the reviewer run, and logs one line", async () => {
    const stored = { decision: "hold" as const, reasons: ["checks pending: test"], headSha: HEAD_SHA, at };
    const { fake, github, runner, lines, later } = setup([watchRow({ mergeVerdict: stored })]);
    fake.runs.get.mockRejectedValue(new Error("HTTP 500"));
    await runner.checkMergeVerdicts();
    later();
    await runner.checkMergeVerdicts();
    expect(fake.runs.get).toHaveBeenCalledTimes(2);
    expect(fake.watches.mergeVerdict).not.toHaveBeenCalled();
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines).toEqual(["merge verdict WT-12: Error: the runner cannot read the reviewer run run2 of the round: HTTP 500"]);
  });

  it("holds a PR whose reviewer run is not a run of the watch", async () => {
    const { fake, github, runner } = setup([watchRow()]);
    fake.runs.get.mockResolvedValue(run({ id: "run2", watchId: "w2", kind: "handoff", status: "done" }));
    await runner.checkMergeVerdicts();
    const reasons = ["the reviewer run of the round is a run of another watch"];
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons, headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  // ADR 0027: the merge check holds each PR of the branch of the test PR, also when the rule gives merge, with
  // release_check_writes on or off, and also when the runner cannot read the target repo.
  it.each([
    ["buzdyk/watchtower", true],
    ["buzdyk/watchtower", false],
    [null, true],
  ] as const)("holds a PR of the branch watchtower/release-checks and names it (target %s, release_check_writes %s)", async (target, writes) => {
    const store = await storeSettings({ mergeMain: "never", autoMerge: "rules", releaseCheckWrites: writes });
    const { fake, github, runner, lines } = setup([watchRow()], { settings: store.settings, repos: fixedRepos(target) });
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headBranch: "watchtower/release-checks" });
    await runner.checkMergeVerdicts();
    expect(github.mergePr).not.toHaveBeenCalled();
    const reason = "PR #9 is a test PR of the release checks, on the branch watchtower/release-checks: the runner does not merge it (ADR 0027)";
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: HEAD_SHA });
    expect(lines).toContain(`merge verdict WT-12: hold at ccccccc: ${reason}`);
  });

  it("merges a PR of another branch with release_check_writes on", async () => {
    const store = await storeSettings({ mergeMain: "never", autoMerge: "rules", releaseCheckWrites: true });
    const { github, runner } = setup([watchRow()], { settings: store.settings, repos: fixedRepos("buzdyk/watchtower") });
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, headSha: HEAD_SHA });
  });

  it("holds a PR at the head of its round when the runner cannot read the current name of its repo", async () => {
    const repos = fixedRepos("acme/product");
    const { fake, github, runner } = setup([watchRow()], { repos });
    github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
    await runner.checkMergeVerdicts();
    const reason = `the runner cannot read the current name of the repo of ${prUrl}: gh api failed: HTTP 502`;
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("merges nothing when the store of the verdict fails", async () => {
    const { fake, github, runner, lines } = setup([watchRow()]);
    fake.watches.mergeVerdict.mockRejectedValueOnce(new Error("HTTP 500"));
    await runner.checkMergeVerdicts();
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines).toEqual(["merge verdict WT-12: Error: HTTP 500"]);
  });

  it("merges nothing when the user set a new PR during the check", async () => {
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    // The API writes no verdict of PR 9, and returns the watch with PR 11.
    fake.watches.mergeVerdict.mockImplementationOnce(async (id) => ({
      id,
      issue: "WT-12",
      team: "WT",
      createdAt: at,
      doneAt: null,
      prUrl: other,
      prOpenedAt: at,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      startedVia: null,
      fullHandoff: false,
      testPr: false,
    }));
    await runner.checkMergeVerdicts();
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines).toEqual([`merge verdict WT-12: no write: the PR of the watch is not ${prUrl}`]);
    // The stored verdict is the merge, so the check writes nothing and reads the watch again before the merge.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "merge", reasons: [], headSha: HEAD_SHA, at } })]);
    fake.watches.get.mockResolvedValue({ ...(await fake.watches.get("w1")), prUrl: other });
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.get).toHaveBeenCalledWith("w1");
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines.at(-1)).toBe(`merge verdict WT-12: no merge: the PR of the watch is not ${prUrl}`);
    // The watch still has PR 9: the check merges it.
    fake.watches.get.mockResolvedValue({ ...(await fake.watches.get("w1")), prUrl });
    later();
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, headSha: HEAD_SHA });
  });

  it("merges nothing when a run of the watch starts during the check", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    // The list gives the watch with a done run. When the check reads the watch again, the user started a dev run.
    const started = run({ id: "run2", kind: "dev", status: "running" });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, runs: [run({ kind: "handoff", status: "done" }), started] }));
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(fake.watches.get).toHaveBeenCalledWith("w1");
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines).toEqual(["merge verdict WT-12: merge at ccccccc", "merge verdict WT-12: no merge: the dev run run2 is running"]);
    // The stored verdict is the merge: the check writes nothing, and the run still stops the merge.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "merge", reasons: [], headSha: HEAD_SHA, at } })]);
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, runs: [{ ...started, status: "queued" }] }));
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(1);
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines.at(-1)).toBe("merge verdict WT-12: no merge: the dev run run2 is queued");
  });

  it("logs a moved head, and reads the PR again on the next check", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new HeadMovedError(`the head of ${prUrl} is not ${HEAD_SHA}: Head branch was modified.`));
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(1);
    expect(lines).toContain(`merge verdict WT-12: no merge: the head of ${prUrl} is not ${HEAD_SHA}: Head branch was modified.`);
    // The next check reads the new head. The round covers the old head, so the rule holds the PR.
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "merge", reasons: [], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", {
      prUrl,
      decision: "hold",
      reasons: [`pushed after review: ${HEAD_SHA} → ${moved}`],
      headSha: moved,
    });
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo", from: HEAD_SHA, to: moved, base: "main" });
    expect(github.mergePr).toHaveBeenCalledTimes(1);
  });

  it("merges a head that differs from the round only by merges of the base, and asks git only when the head moved", async () => {
    const { fake, github, runner, later } = setup([watchRow()]);
    await runner.checkMergeVerdicts();
    expect(github.ownCommits).not.toHaveBeenCalled();
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    github.ownCommits.mockResolvedValue([]);
    fake.inProgress.list.mockResolvedValue([watchRow()]);
    later();
    await runner.checkMergeVerdicts();
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo", from: HEAD_SHA, to: moved, base: "main" });
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
    expect(github.mergePr).toHaveBeenLastCalledWith({ cwd: "/repo", url: prUrl, headSha: moved });
  });

  it("fetches origin once when git does not have the commits after the round, and not again at the same heads", async () => {
    const { fake, github, runner, later } = setup([watchRow()]);
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    // The fetch brings the PR head: the second read finds only a merge of the base.
    github.ownCommits.mockResolvedValueOnce(null).mockResolvedValueOnce([]);
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo" });
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
    // A force push: git cannot read the commits after the fetch either, so the rule holds.
    const forced = "e".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: forced });
    github.ownCommits.mockResolvedValue(null);
    later();
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(2);
    const hold = { prUrl, decision: "hold", reasons: [`pushed after review: ${HEAD_SHA} → ${forced}, and the runner cannot read the commits between`], headSha: forced };
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", hold);
    // The same heads get no new fetch.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { ...hold, decision: "hold", at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(2);
    expect(github.ownCommits).toHaveBeenCalledTimes(5);
  });

  it("fetches origin once when git finds commits with changes of their own, as with an old origin/<base>, and not again at the same heads", async () => {
    const { fake, github, runner, later } = setup([watchRow()]);
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    // root has an old origin/main: the merge of the base looks like a change of its own. The fetch brings the new base.
    github.ownCommits.mockResolvedValueOnce([moved]).mockResolvedValueOnce([]);
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
    // The same heads get no new fetch, also when git finds a commit with changes of its own.
    later();
    await runner.checkMergeVerdicts();
    expect(github.ownCommits).toHaveBeenCalledTimes(3);
    expect(github.fetch).toHaveBeenCalledTimes(1);
  });

  it("holds a push after the review when the fetch for its commits fails, and fetches again on the next check", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    // A fix commit after the round: git finds a commit with changes of its own, and the fetch fails.
    github.ownCommits.mockResolvedValue([moved]);
    github.fetch.mockRejectedValueOnce(new Error("could not read from remote repository"));
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(github.ownCommits).toHaveBeenCalledTimes(1);
    const hold = { prUrl, decision: "hold", reasons: [`pushed after review: ${HEAD_SHA} → ${moved}`], headSha: moved };
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", hold);
    expect(lines).toContain("merge verdict WT-12: the fetch for the commits after the round failed: could not read from remote repository");
    expect(github.mergePr).not.toHaveBeenCalled();
    // The failed fetch is not counted: the next check at the same heads fetches again.
    later();
    await runner.checkMergeVerdicts();
    expect(github.fetch).toHaveBeenCalledTimes(2);
    expect(github.ownCommits).toHaveBeenCalledTimes(3);
  });

  it("holds a push after the review when git fails to read its commits, and logs the error", async () => {
    const { fake, github, runner, lines } = setup([watchRow()]);
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    github.ownCommits.mockRejectedValue(new Error("git rev-list failed"));
    await runner.checkMergeVerdicts();
    const reason = `pushed after review: ${HEAD_SHA} → ${moved}, and the runner cannot read the commits between`;
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: moved });
    expect(lines).toContain("merge verdict WT-12: git cannot read the commits after the round: git rev-list failed");
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("holds a PR of another repo than root after a push after the review, with no read of git and no fetch", async () => {
    const repos = fixedRepos("acme/product");
    const { fake, github, runner } = setup([watchRow()], { repos });
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    await runner.checkMergeVerdicts();
    // The name differs also after the read of the target in the pass (WT-900).
    expect(repos.read).toHaveBeenCalledTimes(1);
    expect(github.ownCommits).not.toHaveBeenCalled();
    expect(github.fetch).not.toHaveBeenCalled();
    const reason = `pushed after review: ${HEAD_SHA} → ${moved}, and the runner cannot read the commits between`;
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: moved });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  // The target moved from acme/old to the name of the PR URL while the runner runs (WT-900).
  it("reads the target in the pass before it takes a PR as another repo: after a rename, it reads the commits after the round", async () => {
    const repos = fixedRepos("acme/old");
    repos.set("buzdyk/watchtower");
    const { fake, github, runner } = setup([watchRow()], { repos });
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    github.ownCommits.mockResolvedValue([]);
    await runner.checkMergeVerdicts();
    expect(repos.read).toHaveBeenCalledTimes(1);
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo", from: HEAD_SHA, to: moved, base: "main" });
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
  });

  it.each(["failed", "waited"] as const)(
    "holds a PR with the new name of the target, with the reason, when the read of the target in the pass %s",
    async (outcome) => {
      const repos = fixedRepos("acme/old");
      repos.set("buzdyk/watchtower");
      repos.mode(outcome);
      const { fake, github, runner } = setup([watchRow()], { repos });
      github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
      await runner.checkMergeVerdicts();
      const why = outcome === "failed" ? "failed" : "waits for the end of its minute";
      const reason = `the read of the GitHub repo of the origin of WATCHTOWER_REPO in this pass ${why}, so the runner cannot tell if ${prUrl} is in the target repo`;
      expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: HEAD_SHA });
      expect(github.mergePr).not.toHaveBeenCalled();
    },
  );

  it("reads the commits after the round of a PR whose URL has an old name of root", async () => {
    const repos = fixedRepos("acme/product");
    const { fake, github, runner } = setup([watchRow()], { repos });
    github.repoInfo.mockResolvedValue({ fullName: "acme/product", gitHubName: "acme/product", defaultBranch: "main" });
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    github.ownCommits.mockResolvedValue([]);
    await runner.checkMergeVerdicts();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo", from: HEAD_SHA, to: moved, base: "main" });
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
  });

  it("holds a push after the review, with no read of git, when GitHub gives 404 for the repo of the PR", async () => {
    const repos = fixedRepos("acme/product");
    const { fake, github, runner, lines } = setup([watchRow()], { repos });
    github.repoInfo.mockResolvedValue(null);
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    await runner.checkMergeVerdicts();
    expect(github.ownCommits).not.toHaveBeenCalled();
    expect(github.fetch).not.toHaveBeenCalled();
    const reason = `pushed after review: ${HEAD_SHA} → ${moved}, and the runner cannot read the commits between`;
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: moved });
    // A 404 is a repo that is not the target, not a failed read of the name.
    expect(lines.filter((line) => line.includes("cannot read the current name"))).toEqual([]);
  });

  it("holds a push after the review, with no read of git, when the runner cannot read the current name of the repo", async () => {
    const repos = fixedRepos("acme/product");
    const { fake, github, runner, lines } = setup([watchRow()], { repos });
    github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    await runner.checkMergeVerdicts();
    expect(github.ownCommits).not.toHaveBeenCalled();
    const reason = `pushed after review: ${HEAD_SHA} → ${moved}, and the runner cannot read the commits between`;
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: moved });
    expect(lines).toContain(`merge verdict WT-12: the runner cannot read the current name of the repo of ${prUrl}: gh api failed: HTTP 502`);
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("stores a hold with the error when the merge fails for another reason, and does not try the same head again", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new Error("gh pr merge failed: Pull request is not mergeable: the base branch policy prohibits the merge."));
    await runner.checkMergeVerdicts();
    const reason = "the merge failed: gh pr merge failed: Pull request is not mergeable: the base branch policy prohibits the merge.";
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: HEAD_SHA });
    expect(lines).toContain(`merge verdict WT-12: hold at ccccccc: ${reason}`);
    // The hold stays on the same head: no write and no merge.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: [reason], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(2);
    expect(github.mergePr).toHaveBeenCalledTimes(1);
    // A new head that passes the rule merges.
    const moved = "d".repeat(40);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), headSha: moved });
    fake.reviews.list.mockResolvedValue([{ ...closedRound(), coversSha: moved }]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: moved });
    expect(github.mergePr).toHaveBeenLastCalledWith({ cwd: "/repo", url: prUrl, headSha: moved });
  });

  // A PR of a GitHub stack (WT-1177), with the real mergePr on a fake gh: the stack of the PR, the PRs of the stack, the
  // PUT of the async merge and the head of the PR. prs gives the PRs of the stack at each read.
  function stackGitHub(prs: () => string, put: () => string) {
    const sent: string[] = [];
    const real = createGitHub({
      env: {},
      delay: async () => {},
      exec: async (_file, args) => {
        sent.push(args.join(" "));
        if (args.includes("PUT")) return { stdout: put(), stderr: "" };
        const out = args.at(-1) === ".stack | tojson" ? '{"number":11,"position":2,"size":2}\n' : args.at(-1) === ".head.sha" ? HEAD_SHA : prs();
        return { stdout: out, stderr: "" };
      },
    });
    return { real, sent, puts: () => sent.filter((c) => c.includes("PUT")) };
  }
  const stackOf = (mergedAt: string | null) => `[{"number":8,"merged_at":${JSON.stringify(mergedAt)}},{"number":9,"merged_at":null}]\n`;

  it("stores a hold for a PR of a stack with a refused async merge, with the reason of GitHub", async () => {
    const { fake, github, runner, lines } = setup([watchRow()]);
    const { real, sent, puts } = stackGitHub(
      () => stackOf("2026-12-01T08:16:00Z"),
      () => {
        // gh prints "gh: HTTP 400" for a body with no top-level message.
        const stdout = '{"status":"failed","details":{"message":"Repository rule violations found: 2 of 2 required status checks are expected."}}';
        throw Object.assign(new Error("exit 1"), { stdout, stderr: "gh: HTTP 400" });
      },
    );
    github.mergePr.mockImplementationOnce((input) => real.mergePr(input));
    await runner.checkMergeVerdicts();
    const reason = "the merge failed: the async merge of PR #9 failed: Repository rule violations found: 2 of 2 required status checks are expected.";
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [reason], headSha: HEAD_SHA });
    expect(lines).toContain(`merge verdict WT-12: hold at ccccccc: ${reason}`);
    expect(puts()).toHaveLength(1);
    expect(sent.some((c) => c.startsWith("pr merge"))).toBe(false);
  });

  it("holds a PR above an open PR of its stack with no PUT, writes the hold one time, and merges when the PR below is merged", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    let below: string | null = null;
    // The count of the writes of the verdict at the PUT: the merge verdict is on the watch before the merge.
    let writesAtPut = 0;
    const { real, sent, puts } = stackGitHub(
      () => stackOf(below),
      () => {
        writesAtPut = fake.watches.mergeVerdict.mock.calls.length;
        return '{"status":"merged","details":{"message":"Pull Request successfully merged"}}';
      },
    );
    github.mergePr.mockImplementation((input) => real.mergePr(input));
    await runner.checkMergeVerdicts();
    const reason = "the merge failed: PR #9 is in a stack above PR #8, which is not merged: the async merge also merges each open PR below";
    const hold = { prUrl, decision: "hold" as const, reasons: [reason], headSha: HEAD_SHA };
    expect(fake.watches.mergeVerdict.mock.calls.map((c) => c[1])).toEqual([{ prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA }, hold]);
    // PR 8 is still open: the check asks GitHub again, and writes and logs nothing new.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: [reason], headSha: HEAD_SHA, at } })]);
    const logged = [...lines];
    later();
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledTimes(2);
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(2);
    expect(lines).toEqual(logged);
    expect(lines.filter((l) => l === `merge verdict WT-12: hold at ccccccc: ${reason}`)).toHaveLength(1);
    expect(puts()).toHaveLength(0);
    // PR 8 merged: the check at the same head stores the merge verdict, then sends the merge.
    below = "2026-12-01T08:16:00Z";
    later();
    await runner.checkMergeVerdicts();
    expect(puts()).toHaveLength(1);
    expect(puts()[0]).toContain(`sha=${HEAD_SHA}`);
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(3);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(writesAtPut).toBe(3);
    expect(lines.slice(logged.length)).toEqual(["merge verdict WT-12: merge at ccccccc", `merge verdict WT-12: merged ${prUrl} at ccccccc`]);
    expect(sent.some((c) => c.startsWith("pr merge"))).toBe(false);
  });

  it("keeps the hold of a merge that waits when the write of the merge verdict fails, and sends no merge", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new MergeRetryError("the runner cannot read the stack of PR #9: gh: HTTP 502"));
    await runner.checkMergeVerdicts();
    const reason = "the merge failed: the runner cannot read the stack of PR #9: gh: HTTP 502";
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: [reason], headSha: HEAD_SHA, at } })]);
    // The read passes now, and the runner is about to merge: the write of the merge verdict fails.
    let merges = 0;
    github.mergePr.mockImplementation(async (input) => {
      await input.before?.();
      merges++;
    });
    fake.watches.mergeVerdict.mockRejectedValueOnce(new Error("HTTP 500"));
    later();
    await runner.checkMergeVerdicts();
    expect(merges).toBe(0);
    expect(lines.at(-1)).toBe("merge verdict WT-12: Error: HTTP 500");
    // The next check writes the merge verdict and merges.
    later();
    await runner.checkMergeVerdicts();
    expect(merges).toBe(1);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(lines.at(-1)).toBe(`merge verdict WT-12: merged ${prUrl} at ccccccc`);
  });

  it("keeps the hold of a merge that waits when the write of the merge verdict writes nothing, and sends no merge", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new MergeRetryError("the runner cannot read the stack of PR #9: gh: HTTP 502"));
    await runner.checkMergeVerdicts();
    const reason = "the merge failed: the runner cannot read the stack of PR #9: gh: HTTP 502";
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: [reason], headSha: HEAD_SHA, at } })]);
    let merges = 0;
    github.mergePr.mockImplementation(async (input) => {
      await input.before?.();
      merges++;
    });
    // The user set PR 11 on the watch after the read of the watch: the API writes no verdict of PR 9, and returns the
    // watch with PR 11.
    const stored = await fake.watches.mergeVerdict.getMockImplementation()!("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    fake.watches.mergeVerdict.mockResolvedValueOnce({ ...stored, prUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    const writes = fake.watches.mergeVerdict.mock.calls.length;
    later();
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledTimes(2);
    expect(merges).toBe(0);
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(writes + 1);
    expect(lines.at(-1)).toBe(`merge verdict WT-12: no write: the PR of the watch is not ${prUrl}`);
  });

  it("stores no hold for an async merge that is still pending, and sends the merge again on the next check", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new MergePendingError("the async merge u1 of PR #9 is still pending after 60 s"));
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(1);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "merge", reasons: [], headSha: HEAD_SHA });
    expect(lines.filter((l) => l.includes("no merge yet"))).toEqual(["merge verdict WT-12: no merge yet: the async merge u1 of PR #9 is still pending after 60 s"]);
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "merge", reasons: [], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledTimes(2);
  });

  it("logs the merge error and writes the hold on the next check when the write of the hold fails", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    const error = "gh pr merge failed: Pull request is not mergeable: the base branch policy prohibits the merge.";
    github.mergePr.mockRejectedValueOnce(new Error(error));
    fake.watches.mergeVerdict.mockImplementationOnce(fake.watches.mergeVerdict.getMockImplementation()!).mockRejectedValueOnce(new Error("HTTP 500"));
    await runner.checkMergeVerdicts();
    expect(lines).toContain(`merge verdict WT-12: no merge at ccccccc: the merge failed: ${error}`);
    expect(lines.at(-1)).toBe("merge verdict WT-12: Error: HTTP 500");
    // The stored verdict is the merge at the same head. The next check writes the hold, and does not merge again.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "merge", reasons: [], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: [`the merge failed: ${error}`], headSha: HEAD_SHA });
    expect(github.mergePr).toHaveBeenCalledTimes(1);
  });

  it("keeps the hold of a failed merge when the rule gives a wait at the same head", async () => {
    const { fake, github, runner, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new Error("gh pr merge failed: the base branch policy prohibits the merge."));
    await runner.checkMergeVerdicts();
    const reasons = ["the merge failed: gh pr merge failed: the base branch policy prohibits the merge."];
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons, headSha: HEAD_SHA, at } })]);
    const input = await github.prMergeInput({ cwd: "/repo", url: prUrl });
    // GitHub computes mergeable again at the same head: the rule gives a wait.
    github.prMergeInput.mockResolvedValue({ ...input, mergeable: null });
    later();
    await runner.checkMergeVerdicts();
    github.prMergeInput.mockResolvedValue(input);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(2);
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons, headSha: HEAD_SHA });
    expect(github.mergePr).toHaveBeenCalledTimes(1);
  });

  it("stores a wait and a hold, and merges neither", async () => {
    const { fake, github, runner, later } = setup([watchRow()]);
    fake.reviews.list.mockResolvedValue([]);
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "wait", reasons: ["the PR has no review round"], headSha: HEAD_SHA });
    const input = await github.prMergeInput({ cwd: "/repo", url: prUrl });
    github.prMergeInput.mockResolvedValue({ ...input, checks: [{ name: "test", conclusion: "failure" }], files: [".github/workflows/ci.yml"] });
    fake.reviews.list.mockResolvedValue([closedRound()]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", {
      prUrl,
      decision: "hold",
      reasons: ["the PR touches hold paths: .github/workflows/ci.yml", "checks failed: test (failure)"],
      headSha: HEAD_SHA,
    });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("writes nothing when the verdict is the stored one", async () => {
    const stored = { decision: "wait" as const, reasons: ["the PR has no review round"], headSha: HEAD_SHA, at };
    const { fake, github, runner, lines } = setup([watchRow({ mergeVerdict: stored })]);
    fake.reviews.list.mockResolvedValue([]);
    await runner.checkMergeVerdicts();
    expect(github.prMergeInput).toHaveBeenCalledTimes(1);
    expect(fake.watches.mergeVerdict).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("checks no watch with an active run, no watch without a PR and no watch whose PR merged", async () => {
    const { fake, github, runner } = setup([
      watchRow({ id: "w1", latestRun: run({ kind: "handoff", status: "running" }) }),
      watchRow({ id: "w2", latestRun: run({ kind: "merge", status: "queued" }) }),
      watchRow({ id: "w3", prUrl: null }),
      watchRow({ id: "w4", prMergedAt: at }),
    ]);
    await runner.checkMergeVerdicts();
    expect(github.prMergeInput).not.toHaveBeenCalled();
    expect(fake.watches.mergeVerdict).not.toHaveBeenCalled();
  });

  it("writes nothing for a PR that GitHub says merged: the merged-PR check ends the watch", async () => {
    const { fake, github, runner } = setup([watchRow()]);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), state: "MERGED" });
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).not.toHaveBeenCalled();
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("stores a hold for a PR that GitHub says closed, one time, and merges nothing", async () => {
    const stored = { decision: "wait" as const, reasons: ["checks pending: test"], headSha: HEAD_SHA, at };
    const { fake, github, runner, lines, later } = setup([watchRow({ mergeVerdict: stored })]);
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), state: "CLOSED" });
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons: ["the PR is closed"], headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(lines).toEqual(["merge verdict WT-12: hold at ccccccc: the PR is closed"]);
    // The stored verdict is the hold: the next check writes nothing.
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons: ["the PR is closed"], headSha: HEAD_SHA, at } })]);
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledTimes(1);
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("stores a hold for a PR closed after a failed merge at the same head", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    github.mergePr.mockRejectedValueOnce(new Error("gh pr merge failed: the base branch policy prohibits the merge."));
    await runner.checkMergeVerdicts();
    const reasons = ["the merge failed: gh pr merge failed: the base branch policy prohibits the merge."];
    fake.inProgress.list.mockResolvedValue([watchRow({ mergeVerdict: { decision: "hold", reasons, headSha: HEAD_SHA, at } })]);
    // A person closes the PR with no push: the head stays the same.
    github.prMergeInput.mockResolvedValue({ ...(await github.prMergeInput({ cwd: "/repo", url: prUrl })), state: "CLOSED" });
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: ["the PR is closed"], headSha: HEAD_SHA });
    expect(lines.at(-1)).toBe("merge verdict WT-12: hold at ccccccc: the PR is closed");
    expect(github.mergePr).toHaveBeenCalledTimes(1);
  });

  it("logs a failed read from GitHub or the API once, and keeps the stored verdict", async () => {
    const { fake, github, runner, lines, later } = setup([watchRow()]);
    const input = await github.prMergeInput({ cwd: "/repo", url: prUrl });
    github.prMergeInput.mockRejectedValue(new Error("gh pr view failed: HTTP 403: Resource not accessible by integration"));
    await runner.checkMergeVerdicts();
    later();
    await runner.checkMergeVerdicts();
    expect(lines).toEqual(["merge verdict WT-12: Error: gh pr view failed: HTTP 403: Resource not accessible by integration"]);
    github.prMergeInput.mockResolvedValue(input);
    fake.reviews.list.mockRejectedValue(new Error("HTTP 502"));
    later();
    await runner.checkMergeVerdicts();
    expect(lines.at(-1)).toBe("merge verdict WT-12: Error: HTTP 502");
    // The list of the watches fails too.
    fake.inProgress.list.mockRejectedValue(new Error("HTTP 503"));
    later();
    await runner.checkMergeVerdicts();
    expect(lines.at(-1)).toBe("merge verdict: Error: HTTP 503");
    expect(fake.watches.mergeVerdict).not.toHaveBeenCalled();
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  it("stores the verdict with auto_merge never, and merges nothing", async () => {
    const { fake, github, runner } = setup([watchRow()], { autoMerge: "never" });
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenCalledWith("w1", { prUrl, decision: "hold", reasons: ["auto_merge is never"], headSha: HEAD_SHA });
    expect(github.mergePr).not.toHaveBeenCalled();
  });

  // ADR 0036: a change of the settings of the team needs no restart. The next check reads the new values.
  it("uses a new auto_merge and new merge_hold_paths of the store at the next check", async () => {
    const store = await storeSettings({ mergeMain: "never", autoMerge: "never" });
    const { fake, github, runner, later } = setup([watchRow()], { settings: store.settings });
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", { prUrl, decision: "hold", reasons: ["auto_merge is never"], headSha: HEAD_SHA });
    await store.write({ autoMerge: "rules", mergeHoldPaths: ["packages/runner/**"] });
    later();
    await runner.checkMergeVerdicts();
    expect(fake.watches.mergeVerdict).toHaveBeenLastCalledWith("w1", {
      prUrl,
      decision: "hold",
      reasons: ["the PR touches hold paths: packages/runner/src/runner.ts"],
      headSha: HEAD_SHA,
    });
    expect(github.mergePr).not.toHaveBeenCalled();
    await store.write({ mergeHoldPaths: ["docs/**"] });
    later();
    await runner.checkMergeVerdicts();
    expect(github.mergePr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, headSha: HEAD_SHA });
    expect(store.lines).toEqual([
      "settings: store v2, 2 values changed",
      "settings: auto_merge: rules (store v2)",
      "settings: merge_hold_paths: packages/runner/** (store v2)",
      "settings: store v3, 1 value changed",
      "settings: merge_hold_paths: docs/** (store v3)",
    ]);
  });

  it("checks at most once each minute", async () => {
    const { github, runner, later } = setup([watchRow()], { autoMerge: "never" });
    await runner.checkMergeVerdicts();
    await runner.checkMergeVerdicts();
    expect(github.prMergeInput).toHaveBeenCalledTimes(1);
    later();
    await runner.checkMergeVerdicts();
    expect(github.prMergeInput).toHaveBeenCalledTimes(2);
  });
});
