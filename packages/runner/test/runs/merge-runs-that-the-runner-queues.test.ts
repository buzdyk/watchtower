import { ApiRequestError, type InProgressWatch, type ReplyRound, type ReplyRoundStatus, Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import {
  storeSettings,
  deferred,
  fakeCheckout,
  fakeClient,
  issue,
  MAIN_SHA,
  PR_OPENED_AT,
  run,
  RUNNER_ID,
  settled,
  watchWithRuns,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

describe("merge runs that the runner queues", () => {
  const branch = "greg/wt-12-store-the-runs";
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const older = "b".repeat(40);
  const watchRow = (over: Partial<InProgressWatch> = {}): InProgressWatch => ({
    id: "w1",
    issue: "WT-12",
    team: "WT",
    createdAt: run().createdAt,
    doneAt: null,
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
    doneRuns: 0,
    latestRun: run({ kind: "dev", status: "done", branch }),
    branch,
    prUrl,
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
    ...over,
  });
  // A runner with a clock that the test moves, and open PRs that are behind main. mergeMain is always, unless the
  // test sets it.
  function behind(rows: InProgressWatch[], over: Parameters<typeof setup>[0] = {}) {
    let at = 0;
    const ctx = setup({ queue: [], now: () => at, mergeMain: "always", ...over });
    ctx.fake.inProgress.list.mockResolvedValue(rows);
    ctx.github.behind.mockResolvedValue(3);
    const later = () => (at += 60_000);
    return { ...ctx, later };
  }
  const runsOf = async (fake: ReturnType<typeof fakeClient>["fake"], runs: Run[]) =>
    fake.watches.get.mockResolvedValue({ ...(await fake.watches.get("w1")), runs });

  it("queue a merge run on the commit of origin/main when the open PR of the watch is behind it", async () => {
    const { fake, runner, github } = behind([watchRow()]);
    await runner.queueMerges();
    expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo" });
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo", ref: "origin/main" });
    expect(github.behind).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "main" });
    expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/repo", branch });
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  // ADR 0033: the merge queue of a runner works only on the watches of its team.
  it("queue no merge run for a watch of another team", async () => {
    const { fake, runner, github } = behind([watchRow({ issue: "NS-12", team: "NS" })]);
    await runner.queueMerges();
    expect(github.behind).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no merge run when the PR is up to date with main", async () => {
    const { fake, runner, github } = behind([watchRow()]);
    github.behind.mockResolvedValue(0);
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "waiting", "interrupted"] as const)("queue no merge run while the watch has an active run, and queue it on a later check after the run ends: %s", async (status) => {
    const { fake, runner, later } = behind([watchRow({ latestRun: run({ kind: "handoff", status, branch }) })]);
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    fake.inProgress.list.mockResolvedValue([watchRow({ latestRun: run({ kind: "handoff", status: "done", branch }) })]);
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
  });

  it("queue no second merge run on a commit that a merge run of the watch has, also a failed one", async () => {
    const { fake, runner, later } = behind([watchRow()]);
    const failed = run({ kind: "merge", status: "failed", baseSha: MAIN_SHA });
    await runsOf(fake, [failed, run({ kind: "handoff", status: "done" })]);
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    // main moves: the merge run of the older commit does not count.
    await runsOf(fake, [{ ...failed, baseSha: older }]);
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  // A reply round of an answer run of the watch, newest first.
  const round = (status: ReplyRoundStatus): ReplyRound => ({
    id: "round1",
    watchId: "w1",
    runId: "run2",
    repo: "buzdyk/watchtower",
    pr: 9,
    headSha: older,
    pushSha: "c".repeat(40),
    status,
    error: status === "failed" ? "GitHub said 502" : null,
    replies: [],
    createdAt: run().createdAt,
  });

  it.each(["draft", "failed", "sending"] as const)("a watch with a draft reply round gets no merge run, nor with a failed or sending round: %s", async (status) => {
    const { fake, runner } = behind([watchRow({ latestRun: run({ kind: "answer", status: "done", branch }) })]);
    await runsOf(fake, [run({ id: "run2", kind: "answer", status: "done" })]);
    fake.watches.replyRounds.mockResolvedValue([round(status), round("sent")]);
    await runner.queueMerges();
    expect(fake.watches.replyRounds).toHaveBeenCalledWith("w1");
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it.each(["sent", "superseded"] as const)("a watch whose newest reply round is sent or superseded gets a merge run: %s", async (status) => {
    const { fake, runner } = behind([watchRow({ latestRun: run({ kind: "answer", status: "done", branch }) })]);
    await runsOf(fake, [run({ id: "run2", kind: "answer", status: "done" })]);
    fake.watches.replyRounds.mockResolvedValue([round(status), round("draft")]);
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("queues a merge run when the newest round failed with every reply posted", async () => {
    // Only a resolve is left: the send pushed before each post, so the fix commits are on origin.
    const reply = (n: number, more: Partial<ReplyRound["replies"][number]> = {}) => ({
      id: `reply${n}`,
      roundId: "round1",
      threadId: `PRRT_${n}`,
      pr: 9,
      path: "src/a.ts",
      label: `B${n}`,
      triage: "fix" as const,
      body: `Fixed in ${n}.`,
      resolve: true,
      dropped: false,
      postedAt: run().createdAt,
      ...more,
    });
    const failed = (replies: ReplyRound["replies"]): ReplyRound => ({ ...round("failed"), replies });
    const cases: [ReplyRound["replies"], boolean][] = [
      [[reply(1), reply(2, { dropped: true, postedAt: null })], true],
      [[reply(1), reply(2, { postedAt: null })], false],
      [[reply(1, { dropped: true, postedAt: null })], false],
    ];
    for (const [replies, queued] of cases) {
      const { fake, runner } = behind([watchRow({ latestRun: run({ kind: "answer", status: "done", branch }) })]);
      await runsOf(fake, [run({ id: "run2", kind: "answer", status: "done" })]);
      fake.watches.replyRounds.mockResolvedValue([failed(replies)]);
      await runner.queueMerges();
      if (queued) expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
      else expect(fake.runs.create).not.toHaveBeenCalled();
    }
  });

  it("queue no merge run in a watch without an issue or without a PR", async () => {
    const { fake, runner, github } = behind([watchRow({ id: "w2", issue: null }), watchRow({ id: "w3", prUrl: null })]);
    await runner.queueMerges();
    expect(github.behind).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no merge run when the open PR of the branch is not the PR of the watch, and log it once", async () => {
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow({ prUrl })], { log: (line) => lines.push(line) });
    github.findOpenPr.mockResolvedValue({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    later();
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("pull/11"))).toEqual([
      `merge check WT-12: the open PR of ${branch} is https://github.com/buzdyk/watchtower/pull/11, not the PR of the watch ${prUrl}`,
    ]);
  });

  it("queue no merge run on a PR whose base is not main, log it once, and ask GitHub again only when a commit moves", async () => {
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow()], { log: (line) => lines.push(line) });
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    later();
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.startsWith("merge check"))).toEqual([
      `merge check WT-12: the base of ${prUrl} is greg/wt-11, not main`,
    ]);
    // The branch moves: GitHub gets the question again.
    github.head.mockImplementation(async ({ ref }) => (ref === `origin/${branch}` ? older : MAIN_SHA));
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(2);
    // main moves: GitHub gets the question again.
    github.head.mockImplementation(async ({ ref }) => (ref === `origin/${branch}` ? older : "c".repeat(40)));
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(3);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a merge run on a PR whose base is prBase, and skip a PR whose base is main, when prBase is not main", async () => {
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow()], { prBase: "develop", log: (line) => lines.push(line) });
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo", ref: "origin/develop" });
    expect(github.behind).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "develop" });
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines).toContain(`merge check WT-12: the base of ${prUrl} is main, not develop`);
    // The PR gets the base develop, and develop moves.
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "develop", createdAt: PR_OPENED_AT });
    github.head.mockResolvedValue("c".repeat(40));
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: "c".repeat(40) });
  });

  it("queue a merge run after the merged check retargets a stacked PR, with no new commit", async () => {
    const { fake, runner, github, later } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    // The base PR landed: the merged check retargets the PR to main.
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
    github.branchPrs.mockResolvedValue([{ url: "https://github.com/buzdyk/watchtower/pull/8", state: "MERGED", mergedAt: run().createdAt, base: "main" }]);
    await runner.checkMergedPrs();
    expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("queue a merge run after a retarget that ends while the merge check waits for the open PR, with no new commit", async () => {
    const { fake, runner, github, later } = behind([watchRow()]);
    const answer = deferred();
    github.findOpenPr.mockImplementationOnce(async () => {
      await answer.promise;
      return { url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT };
    });
    const queueing = runner.queueMerges();
    await vi.waitFor(() => expect(github.findOpenPr).toHaveBeenCalledTimes(1));
    // The merged check retargets the PR before gh gives the old base to the merge check.
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
    github.branchPrs.mockResolvedValue([{ url: "https://github.com/buzdyk/watchtower/pull/8", state: "MERGED", mergedAt: run().createdAt, base: "main" }]);
    await runner.checkMergedPrs();
    expect(github.retargetPr).toHaveBeenCalledTimes(1);
    answer.resolve();
    await queueing;
    expect(fake.runs.create).not.toHaveBeenCalled();
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("queue a merge run after GitHub retargets a stacked PR by itself, with no new commit", async () => {
    const { fake, runner, github, later } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    // GitHub deleted the branch of the merged base PR and set the base of the PR to main. The runner did not retarget.
    github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    await runner.checkMergedPrs();
    expect(github.retargetPr).not.toHaveBeenCalled();
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("keep the entry of another open PR of the branch after the merged check sees the PR of the watch open on prBase", async () => {
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow()], { log: (line) => lines.push(line) });
    github.findOpenPr.mockResolvedValue({ url: other, base: "main", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    await runner.checkMergedPrs();
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines).toEqual([`merge check WT-12: the open PR of ${branch} is ${other}, not the PR of the watch ${prUrl}`]);
  });

  it("keep the entry of another open PR of the branch after a retarget that ends while the merge check waits for the open PR", async () => {
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    const { fake, runner, github, later } = behind([watchRow()]);
    const answer = deferred();
    github.findOpenPr.mockImplementationOnce(async () => {
      await answer.promise;
      return { url: other, base: "main", createdAt: PR_OPENED_AT };
    });
    const queueing = runner.queueMerges();
    await vi.waitFor(() => expect(github.findOpenPr).toHaveBeenCalledTimes(1));
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
    github.branchPrs.mockResolvedValue([{ url: "https://github.com/buzdyk/watchtower/pull/8", state: "MERGED", mergedAt: run().createdAt, base: "main" }]);
    await runner.checkMergedPrs();
    expect(github.retargetPr).toHaveBeenCalledTimes(1);
    answer.resolve();
    await queueing;
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it.each([
    ["the repo moved and the open PR of the branch is the PR of the watch", "https://github.com/buzdyk/watchtower/pull/9"],
    ["the open PR of the branch has the repo of the watch in another case", "https://github.com/Buzdyk/Watchtower/pull/9"],
  ])("queue a merge run when %s", async (_name, open) => {
    const { fake, runner, github } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })]);
    github.findOpenPr.mockResolvedValue({ url: open, base: "main", createdAt: PR_OPENED_AT });
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "old/watchtower" });
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("read the current name of a repo once for the merge check and the merge run that it queues", async () => {
    const old = "https://github.com/old/watchtower/pull/9";
    const { fake, runner, github, runUpdates } = behind([watchRow({ prUrl: old })], { found: issue({ status: "In Review" }) });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: old }));
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
    fake.runs.claim.mockResolvedValueOnce(run({ kind: "merge" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(github.repoInfo).toHaveBeenCalledTimes(1);
  });

  // The rows of the match of the open PR of the branch to the PR of the watch (WT-693).
  it("match the open PR of the same repo and number with no read of the repo name", async () => {
    const { fake, runner, github } = behind([watchRow()]);
    await runner.queueMerges();
    expect(github.repoInfo).not.toHaveBeenCalled();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("read the current name of a repo once while it matches the repo of the open PR", async () => {
    const { fake, runner, github, later } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })]);
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    fake.runs.create.mockClear();
    github.head.mockResolvedValue("e".repeat(40));
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
    expect(github.repoInfo).toHaveBeenCalledTimes(1);
  });

  it("read the current name of a repo again when the repo moves a second time", async () => {
    const { fake, runner, github, later } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })]);
    github.repoInfo
      .mockResolvedValueOnce({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" })
      .mockResolvedValue({ fullName: "newer/watchtower", gitHubName: "newer/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
    github.findOpenPr.mockResolvedValue({ url: "https://github.com/newer/watchtower/pull/9", base: "main", createdAt: PR_OPENED_AT });
    github.head.mockResolvedValue("e".repeat(40));
    later();
    await runner.queueMerges();
    expect(github.repoInfo).toHaveBeenCalledTimes(2);
    expect(github.repoInfo).toHaveBeenLastCalledWith({ cwd: "/repo", repo: "old/watchtower", fresh: true });
    expect(fake.runs.create).toHaveBeenCalledTimes(2);
  });

  it("queue no merge run when the open PR of the branch has the number of the PR of the watch in another repo (ADR 0013)", async () => {
    const other = "https://github.com/buzdyk/hapsland/pull/9";
    const lines: string[] = [];
    const { fake, runner, github } = behind([watchRow()], { log: (line) => lines.push(line) });
    github.findOpenPr.mockResolvedValue({ url: other, base: "main", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines).toEqual([`merge check WT-12: the open PR of ${branch} is ${other}, not the PR of the watch ${prUrl}`]);
  });

  it("queue no merge run when the open PR of the branch has another number, with no read of the repo name", async () => {
    const { fake, runner, github } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue({ url: "https://github.com/buzdyk/watchtower/pull/10", base: "main", createdAt: PR_OPENED_AT });
    await runner.queueMerges();
    expect(github.repoInfo).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("log a failed read of the repo name, queue no merge run, and read it again at the next check", async () => {
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })], {
      log: (line) => lines.push(line),
    });
    github.repoInfo
      .mockRejectedValueOnce(new Error("gh api failed: HTTP 502"))
      .mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines).toContain("merge check WT-12: Error: gh api failed: HTTP 502");
    // The same commits: no noOpenPr entry holds the next check.
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(2);
    expect(github.repoInfo).toHaveBeenCalledTimes(2);
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  // A deleted repo, or a repo that the token cannot read: no PR of the watch is open. The check holds until the
  // commits move, as for an open PR of another repo.
  it("queue no merge run when GitHub gives 404 for the repo of the watch, and hold the check until the commits move", async () => {
    const lines: string[] = [];
    const { fake, runner, github, later } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })], {
      log: (line) => lines.push(line),
    });
    github.repoInfo.mockResolvedValue(null);
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines).toEqual([
      `merge check WT-12: the open PR of ${branch} is ${prUrl}, not the PR of the watch https://github.com/old/watchtower/pull/9`,
    ]);
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    // The name from the hourly cache, then a fresh read.
    expect(github.repoInfo.mock.calls).toEqual([[{ cwd: "/repo", repo: "old/watchtower" }], [{ cwd: "/repo", repo: "old/watchtower", fresh: true }]]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no merge run when the branch has no open PR", async () => {
    const { fake, runner, github } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue(null);
    await runner.queueMerges();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("take the branch from Linear when no run of the watch has one, and queue nothing when origin has no such branch", async () => {
    const { fake, runner, github, linear, later } = behind([watchRow({ latestRun: run({ kind: "scoping", status: "done" }), branch: null })]);
    await runner.queueMerges();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(github.behind).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "main" });
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
    github.head.mockImplementation(async ({ ref }) => (ref === `origin/${branch}` ? null : MAIN_SHA));
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
  });

  // WT-983: the newest run failed before its turn, and the title of the issue changed since the PR opened.
  it("take the branch of the newest run that has one, not the branch in Linear, when the newest run has none", async () => {
    const renamed = "greg/wt-12-keep-the-runs";
    const { fake, runner, github, linear } = behind([
      watchRow({ latestRun: run({ kind: "handoff", status: "failed", branch: null }), branch }),
    ]);
    linear.getIssue.mockResolvedValue(issue({ status: "In Review", branch: renamed }));
    await runner.queueMerges();
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo", ref: `origin/${branch}` });
    expect(github.head).not.toHaveBeenCalledWith({ cwd: "/repo", ref: `origin/${renamed}` });
    expect(github.behind).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "main" });
    // The one read of Linear is the read of the live issue, after the branch.
    expect(linear.getIssue).toHaveBeenCalledTimes(1);
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("queue no more merge runs than maxMergeRuns are active, oldest watch first", async () => {
    const active = watchRow({ id: "w0", issue: "WT-10", latestRun: run({ kind: "merge", status: "running", branch: "b0" }) });
    // Newest first, as the In progress list gives them.
    const rows = [watchRow({ id: "w3", issue: "WT-13" }), watchRow({ id: "w2", issue: "WT-11" }), active];
    const { fake, runner, later } = behind(rows, { maxMergeRuns: 2 });
    await runner.queueMerges();
    expect(fake.runs.create.mock.calls).toEqual([[{ watchId: "w2", kind: "merge", baseSha: MAIN_SHA }]]);
    fake.inProgress.list.mockResolvedValue([rows[0]!, watchRow({ id: "w2", latestRun: run({ kind: "merge", status: "queued" }) }), active]);
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
  });

  it("queue no merge run with mergeMain never", async () => {
    const { fake, runner, github } = behind([watchRow()], { mergeMain: "never" });
    await runner.queueMerges();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // ADR 0036: the next merge check reads merge_main of the store. A skip of a merge with no conflicts is only for
  // conflicts.
  it("uses a new merge_main of the store at the next merge check", async () => {
    const store = await storeSettings({ mergeMain: "never" });
    const { fake, runner, github, later } = behind([watchRow()], { settings: store.settings });
    await runner.queueMerges();
    expect(github.fetch).not.toHaveBeenCalled();
    await store.write({ mergeMain: "conflicts" });
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(1);
    expect(fake.runs.create).not.toHaveBeenCalled();
    await store.write({ mergeMain: "always" });
    later();
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
    expect(store.lines).toEqual([
      "settings: store v2, 1 value changed",
      "settings: merge_main: conflicts (store v2)",
      "settings: store v3, 1 value changed",
      "settings: merge_main: always (store v3)",
    ]);
  });

  it("queue a merge run with mergeMain conflicts only when the merge of origin/main has conflicts, and check again only when a commit moves", async () => {
    const { fake, runner, github, later } = behind([watchRow()], { mergeMain: "conflicts" });
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "main" });
    expect(fake.runs.create).not.toHaveBeenCalled();
    // The same commits give the same merge: the API and git merge-tree get no new call.
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(1);
    expect(fake.watches.get).toHaveBeenCalledTimes(1);
    // main moves, and the merge now has conflicts.
    github.head.mockResolvedValue("c".repeat(40));
    github.conflicts.mockResolvedValue(true);
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(2);
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: "c".repeat(40) });
  });

  it("queue no merge run with no mergeMain when the merge of origin/main has no conflicts", async () => {
    // undefined: the default of the runner applies.
    const { fake, runner, github } = behind([watchRow()], { mergeMain: undefined });
    await runner.queueMerges();
    expect(github.behind).toHaveBeenCalled();
    expect(github.conflicts).toHaveBeenCalledWith({ cwd: "/repo", branch, base: "main" });
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("check for conflicts with mergeMain conflicts after the merge runs of the watch and before the open PR, and skip a branch with no open PR until a commit moves", async () => {
    const { fake, runner, github, later } = behind([watchRow()], { mergeMain: "conflicts" });
    await runsOf(fake, [run({ kind: "merge", status: "failed", baseSha: MAIN_SHA })]);
    await runner.queueMerges();
    expect(github.conflicts).not.toHaveBeenCalled();
    // The merge has conflicts, but the branch has no open PR: the next check skips the branch until a commit moves.
    await runsOf(fake, []);
    github.conflicts.mockResolvedValue(true);
    github.findOpenPr.mockResolvedValue(null);
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(1);
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(1);
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    expect(fake.runs.create).not.toHaveBeenCalled();
    // main moves: the branch gets the checks again.
    github.head.mockResolvedValue("c".repeat(40));
    later();
    await runner.queueMerges();
    expect(github.conflicts).toHaveBeenCalledTimes(2);
    expect(github.findOpenPr).toHaveBeenCalledTimes(2);
  });

  it("check for no conflicts with mergeMain always", async () => {
    const { fake, runner, github } = behind([watchRow()], { mergeMain: "always" });
    await runner.queueMerges();
    expect(github.conflicts).not.toHaveBeenCalled();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
  });

  it("queue no merge run with maxMergeRuns 0, and check at most once in mergeMs", async () => {
    const off = behind([watchRow()], { maxMergeRuns: 0 });
    await off.runner.queueMerges();
    expect(off.github.fetch).not.toHaveBeenCalled();
    const { runner, github, later } = behind([watchRow()]);
    await runner.queueMerges();
    await runner.queueMerges();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    later();
    await runner.queueMerges();
    expect(github.fetch).toHaveBeenCalledTimes(2);
  });

  it("go on with the other watches when a check fails, and take a 409 of the API as no run", async () => {
    const log = vi.fn();
    const rows = [watchRow({ id: "w3", issue: "WT-13" }), watchRow({ id: "w2", issue: "WT-11" })];
    const { fake, runner, github, later } = behind(rows, { log });
    const failure = new Error("git rev-list failed: bad revision");
    github.behind.mockRejectedValueOnce(failure);
    fake.runs.create.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" }),
    );
    await runner.queueMerges();
    expect(fake.runs.create).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([["merge check WT-11: Error: git rev-list failed: bad revision"]]);
    // The same error on the next check does not log again.
    github.behind.mockRejectedValueOnce(failure);
    later();
    await runner.queueMerges();
    expect(log.mock.calls.filter(([line]) => String(line).startsWith("merge check"))).toHaveLength(1);
  });

  it("start the fetch of a merge run only after the fetch of a check ends", async () => {
    const pending = deferred();
    const { fake, runner, github, calls, linear, worktrees } = behind([watchRow()]);
    fake.runs.claim.mockResolvedValueOnce(run({ kind: "merge" }));
    github.fetch.mockImplementationOnce(() => pending.promise);
    const check = runner.queueMerges();
    await runner.claim();
    // The merge run reads its issue just before the fetch in the root that comes before make worktree.
    await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalled());
    await settled();
    expect(github.fetch).toHaveBeenCalledTimes(1);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    pending.resolve();
    await check;
    await runner.idle();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo" }], [{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
    expect(calls).toHaveLength(1);
  });

  it("start an update of the checkout only after the fetch of a check ends", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    const { runner, github } = behind([watchRow()], { checkout });
    github.fetch.mockImplementationOnce(() => pending.promise);
    const check = runner.queueMerges();
    const update = runner.updateCheckout(true);
    await new Promise((r) => setImmediate(r));
    expect(checkout.update).not.toHaveBeenCalled();
    pending.resolve();
    await Promise.all([check, update]);
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(checkout.update.mock.invocationCallOrder[0]!);
  });

  it("start the skip of a local blocker only after the fetch of a check ends", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockResolvedValue("the checkout has uncommitted changes");
    const { runner, github } = behind([watchRow()], { checkout });
    github.fetch.mockImplementationOnce(() => pending.promise);
    const check = runner.queueMerges();
    await runner.updateCheckout(true);
    await settled();
    expect(checkout.skip).not.toHaveBeenCalled();
    pending.resolve();
    await check;
    await vi.waitFor(() => expect(checkout.skip).toHaveBeenCalledTimes(1));
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(checkout.skip.mock.invocationCallOrder[0]!);
  });

  it("start the fetch of a check only after the skip of a local blocker ends", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockResolvedValue("the checkout has uncommitted changes");
    checkout.skip.mockImplementation(async (reason) => {
      await pending.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const { runner, github } = behind([watchRow()], { checkout });
    await runner.updateCheckout(true);
    const check = runner.queueMerges();
    await settled();
    expect(checkout.skip).toHaveBeenCalledTimes(1);
    expect(github.fetch).not.toHaveBeenCalled();
    pending.resolve();
    await check;
    expect(github.fetch).toHaveBeenCalled();
  });

  it("do not update the checkout after stop when the update waits for a fetch", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    const { runner, github } = behind([watchRow()], { checkout });
    github.fetch.mockImplementationOnce(() => pending.promise);
    void runner.queueMerges();
    void runner.updateCheckout(true);
    const stopping = runner.stop();
    pending.resolve();
    await stopping;
    expect(checkout.update).not.toHaveBeenCalled();
  });

  it("ask GitHub for the open PR of a branch only once while the commits of the branch and of main stay", async () => {
    const { runner, github, later } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue(null);
    for (let i = 0; i < 3; i++) {
      await runner.queueMerges();
      later();
    }
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    // The branch moves: GitHub gets the question again.
    github.head.mockImplementation(async ({ ref }) => (ref === `origin/${branch}` ? older : MAIN_SHA));
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(2);
    // main moves: GitHub gets the question again, so a PR that opens again gets its merge run.
    github.head.mockImplementation(async ({ ref }) => (ref === `origin/${branch}` ? older : "c".repeat(40)));
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(3);
  });

  it("ask the API for the runs of a watch only once while its branch has no open PR and the commits stay", async () => {
    const { fake, runner, github, later } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue(null);
    await runner.queueMerges();
    expect(fake.watches.get).toHaveBeenCalledTimes(1);
    later();
    await runner.queueMerges();
    expect(fake.watches.get).toHaveBeenCalledTimes(1);
  });

  it("forget an issue that leaves the In progress list, and ask GitHub again when it comes back", async () => {
    const { fake, runner, github, later } = behind([watchRow()]);
    github.findOpenPr.mockResolvedValue(null);
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
    fake.inProgress.list.mockResolvedValue([]);
    later();
    await runner.queueMerges();
    // The issue comes back with the same commits of its branch and of main.
    fake.inProgress.list.mockResolvedValue([watchRow()]);
    later();
    await runner.queueMerges();
    expect(github.findOpenPr).toHaveBeenCalledTimes(2);
  });

  it("take the branch of an issue from Linear only once", async () => {
    const { runner, github, linear, later } = behind([watchRow({ latestRun: run({ kind: "scoping", status: "done" }), branch: null })]);
    // Up to date: the check ends before the read of the live issue, so each call to Linear is a read of the branch.
    github.behind.mockResolvedValue(0);
    for (let i = 0; i < 3; i++) {
      await runner.queueMerges();
      later();
    }
    expect(github.behind).toHaveBeenCalledTimes(3);
    expect(linear.getIssue).toHaveBeenCalledTimes(1);
  });

  // The claim fails a merge run of a closed issue (WT-717): the check reads the live issue and queues none.
  it("queue no merge run when the issue is Canceled, and read Linear again only when a commit moves", async () => {
    const lines: string[] = [];
    const { fake, runner, github, linear, later } = behind([watchRow()], { log: (l) => lines.push(l) });
    linear.getIssue.mockResolvedValue(issue({ status: "Canceled" }));
    await runner.queueMerges();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(fake.runs.create).not.toHaveBeenCalled();
    // The same commits: Linear gets no new read, and the log no new line.
    later();
    await runner.queueMerges();
    expect(linear.getIssue).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.includes("WT-12 is Canceled"))).toHaveLength(1);
    // main moves: the check reads Linear again.
    github.head.mockResolvedValue("c".repeat(40));
    later();
    await runner.queueMerges();
    expect(linear.getIssue).toHaveBeenCalledTimes(2);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no merge run when the issue has a closedAt and an open status", async () => {
    const { fake, runner, linear } = behind([watchRow()]);
    linear.getIssue.mockResolvedValue(issue({ status: "In Review", closedAt: "2026-11-01T00:00:00.000Z" }));
    await runner.queueMerges();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("serve queues a merge run, and stop waits for the check that runs", async () => {
    const { fake, runner } = behind([watchRow()]);
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() =>
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA }),
    );
    stop.abort();
    await serving;

    const pending = deferred();
    const slow = behind([watchRow()]);
    slow.github.fetch.mockImplementationOnce(() => pending.promise);
    void slow.runner.queueMerges();
    let stopped = false;
    const stopping = slow.runner.stop().then(() => (stopped = true));
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);
    pending.resolve();
    await stopping;
  });

  it("queue nothing after stop", async () => {
    const { runner, github } = behind([watchRow()]);
    await runner.stop();
    await runner.queueMerges();
    expect(github.fetch).not.toHaveBeenCalled();
  });
});
