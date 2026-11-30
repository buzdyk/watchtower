import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_RANGE_COMMITS_MAX, Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { RunnerDeps } from "../../src/runner.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import { handoffPrompt } from "../../src/prompts.ts";
import { defaultHandoffFiles, handoffSkills } from "../../src/handoff/blocks.ts";
import { pluginSkill } from "../../src/bundle.ts";
import {
  askInput,
  calling,
  fakeGitHub,
  init,
  issue,
  PR_OPENED_AT,
  message,
  question,
  result,
  review,
  run,
  RUNNER_ID,
  wakeup,
  watchWithRuns,
  type Script,
  bundleVersion,
  BUNDLE_FILES,
} from "../fakes.ts";
import { SAFE_PROMPT, setup } from "../runs-harness.ts";

describe("handoff runs", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const handoffRun = (over: Partial<Run> = {}) => run({ kind: "handoff", ...over });
  const inReview = issue({ status: "In Review" });
  // The watch of the run holds the PR.
  const withPr = (fake: ReturnType<typeof setup>["fake"]) => fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
  // The hook input of a tool call. A subagent call has an agent_id.
  const gateInput = (tool_name: string, tool_input: unknown, agent_id?: string) =>
    ({ hook_event_name: "PreToolUse", tool_name, tool_input, agent_id }) as never;
  const signal = { signal: new AbortController().signal };

  it("run the blocks of the safe shape on the PR of the watch in the worktree of the issue, for a run with no shape", async () => {
    const { fake, runner, calls, linear, worktrees, github, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
    });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    // The PR check reads GitHub from the root checkout, before the worktree (WT-970).
    expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-12-store-the-runs" });
    expect(github.findOpenPr.mock.invocationCallOrder[0]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    // A subagent of the handoff runs in the foreground, so the end of the main turn does not cancel it.
    expect(calls[0]!.options.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    // With no Jev, the run gets the safe shape before its turn (ADR 0031).
    expect(runUpdates()[0]).toEqual([
      "run1",
      { handoffShape: { proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2 }, runner: RUNNER_ID },
    ]);
    expect(runUpdates()[1]).toEqual(["run1", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }]);
    // The agent ends: the run is done, and the issue stays In Review.
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    // The start checked the PR, so the turn does not ask gh again.
    expect(github.findOpenPr).toHaveBeenCalledTimes(1);
  });

  it("after a merge run with a conflict fix, record the range of the commits after the round in the shape, and start the prompt with it (#510 B1)", async () => {
    const covers = "c".repeat(40);
    const fix = "d".repeat(40);
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        runs: [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run3", kind: "merge", status: "done" }), handoffRun({ id: "run9", status: "running" })],
      }),
    );
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
    github.head.mockResolvedValue(fix);
    github.ownCommits.mockResolvedValue([fix]);
    await runner.claim();
    await runner.idle();
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: covers, to: fix, base: "main" });
    const range = { from: covers, to: fix, commits: [fix], files: null };
    expect(runUpdates()[0]).toEqual(["run9", { handoffShape: expect.objectContaining({ proof: "shots", review: "full", range }), runner: RUNNER_ID }]);
    expect(calls[0]!.prompt).toBe(handoffPrompt(9, { proof: "shots", review: "full", range, maxRounds: 2 }));
    expect(calls[0]!.prompt).toContain(`The newest review round of the PR covers \`${covers}\`.`);
    expect(calls[0]!.prompt.indexOf("## The range of this review")).toBeLessThan(calls[0]!.prompt.indexOf("## 0. Merge the base"));
  });

  // A cut before the agent started sent the run back to the queue with its stored shape, and the user then pushed U. The
  // stored range ends at T, so the claim picks again: the range ends at U, and the commits T..U get a review.
  it("pick again for a queued run whose stored range ends before HEAD, replace the stored shape, and list the own commits up to the head (WT-1023)", async () => {
    const covers = "c".repeat(40);
    const t = "d".repeat(40);
    const u = "e".repeat(40);
    const lines: string[] = [];
    const stored: Run["handoffShape"] = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.5, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 4, testLines: 0, maxRounds: 2, range: { from: covers, to: t, commits: [t], files: null } };
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9", handoffShape: stored })], found: inReview, log: (l) => lines.push(l) });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        runs: [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run4", kind: "dev", status: "done" }), handoffRun({ id: "run9", status: "running" })],
      }),
    );
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
    github.head.mockResolvedValue(u);
    github.ownCommits.mockResolvedValue([u, t]);
    await runner.claim();
    await runner.idle();
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: covers, to: u, base: "main" });
    const range = { from: covers, to: u, commits: [u, t], files: null };
    expect(runUpdates()[0]).toEqual(["run9", { handoffShape: expect.objectContaining({ proof: "shots", review: "full", range }), runner: RUNNER_ID }]);
    expect(calls[0]!.prompt).toBe(handoffPrompt(9, { proof: "shots", review: "full", range, maxRounds: 2 }));
    expect(calls[0]!.prompt).toContain(u);
    expect(calls[0]!.prompt).toContain(t);
    expect(lines.filter((l) => l.includes("picks the shape again"))).toEqual([
      "run run9: the stored handoff range ends at ddddddd, and HEAD is eeeeeee, so the claim picks the shape again: the handoff shape is shots (no-jev) and full (no-jev) of ccccccc..eeeeeee, at most 2 review rounds",
    ]);
  });

  it("tell the agent of a ranged run that a merge with conflicts of step 0 is in the range: the base can move after the pick, and a resume reuses the shape (WT-895)", async () => {
    const covers = "c".repeat(40);
    const fix = "d".repeat(40);
    const { fake, runner, calls, github } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        runs: [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run3", kind: "merge", status: "done" }), handoffRun({ id: "run9", status: "running" })],
      }),
    );
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
    github.head.mockResolvedValue(fix);
    github.ownCommits.mockResolvedValue([fix]);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toContain("## The range of this review");
    expect(calls[0]!.prompt).toContain("- When step 0 makes a merge with conflicts, its merge commit is also in the range.");
  });

  it("read the whole branch and log one line when the base conflicts with the branch, a commit of the range merges more than the base, or a check fails (WT-895)", async () => {
    const covers = "c".repeat(40);
    const fix = "d".repeat(40);
    const read = "The handoff reads the branch against main.";
    for (const [name, arrange, line] of [
      ["a conflict with the base", (g: ReturnType<typeof fakeGitHub>) => g.conflicts.mockResolvedValue(true), `a merge of origin/main into greg/wt-12-store-the-runs at ddddddd has conflicts. ${read}`],
      ["a failed conflict check", (g: ReturnType<typeof fakeGitHub>) => g.conflicts.mockRejectedValue(new Error("git merge-tree failed: bad ref")), `the conflict check of origin/main with greg/wt-12-store-the-runs at ddddddd failed: git merge-tree failed: bad ref. ${read}`],
      ["a merge of more than the base", (g: ReturnType<typeof fakeGitHub>) => g.foreignMerges.mockResolvedValue([fix]), `ddddddd merges more than origin/main. ${read}`],
      ["a failed read of the parents", (g: ReturnType<typeof fakeGitHub>) => g.foreignMerges.mockRejectedValue(new Error("git rev-list failed: bad object")), `the read of the merge parents failed: git rev-list failed: bad object. ${read}`],
    ] as const) {
      const lines: string[] = [];
      const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview, log: (line) => lines.push(line) });
      fake.watches.get.mockResolvedValue(
        watchWithRuns({ prUrl, runs: [run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run3", kind: "merge", status: "done" }), handoffRun({ id: "run9", status: "running" })] }),
      );
      fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
      github.head.mockResolvedValue(fix);
      github.ownCommits.mockResolvedValue([fix]);
      arrange(github);
      await runner.claim();
      await runner.idle();
      const shape = (runUpdates()[0]![1] as { handoffShape: object }).handoffShape;
      const logged = lines.filter((l) => l.startsWith("run run9: ") && l.endsWith(read));
      expect([name, "range" in shape, calls[0]!.prompt.includes("## The range of this review"), logged]).toEqual([name, false, false, [`run run9: ${line}`]]);
    }
  });

  it("check the range with the branch, the base and the commits of the range, and keep it when the checks pass (WT-895)", async () => {
    const covers = "c".repeat(40);
    const fix = "d".repeat(40);
    const lines: string[] = [];
    const { fake, runner, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview, log: (line) => lines.push(line) });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, runs: [run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run3", kind: "merge", status: "done" }), handoffRun({ id: "run9", status: "running" })] }));
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
    github.head.mockResolvedValue(fix);
    github.ownCommits.mockResolvedValue([fix]);
    await runner.claim();
    await runner.idle();
    expect(github.conflicts).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", base: "main", head: fix });
    expect(github.foreignMerges).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", commits: [fix], base: "main" });
    expect(runUpdates()[0]![1]).toEqual({ handoffShape: expect.objectContaining({ range: { from: covers, to: fix, commits: [fix], files: null } }), runner: RUNNER_ID });
    expect(lines.filter((l) => l.includes("The handoff reads the branch against"))).toEqual([]);
  });

  it("after a Fix here, an answer run or a failed merge run with a closed round, record the range of the commits after the round, and start the prompt with it (WT-1022)", async () => {
    const covers = "c".repeat(40);
    const fix = "d".repeat(40);
    for (const [name, runs] of [
      ["after a dev run (Fix here)", [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run4", kind: "dev", status: "done" })]],
      ["after an answer run", [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run4", kind: "answer", status: "done" })]],
      ["after a failed merge run", [run({ id: "run1", kind: "dev", status: "done" }), run({ id: "run2", kind: "handoff", status: "done" }), run({ id: "run3", kind: "merge", status: "failed" })]],
    ] as const) {
      const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, runs: [...runs, handoffRun({ id: "run9", status: "running" })] }));
      fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: covers }]);
      github.head.mockResolvedValue(fix);
      github.ownCommits.mockResolvedValue([fix]);
      await runner.claim();
      await runner.idle();
      const range = { from: covers, to: fix, commits: [fix], files: null };
      expect([name, runUpdates()[0]]).toEqual([name, ["run9", { handoffShape: expect.objectContaining({ range }), runner: RUNNER_ID }]]);
      expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: covers, to: fix, base: "main" });
      expect(calls[0]!.prompt).toContain("This handoff run comes after a closed review round.");
      expect(calls[0]!.prompt.indexOf("## The range of this review")).toBeLessThan(calls[0]!.prompt.indexOf("## 0. Merge the base"));
    }
  });

  it("read the branch against its base and log one line when the read of the rounds fails on a first handoff (WT-1022)", async () => {
    const lines: string[] = [];
    const { fake, runner, calls, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview, log: (l) => lines.push(l) });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, runs: [run({ id: "run1", kind: "dev", status: "done" }), handoffRun({ id: "run9", status: "running" })] }));
    fake.reviews.list.mockRejectedValue(new Error("HTTP 502"));
    await runner.claim();
    await runner.idle();
    const shape = (runUpdates()[0]![1] as { handoffShape: object }).handoffShape;
    expect(["range" in shape, calls[0]!.prompt.includes("## The range of this review")]).toEqual([false, false]);
    expect(lines.filter((l) => l.startsWith("run run9: the commits after"))).toEqual(["run run9: the commits after the newest round: HTTP 502. The handoff reads the branch against main."]);
  });

  it("read the branch against its base with no closed round, no commit with changes of its own after it, more than 50, a full handoff, a hand back after the round, or a reviewer run of another watch (#510 B1, WT-1022)", async () => {
    const covers = "c".repeat(40);
    const own = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(40, "d"));
    const closed = [{ ...review(), coversSha: covers }];
    const reviewer = run({ id: "run2", kind: "handoff", status: "done" });
    const merged = [run({ id: "run1", kind: "dev", status: "done" }), reviewer, run({ id: "run3", kind: "merge", status: "done" })];
    const handedBack = [run({ id: "run1", kind: "dev", status: "done" }), reviewer, run({ id: "run4", kind: "handoff", status: "done", handedBack: true }), run({ id: "run5", kind: "dev", status: "done" })];
    const read = "The handoff reads the branch against main.";
    for (const [name, rounds, commits, fullHandoff, runs, line] of [
      ["no round", [], own(1), false, merged, null],
      ["an open round", [{ ...review(), coversSha: null }], own(1), false, merged, null],
      ["a clean merge", closed, [], false, merged, null],
      ["more than 50 commits", closed, own(REVIEW_RANGE_COMMITS_MAX + 1), false, merged, null],
      ["with fullHandoff", closed, own(1), true, merged, null],
      ["a hand back after the round", closed, own(1), false, handedBack, `run run9: run run4 handed back the PR after the round at ccccccc. ${read}`],
      ["a reviewer run of another watch", closed, own(1), false, merged.filter((x) => x.id !== "run2"), `run run9: the reviewer run run2 of the round at ccccccc is not a run of the watch. ${read}`],
    ] as const) {
      const lines: string[] = [];
      const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun({ id: "run9" })], found: inReview, log: (l) => lines.push(l) });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl, fullHandoff, runs: [...runs, handoffRun({ id: "run9", status: "running" })] }));
      fake.reviews.list.mockResolvedValue([...rounds]);
      github.head.mockResolvedValue("e".repeat(40));
      github.ownCommits.mockResolvedValue([...commits]);
      await runner.claim();
      await runner.idle();
      const shape = (runUpdates()[0]![1] as { handoffShape: object }).handoffShape;
      const logged = lines.filter((l) => l.endsWith(read));
      expect([name, "range" in shape, calls[0]!.prompt.includes("## The range of this review"), logged]).toEqual([name, false, false, line === null ? [] : [line]]);
      if (fullHandoff) expect(fake.reviews.list).not.toHaveBeenCalled();
    }
  });

  it("run the blocks of the safe shape on a stacked PR, whose base is not main", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    withPr(fake);
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fetch origin in the worktree of the issue before the agent starts", async () => {
    const { fake, runner, calls, github } = setup({ queue: [handoffRun()], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    // The first fetch is the one in the root, before make worktree.
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
    expect(github.fetch.mock.invocationCallOrder[1]).toBeGreaterThan(github.findOpenPr.mock.invocationCallOrder[0]!);
    expect(github.fetch.mock.invocationCallOrder[1]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
  });

  it("fail with the error of git when the fetch fails, and start no agent", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    withPr(fake);
    github.fetch.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("git fetch failed: fatal: unable to access"));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "git fetch failed: fatal: unable to access", runner: RUNNER_ID }]]);
  });

  it("send to setPr the time that the PR opened on GitHub, not the time of the run, for a watch with no PR", async () => {
    const { fake, runner, github } = setup({ queue: [handoffRun()], found: inReview });
    const createdAt = "2026-10-01T07:15:00.000Z";
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "main", createdAt });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: createdAt, expectedPrUrl: null });
  });

  // setPr writes nothing and gives the watch with the PR that another writer set after the read.
  it("fail when setPr gives the watch with another PR than the open PR, and start no agent", async () => {
    const { fake, runner, calls, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: other }));
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: `The open PR of greg/wt-12-store-the-runs changed from ${other} to ${prUrl}.`, runner: RUNNER_ID }],
    ]);
  });

  it("work on the open PR when setPr gives the watch with a new URL of the same PR", async () => {
    const { fake, runner, calls } = setup({ queue: [handoffRun()], found: inReview });
    const renamed = "https://github.com/Buzdyk/WatchTower/pull/9";
    fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: renamed }));
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
  });

  it("work on the PR of the watch when the repo moved, on the URL that gh gives, and keep the URL of the watch", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: calling(["update_pr", { body: "## What\nNew body" }]),
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/old/watchtower/pull/9" }));
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.claim();
    await runner.idle();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "old/watchtower" });
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
    expect(github.setPrBody).toHaveBeenCalledWith(expect.objectContaining({ url: prUrl }));
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  // The target repo can have an open PR with the number of the PR of the watch in another repo (WT-693).
  it("fail when the open PR of the branch has the number of the PR of the watch in another repo, and start no agent", async () => {
    const other = "https://github.com/buzdyk/hapsland/pull/9";
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    withPr(fake);
    github.findOpenPr.mockResolvedValueOnce({ url: other, base: "main", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
    expect(calls).toHaveLength(0);
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: `The open PR of greg/wt-12-store-the-runs changed from ${prUrl} to ${other}.`, runner: RUNNER_ID }],
    ]);
  });

  it("fail with the gh error when the name of the repo of the watch does not load, and start no agent", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/old/watchtower/pull/9" }));
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
    github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: expect.stringContaining("gh api failed: HTTP 502"), runner: RUNNER_ID }]]);
  });

  it("record the outcome of a handoff run with the runner of the turn (ADR 0031)", async () => {
    const outcome = { sliceBlocking: 1, sliceNonBlocking: 2, regrillBlocking: 0, proofDefects: 1, shotOnlyDefects: 0, rounds: 2 };
    const { fake, runner, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: calling(["record_handoff_outcome", outcome]),
    });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(runUpdates()).toContainEqual(["run1", { handoffOutcome: outcome, runner: RUNNER_ID }]);
  });

  // WT-1043: the turn gives the log of the runner to the toolset, so a failed conflict check of close_review logs.
  it("log a failed conflict check of close_review in the log of the runner, and close the round", async () => {
    const lines: string[] = [];
    const sha = "b".repeat(40);
    const t = setup({
      queue: [handoffRun()],
      found: inReview,
      log: (line) => lines.push(line),
      script: async function* ({ call }) {
        yield init("sdk-1");
        t.github.fetch.mockRejectedValueOnce(new Error("could not read from remote"));
        await call("close_review", { reviewId: "r1", coversSha: sha });
        yield result();
      },
    });
    withPr(t.fake);
    await t.runner.claim();
    await t.runner.idle();
    expect(lines).toContainEqual(expect.stringContaining(`run run1: close_review closes the round with no conflict check of ${sha}: could not read from remote`));
    expect(t.fake.reviews.close).toHaveBeenCalledWith("r1", { coversSha: sha, authorRunId: "run1" });
  });

  it("fail with the error of gh, masked, when gh cannot read the PR at the start", async () => {
    const { runner, calls, github, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      env: { GH_TOKEN: "gh-secret-123", PATH: "/bin" },
    });
    github.findOpenPr.mockRejectedValueOnce(new Error("gh pr view failed: bad token gh-secret-123"));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "gh pr view failed: bad token [redacted]", runner: RUNNER_ID }]]);
  });

  it("run the steps and get the skills and the lines of the stored shape (ADR 0031)", async () => {
    const shape = { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: "jev@1", pOutput: 0.9, pLight: 0.9, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { fake, runner, calls } = setup({ queue: [handoffRun({ handoffShape: shape })], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(handoffPrompt(9, { proof: "output", review: "light", maxRounds: 2 }));
    expect(calls[0]!.prompt).toContain("`/proof-pr 9 output`");
    // A light review runs no /grill-pr agent, and the steps replace handoff-pr.
    expect(calls[0]!.options.skills).toEqual(handoffSkills(shape).map(pluginSkill));
    expect(calls[0]!.options.skills).toEqual(["wt:grill-pr-review", "wt:proof-pr"]);
    expect((calls[0]!.options.systemPrompt as { append: string }).append).toContain("Follow the steps in your first message");
  });

  it("a handoff turn loads the bundle version of its claim and lists the skills of the shape from its table", async () => {
    // Version 7 of the claim: the full review runs /grill-pr-review. Version 8 is the current version.
    const handoff = defaultHandoffFiles();
    const table = JSON.parse(handoff.find((f) => f.path === "handoff/shapes.json")!.content);
    table.reviews.full.skills = ["grill-pr-review", "proof-pr"];
    const files = handoff.map((f) =>
      f.path === "handoff/shapes.json" ? { ...f, content: JSON.stringify(table) } : f.path === "handoff/full-review.md" ? { ...f, content: "## 2. Review\n\nRun `/grill-pr-review` on PR #{{pr}}." } : f,
    );
    const v7 = bundleVersion({ id: "bv7", number: 7, files: [...BUNDLE_FILES, ...files] });
    const shape = { proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "jev-unsure", model: "jev@1", pOutput: 0.1, pLight: 0.1, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { fake, runner, calls } = setup({ queue: [], found: inReview });
    withPr(fake);
    fake.teams.bundle.mockResolvedValue(bundleVersion({ id: "bv8", number: 8 }));
    const cwd = "/repo/.worktrees/wt-12";
    await runner.startRun(handoffRun({ handoffShape: shape }), { kind: "handoff", prompt: "Hand off PR #9.", cwd, branch: "greg/wt-12-store-the-runs", worktree: cwd, prUrl, bundle: v7 });
    expect(fake.teams.bundle).not.toHaveBeenCalled();
    expect(fake.runs.setBundle).toHaveBeenCalledWith("run1", expect.objectContaining({ bundleVersionId: "bv7" }), expect.anything());
    expect(calls[0]!.options.skills).toEqual(["wt:grill-pr-review", "wt:proof-pr"]);
  });

  it("run the steps of a skim shape with only proof-pr, and tell the main agent that it holds the two seats (WT-825)", async () => {
    const shape = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", model: "jev@1", pOutput: 0.9, pLight: 0.5, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2, head: "f".repeat(40) } as const;
    const { fake, runner, calls, github } = setup({ queue: [handoffRun({ handoffShape: shape })], found: inReview });
    withPr(fake);
    github.head.mockResolvedValue("f".repeat(40));
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(handoffPrompt(9, { proof: "output", review: "skim", maxRounds: 2 }));
    expect(calls[0]!.options.skills).toEqual(["wt:proof-pr"]);
    const append = (calls[0]!.options.systemPrompt as { append: string }).append;
    expect(append).toContain("You, the main agent, hold the two seats, and start no subagent.");
    expect(append).not.toContain("Different agents hold the two seats.");
  });

  it("start a run with no shape with the blocks, the skills and the lines of the shape that it picks, not /handoff-pr (ADR 0031)", async () => {
    const { fake, runner, calls } = setup({ queue: [handoffRun({ handoffShape: null })], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
    expect(calls[0]!.options.skills).toEqual(handoffSkills({ proof: "shots", review: "full" }).map(pluginSkill));
    const append = (calls[0]!.options.systemPrompt as { append: string }).append;
    expect(append).toContain("Follow the steps in your first message");
    expect(append).toContain("close_review, as the steps say.");
  });

  it("get Agent, Skill, only the skills of the safe shape, the runner tools, hand_back and no open_pr", async () => {
    const { runner, calls } = setup({ queue: [handoffRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash", "Agent", "SendMessage", "Skill"]);
    expect(options.skills).toEqual(["wt:grill-pr", "wt:proof-pr"]);
    // No agents definition: its skills field would preload the skills into each subagent.
    expect(options.agents).toBeUndefined();
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowedTools).toEqual(
      expect.arrayContaining([
        "Agent",
        "Skill",
        "mcp__watchtower__push_branch",
        "mcp__watchtower__update_pr",
        "mcp__watchtower__upload_proof",
        "mcp__watchtower__save_issue_document",
        "mcp__watchtower__ask_question",
        "mcp__watchtower__record_decision",
        // The run writes its review round. Each subagent calls the same server as the same run.
        "mcp__watchtower__open_review",
        "mcp__watchtower__post_finding",
        "mcp__watchtower__get_review",
        "mcp__watchtower__list_reviews",
        "mcp__watchtower__answer_finding",
        "mcp__watchtower__resolve_finding",
        "mcp__watchtower__close_review",
      ]),
    );
    expect(options.allowedTools).not.toContain("mcp__watchtower__open_pr");
    expect(options.allowedTools).toContain("mcp__watchtower__hand_back");
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain("handoff run on PR #9");
    expect(append).toContain("docs/agents/runner-tools.md");
    expect(append).toContain("QUESTIONS — PR #9 <step>");
    expect(append).toContain("call record_decision");
    expect(append).toContain("Call hand_back only when the spec does not cover the work of the PR");
    expect(append).not.toContain("This run has no hand_back");
    expect(append).toContain("This run is the author and the reviewer of a review round of the PR.");
  });

  it("get the hand_back hook, as a dev run, and a merge run gets none", async () => {
    const matchers = async (s: ReturnType<typeof setup>) => {
      await s.runner.claim();
      await s.runner.idle();
      return s.calls[0]!.options.hooks!.PostToolUse!.map((m) => m.matcher);
    };
    const handoff = await matchers(setup({ queue: [handoffRun()], found: inReview }));
    expect(handoff).toContain("mcp__watchtower__ask_question");
    expect(handoff).toContain("mcp__watchtower__hand_back");
    expect(await matchers(setup())).toContain("mcp__watchtower__hand_back");
    expect(await matchers(setup({ queue: [handoffRun({ kind: "merge" })], found: inReview }))).not.toContain(
      "mcp__watchtower__hand_back",
    );
  });

  it("put the PR back to draft at hand_back, stop at the call and end done with handedBack and handBack (WT-193, WT-1083)", async () => {
    let hookOutput: unknown;
    let res: unknown;
    const { runner, linear, github, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        res = await call("hand_back", { reason: "too-big", gap: "The fixes need a second PR." });
        const matcher = options.hooks!.PostToolUse!.find((m) => m.matcher === "mcp__watchtower__hand_back")!;
        hookOutput = await matcher.hooks[0]!({} as never, "t1", signal);
        yield result({ subtype: "error_during_execution" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(res).not.toMatchObject({ isError: true });
    expect(hookOutput).toMatchObject({ continue: false, stopReason: "Handed back to Scoping." });
    expect(github.markPrDraft).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", url: prUrl });
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      "Handed back by Watch Tower (too-big): The fixes need a second PR.\n\nThis run opened no review round.",
    );
    expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handedBack: true, handBack: { reason: "too-big", gap: "The fixes need a second PR." } }]);
  });

  it("the end write fails after hand_back and the run keeps handedBack (WT-193)", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { reason: "underscoped", gap: "The spec does not say which store." });
        yield result({ subtype: "error_during_execution" });
      },
    });
    // The api as a store of the flag: the end of the turn fails.
    let handedBack = false;
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      const body = input as { status?: string; handedBack?: boolean };
      if (body.status === "done") throw new Error("HTTP 502");
      if (body.handedBack !== undefined) handedBack = body.handedBack;
      return run({ id, handedBack });
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates()).toContainEqual(["run1", { handedBack: true, handBack: { reason: "underscoped", gap: "The spec does not say which store." }, runner: RUNNER_ID }]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handedBack: true, handBack: { reason: "underscoped", gap: "The spec does not say which store." } }]);
    expect(handedBack).toBe(true);
  });

  it("end a handoff run with no handedBack when it did not hand back", async () => {
    const { runner, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("give upload_proof the secrets of the runner env, so it sends no file with a secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-handoff-"));
    writeFileSync(join(dir, "out.log"), "token gh-secret-123");
    let res: unknown;
    const { runner, linear, worktrees } = setup({
      queue: [handoffRun()],
      found: inReview,
      env: { GH_TOKEN: "gh-secret-123", PATH: "/bin" },
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = await call("upload_proof", { path: "out.log" });
        yield result();
      },
    });
    worktrees.ensureWorktree.mockResolvedValue(dir);
    await runner.claim();
    await runner.idle();
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("contains the value of GH_TOKEN") }] });
    expect(linear.uploadAttachment).not.toHaveBeenCalled();
  });

  it("get a gate whose reasons name the runner tools, for the main agent and each subagent", async () => {
    const { runner, calls } = setup({ queue: [handoffRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    const gate = calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const reason = async (input: never) =>
      ((await gate(input, "t1", signal)) as { hookSpecificOutput?: { permissionDecisionReason?: string } })
        .hookSpecificOutput?.permissionDecisionReason;
    expect(await reason(gateInput("Bash", { command: "git push" }))).toContain("push_branch");
    expect(await reason(gateInput("Bash", { command: "gh pr ready 9" }, "sub-1"))).toContain("update_pr");
    expect(await reason(gateInput("Bash", { command: "gh api -X PATCH repos/o/r/pulls/9" }))).toContain("update_pr");
    expect(await reason(gateInput("mcp__linear__save_document", {}, "sub-1"))).toContain("save_issue_document");
    expect(await reason(gateInput("mcp__watchtower__ask_question", {}, "sub-1"))).toContain("QUESTIONS — PR #9");
    expect(await reason(gateInput("mcp__watchtower__hand_back", {}, "sub-1"))).toContain("QUESTIONS — PR #9");
    expect(await reason(gateInput("mcp__watchtower__ask_question", {}))).toBeUndefined();
  });

  it("wait after a question of the main agent, and resume with the PR tools on the answer", async () => {
    const asks: Script = async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", askInput("Fix SB1 here?", "Fix here", "File"));
      yield result();
    };
    const first = setup({ script: asks, queue: [handoffRun()], found: inReview });
    await first.runner.claim();
    await first.runner.idle();
    expect(first.runUpdates().map(([, update]) => update)).not.toContainEqual(expect.objectContaining({ status: "done" }));

    const second = setup({ queue: [], script: async function* () { yield result(); } });
    second.fake.runs.get.mockResolvedValue(second.stored({ kind: "handoff", branch: "greg/wt-12", worktree: "/wt" }));
    withPr(second.fake);
    second.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await second.runner.poll();
    await second.runner.idle();
    const { options } = second.calls[0]!;
    expect(options.resume).toBe("sdk-1");
    expect(options.cwd).toBe("/wt");
    expect(options.allowedTools).toContain("mcp__watchtower__update_pr");
    expect(second.runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  // A resume of a stored handoff run in a watch with the PR, on an answer or on a chat message.
  function resumeHandoff(over: Partial<Run>, reason: "question-answered" | "chat-reply" = "question-answered", jev?: RunnerDeps["jev"]) {
    const s = setup({ queue: [], script: async function* () { yield result(); }, jev });
    s.fake.runs.get.mockResolvedValue(s.stored({ kind: "handoff", branch: "greg/wt-12", worktree: "/wt", ...over }));
    s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
    s.fake.wakeups.pending.mockResolvedValueOnce([reason === "chat-reply" ? wakeup({ reason, refId: "m1" }) : wakeup()]);
    return s;
  }

  it("fail a resume of a handoff run that has no branch, and start no agent", async () => {
    const { fake, runner, calls, runUpdates } = resumeHandoff({ branch: null });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "A handoff run has no branch.", closeQuestions: "The run failed: A handoff run has no branch. No run reads this answer.", runner: RUNNER_ID, commits: null }]);
  });

  it("record no stop activity when a stop comes during the ack of a resume that starts no agent", async () => {
    const { fake, runner, calls } = resumeHandoff({ branch: null });
    let stopping: Promise<void> | undefined;
    fake.wakeups.ack.mockImplementation(async (id: string) => {
      stopping ??= runner.stop();
      return wakeup({ id });
    });
    await runner.poll();
    await runner.idle();
    await stopping;
    expect(stopping).toBeDefined();
    expect(calls).toHaveLength(0);
    expect(fake.runs.addActivity).not.toHaveBeenCalled();
  });

  it("resume a handoff run on the PR of the watch, checked again", async () => {
    const { fake, runner, calls, github } = resumeHandoff({});
    await runner.poll();
    await runner.idle();
    expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/wt", branch: "greg/wt-12" });
    expect(fake.watches.get).toHaveBeenCalledWith("w1");
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__update_pr");
  });

  it("keep handoff-pr and the lines of /handoff-pr on a resume of a run with no shape (ADR 0031)", async () => {
    const { runner, calls } = resumeHandoff({ handoffShape: null });
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.skills).toEqual(["wt:handoff-pr", "wt:grill-pr", "wt:grill-pr-review", "wt:proof-pr"]);
    const append = (calls[0]!.options.systemPrompt as { append: string }).append;
    expect(append).not.toContain("Follow the steps in your first message");
    expect(append).toContain("close_review, as /wt:handoff-pr says.");
  });

  it("keep the skills and the lines of the stored shape on a resume (ADR 0031)", async () => {
    const shape = { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: "jev@1", pOutput: 0.9, pLight: 0.9, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { runner, calls } = resumeHandoff({ handoffShape: shape });
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.skills).toEqual(["wt:grill-pr-review", "wt:proof-pr"]);
    const append = (calls[0]!.options.systemPrompt as { append: string }).append;
    expect(append).toContain("Follow the steps in your first message");
    expect(append).toContain("close_review, as the steps say.");
  });

  it("load the bundle version that the run recorded on a resume of a run with a shape, not the current version (ADR 0034)", async () => {
    // Version 10 of the claim: the full review also loads grill-pr-review. Version 11 is the current version, with the
    // default skills.
    const handoff = defaultHandoffFiles();
    const table = JSON.parse(handoff.find((f) => f.path === "handoff/shapes.json")!.content);
    table.reviews.full.skills = ["grill-pr", "grill-pr-review", "proof-pr"];
    const v10 = bundleVersion({ id: "bv10", number: 10, files: [...BUNDLE_FILES, ...handoff.map((f) => (f.path === "handoff/shapes.json" ? { ...f, content: JSON.stringify(table) } : f))] });
    const shape = { proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "jev-unsure", model: "jev@1", pOutput: 0.1, pLight: 0.1, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { fake, runner, calls } = resumeHandoff({ handoffShape: shape, bundleVersionId: "bv10", bundleVersion: { bundle: "wt", number: 10 } });
    fake.bundles.version.mockResolvedValue(v10);
    fake.teams.bundle.mockResolvedValue(bundleVersion({ id: "bv11", number: 11, files: [...BUNDLE_FILES, ...handoff] }));
    await runner.poll();
    await runner.idle();
    expect(fake.bundles.version).toHaveBeenCalledWith("wt", 10);
    expect(fake.teams.bundle).not.toHaveBeenCalled();
    expect(fake.runs.setBundle).toHaveBeenCalledWith("run1", expect.objectContaining({ bundleVersionId: "bv10" }), expect.anything());
    expect(calls[0]!.options.skills).toEqual(["wt:grill-pr", "wt:grill-pr-review", "wt:proof-pr"]);
  });

  it("send the recorded bundle version with the change to running of a run with a shape, so a turn that fails before it records a version keeps it (ADR 0034)", async () => {
    const shape = { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: "jev@1", pOutput: 0.9, pLight: 0.9, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { fake, runner, calls, runUpdates } = resumeHandoff({ handoffShape: shape, bundleVersionId: "bv10", bundleVersion: { bundle: "wt", number: 10 } });
    fake.bundles.version.mockRejectedValue(new Error("api down"));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.setBundle).not.toHaveBeenCalled();
    expect(runUpdates().find(([, change]) => (change as { status?: string }).status === "running")).toEqual(["run1", expect.objectContaining({ bundleVersionId: "bv10" })]);
  });

  it("send no bundle version with the change to running of a handoff run with no shape: its turn loads the current version", async () => {
    const { runner, runUpdates } = resumeHandoff({ handoffShape: null, bundleVersionId: "bv10", bundleVersion: { bundle: "wt", number: 10 } });
    await runner.poll();
    await runner.idle();
    const running = runUpdates().find(([, change]) => (change as { status?: string }).status === "running");
    expect(running).toBeDefined();
    expect(running![1]).not.toHaveProperty("bundleVersionId");
  });

  it("resume a handoff run with the shape that it stored, and ask Jev no second time (ADR 0031)", async () => {
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn() };
    const handoffShape = { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.9, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [] as string[], codeLines: 40, testLines: 0, maxRounds: 2 } as const;
    const { runner, calls, runUpdates } = resumeHandoff({ handoffShape }, "question-answered", jev);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(jev.handoff).not.toHaveBeenCalled();
    expect(runUpdates().filter(([, change]) => "handoffShape" in (change as object))).toEqual([]);
  });

  it("resume a handoff run on a stacked PR, whose base is not main", async () => {
    const { runner, calls, github } = resumeHandoff({});
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__update_pr");
  });

  it("give a watch with no PR the open PR of the branch on a resume of a handoff run, and work on it", async () => {
    const { fake, runner, calls } = resumeHandoff({});
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: null }));
    await runner.poll();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__update_pr");
  });

  it("fail a resume of a handoff run whose PR merged, name the state, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = resumeHandoff({});
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z", base: "main", closedAt: "2026-11-27T10:00:00.000Z" });
    await runner.poll();
    await runner.idle();
    expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/wt", branch: "greg/wt-12" });
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/wt", url: prUrl });
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: `${prUrl} is merged. A handoff run needs an open PR.`, closeQuestions: `The run failed: ${prUrl} is merged. No run reads this answer.`, runner: RUNNER_ID, commits: null }]);
  });

  it("fail a resume of a handoff run whose PR closed, name the state, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = resumeHandoff({});
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: `${prUrl} is closed. A handoff run needs an open PR.`, closeQuestions: `The run failed: ${prUrl} is closed. No run reads this answer.`, runner: RUNNER_ID, commits: null }]);
  });

  // gh gives no state: the error names the branch, and the answer names the PR of the watch, as before WT-970.
  it("fail a resume of a handoff run with the error of the branch when the read of the state of the PR fails, and log one line", async () => {
    const lines: string[] = [];
    const s = setup({ queue: [], script: async function* () { yield result(); }, log: (l) => lines.push(l) });
    s.fake.runs.get.mockResolvedValue(s.stored({ kind: "handoff", branch: "greg/wt-12", worktree: "/wt" }));
    s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    s.github.findOpenPr.mockResolvedValueOnce(null);
    s.github.prState.mockRejectedValue(new Error("gh pr view failed: HTTP 502"));
    await s.runner.poll();
    await s.runner.idle();
    expect(s.calls).toHaveLength(0);
    expect(s.runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "greg/wt-12 has no open PR.", closeQuestions: `The run failed: ${prUrl} is no longer open. No run reads this answer.`, runner: RUNNER_ID, commits: null }]);
    expect(lines.filter((l) => l.includes("gh pr view failed: HTTP 502"))).toHaveLength(1);
  });

  it("send the error of the PR check as the answer to the open questions when the watch has no PR", async () => {
    const { fake, runner, github, runUpdates } = resumeHandoff({});
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: null }));
    github.findOpenPr.mockResolvedValueOnce(null);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: "greg/wt-12 has no open PR.", closeQuestions: "The run failed: greg/wt-12 has no open PR. No run reads this answer.", runner: RUNNER_ID, commits: null },
    ]);
  });

  // The read of the watch after the PR check fails: the answer has no PR of the run, so it is the error of the check.
  it("send the error of the PR check as the answer to the open questions when the read of the watch fails", async () => {
    const { fake, runner, github, runUpdates } = resumeHandoff({});
    const watch = watchWithRuns({ prUrl });
    let failed = false;
    fake.watches.get.mockImplementation(async () => {
      if (github.findOpenPr.mock.calls.length === 0 || failed) return watch;
      failed = true;
      throw new Error("GET /watches/w1 failed: 503");
    });
    github.findOpenPr.mockResolvedValueOnce(null);
    await runner.poll();
    await runner.idle();
    expect(failed).toBe(true);
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: "greg/wt-12 has no open PR.", closeQuestions: "The run failed: greg/wt-12 has no open PR. No run reads this answer.", runner: RUNNER_ID, commits: null },
    ]);
  });

  it("fail a resume of a handoff run whose branch has another open PR, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = resumeHandoff({});
    github.findOpenPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining(`changed from ${prUrl} to https://github.com/buzdyk/watchtower/pull/11`), closeQuestions: expect.stringMatching(/ to https:\/\/github\.com\/buzdyk\/watchtower\/pull\/11\. No run reads this answer\.$/), runner: RUNNER_ID, commits: null },
    ]);
  });

  it("fail a resume of a handoff run with the error of gh when gh cannot read the PR", async () => {
    const { runner, calls, github, runUpdates } = resumeHandoff({});
    github.findOpenPr.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 401: Bad credentials"));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "gh pr view failed: HTTP 401: Bad credentials", closeQuestions: "The run failed: gh pr view failed: HTTP 401: Bad credentials. No run reads this answer.", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a done handoff run done after a chat message when its PR merged, and tell the user in the messages", async () => {
    const { fake, runner, calls, github, runUpdates } = resumeHandoff({ status: "done" }, "chat-reply");
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z", base: "main", closedAt: "2026-11-27T10:00:00.000Z" });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack).toHaveBeenCalled();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: `The agent could not reply: ${prUrl} is merged. A handoff run needs an open PR.`, note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("keep a waiting handoff run waiting after a chat message when its PR merged", async () => {
    const { fake, runner, calls, github, runUpdates } = resumeHandoff({ status: "waiting" }, "chat-reply");
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z", base: "main", closedAt: "2026-11-27T10:00:00.000Z" });
    fake.questions.list.mockImplementation(async (params) =>
      params?.status === "open" ? [question({ status: "open", answer: null })] : [],
    );
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", {
      text: `The agent could not reply: ${prUrl} is merged. A handoff run needs an open PR. It still waits for your answer.`,
      note: true,
    }, { timeoutMs: POST_TIMEOUT_MS });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed handoff run failed, with its earlier error, after a chat turn", async () => {
    const { runner, calls, runUpdates } = resumeHandoff(
      { status: "failed", error: "git push failed: rejected" },
      "chat-reply",
    );
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed handoff run failed, with its earlier error, after a chat message when its PR merged, and tell the user in the messages", async () => {
    const { fake, runner, calls, github, runUpdates } = resumeHandoff(
      { status: "failed", error: "git push failed: rejected" },
      "chat-reply",
    );
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z", base: "main", closedAt: "2026-11-27T10:00:00.000Z" });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: `The agent could not reply: ${prUrl} is merged. A handoff run needs an open PR.`, note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
  });

  it("record a decision for an item that takes its recommendation, and go on", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("record_decision", {
          question: "Fix TP2 here?",
          options: [
            { key: "a", label: "Fix here" },
            { key: "b", label: "File" },
          ],
          pick: "b",
          reason: "Past medium effort.",
        });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.questions.record).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1", pick: "b" }));
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });
});
