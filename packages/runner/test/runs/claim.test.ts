import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError, type InProgressWatch, RELEASE_TEST_BRANCH, Run, RUN_IS_NOT_RUNNING, UnreadableBodyError, UnreadableRunError, type Wakeup } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it, vi } from "vitest";
import { CONTRACT_STOP, PROJECT_CONTRACT_STOP } from "../../src/claim.ts";
import type { RunnerDeps } from "../../src/runner.ts";
import type { ChangeStream, StreamEvent } from "../../src/events.ts";
import { createWorktrees, type ExecFn } from "../../src/worktree.ts";
import {
  askInput,
  storeSettings,
  deferred,
  draft,
  draftDoc,
  init,
  issue,
  PR_OPENED_AT,
  message,
  result,
  run,
  RUNNER_ID,
  settled,
  wakeup,
  watchWithRuns,
  type Script,
  claimReport,
  claimCalls,
  WT,
} from "../fakes.ts";
import { SAFE_PROMPT, setup } from "../runs-harness.ts";

describe("claim", () => {
  // The limit of the open PRs of the team (max_open_prs).
  describe("the limit of the open PRs", () => {
    const openPr = (n: number) =>
      ({ id: `w${n}`, issue: `WT-${n}`, team: "WT", doneAt: null, prUrl: `https://github.com/buzdyk/watchtower/pull/${n}`, prMergedAt: null, latestRun: null, branch: null }) as InProgressWatch;

    // The api of the claim: one queued dev run, that skipDev skips.
    function devQueue(fake: ReturnType<typeof setup>["fake"]) {
      let queued: Run | null = run({ id: "dev1", issue: "WT-12" });
      fake.runs.claim.mockImplementation(async (query?: { skipDev?: true }) => {
        if (query?.skipDev || !queued) return null;
        const next = queued;
        queued = null;
        return next;
      });
    }

    it("claims no dev run at the limit, and claims it after the merge of a PR", async () => {
      const store = await storeSettings({ maxOpenPrs: 2 });
      const clock = { now: Date.now() };
      const { fake, runner, calls } = setup({ queue: [], settings: store.settings, now: () => clock.now });
      devQueue(fake);
      fake.inProgress.list.mockResolvedValue([openPr(1), openPr(2)]);
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalledWith(expect.objectContaining({ skipDev: true }));
      expect(calls).toHaveLength(0);
      expect(fake.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: { count: 2, limit: 2 } }), WT);
      // The PR of WT-2 merges: the claim after the next read of the open watches, at most mergeMs later, gives the dev
      // run.
      fake.inProgress.list.mockResolvedValue([openPr(1), { ...openPr(2), prMergedAt: "2026-11-15T05:00:00.000Z" }]);
      await runner.claim();
      expect(calls).toHaveLength(0);
      clock.now += 60_000;
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.prompt).toContain("WT-12");
    });

    // GitHub closed the PR of WT-2 with no merge: its watch stays open, and the merged check frees its place.
    it("does not count a PR that the merged check saw closed", async () => {
      const store = await storeSettings({ maxOpenPrs: 2 });
      const clock = { now: Date.now() };
      const { fake, runner, calls, github } = setup({ queue: [], settings: store.settings, now: () => clock.now, mergeMain: "never" });
      devQueue(fake);
      fake.inProgress.list.mockResolvedValue([openPr(1), openPr(2)]);
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalledWith(expect.objectContaining({ skipDev: true }));
      expect(calls).toHaveLength(0);
      github.prState.mockImplementation(async ({ url }: { url: string }) =>
        url === openPr(2).prUrl ? { state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" } : { state: "OPEN", mergedAt: null, base: "main", closedAt: null },
      );
      await runner.checkMergedPrs();
      clock.now += 60_000;
      fake.runs.claim.mockClear();
      await runner.claim();
      await runner.idle();
      expect(fake.runs.claim.mock.calls.some(([q]) => (q as { skipDev?: true } | undefined)?.skipDev)).toBe(false);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.prompt).toContain("WT-12");
      expect(fake.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ openPrs: { count: 1, limit: 2 } }), WT);
    });

    it("follows a change of the setting at the next claim, with no restart", async () => {
      const store = await storeSettings({ maxOpenPrs: 2 });
      const { fake, runner, calls } = setup({ queue: [], settings: store.settings });
      devQueue(fake);
      fake.inProgress.list.mockResolvedValue([openPr(1), openPr(2)]);
      await runner.claim();
      expect(calls).toHaveLength(0);
      await store.write({ maxOpenPrs: 3 });
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(1);
      expect(fake.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ openPrs: { count: 2, limit: 3 } }), WT);
    });

    // The watch of the test PR of the release checks does not count: it has testPr. A PR of another watch counts.
    it("does not count the watch of the test PR of the release checks", async () => {
      const store = await storeSettings({ maxOpenPrs: 2 });
      const { fake, runner } = setup({ queue: [], settings: store.settings });
      const other = { ...openPr(1), id: "w7", issue: "WT-7", branch: "greg/wt-7-x" } as InProgressWatch;
      const testPr = { ...openPr(7), id: "w-test", issue: "WT-99", testPr: true, branch: RELEASE_TEST_BRANCH, latestRun: run({ kind: "handoff", status: "queued", branch: null }) } as InProgressWatch;
      fake.inProgress.list.mockResolvedValue([other, testPr]);
      await runner.claim();
      expect(fake.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: { count: 1, limit: 2 } }), WT);
    });

    it("claims with no skipDev when the setting has no limit", async () => {
      const store = await storeSettings({ maxOpenPrs: null });
      const { fake, runner } = setup({ queue: [], settings: store.settings });
      fake.inProgress.list.mockResolvedValue([openPr(1), openPr(2), openPr(3), openPr(4), openPr(5)]);
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalled();
      expect(fake.runs.claim.mock.calls.some(([q]) => (q as { skipDev?: true }).skipDev)).toBe(false);
      expect(fake.inProgress.list).not.toHaveBeenCalled();
    });
  });

  it("kills the leftover processes of the run at the end of its turn", async () => {
    const { runner, processes } = setup();
    await runner.claim();
    await runner.idle();
    expect(processes.killRun).toHaveBeenCalledWith("run1");
  });

  it("works a Todo issue as a dev run in its worktree", async () => {
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup();
    await runner.claim();
    await runner.idle();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Progress");
    expect(fake.runs.heartbeat).toHaveBeenCalledWith("run1");
    expect(calls[0]!.options.tools).toContain("Edit");
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(calls[0]!.prompt).toContain("WT-12 Store the runs");
    expect(calls[0]!.prompt).toContain("Keep each run in SQLite.");
    expect(runUpdates()).toEqual([
      ["run1", { branch: "greg/wt-12-store-the-runs", base: null }],
      ["run1", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }],
      ["run1", { sdkSessionId: "sdk-1" }],
      ["run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: null }],
    ]);
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: null });
  });

  // The exchanges of the run: the HEAD of the worktree at the start of the turn, and the commits since it at
  // the end.
  describe("the exchange of a turn in a worktree with commits", () => {
    const HEAD = "a".repeat(40);
    const LATER = "b".repeat(40);
    const commits = [
      { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 },
      { sha: "d".repeat(40), subject: "Merge origin/main", files: ["src/b.ts"], added: 1, removed: 0 },
    ];

    it("the first turn sends head after the claim, and commits with its end", async () => {
      const { runner, github, runUpdates } = setup();
      github.exchangeHead.mockResolvedValue(HEAD);
      github.exchangeCommits.mockResolvedValue(commits);
      await runner.claim();
      await runner.idle();
      expect(github.exchangeHead).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12" });
      expect(github.exchangeCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: HEAD });
      expect(runUpdates()).toContainEqual([
        "run1",
        { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12", head: HEAD },
      ]);
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits }]);
    });

    it("a resumed cut turn sends head with the change to running, and its commits start at the exchangeHead of the run", async () => {
      const { fake, runner, github, runUpdates, stored } = setup({ queue: [] });
      const read = stored({ kind: "dev", status: "interrupted", branch: "greg/wt-12", worktree: "/wt", exchangeHead: HEAD });
      fake.runs.get.mockResolvedValue(read);
      // The API keeps the HEAD of the exchange that the turn continues.
      fake.runs.update.mockImplementation(async (id: string) => run({ id, exchangeHead: HEAD }));
      github.exchangeHead.mockResolvedValue(LATER);
      github.exchangeCommits.mockResolvedValue(commits);
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(runUpdates()).toContainEqual(["run1", expect.objectContaining({ status: "running", head: LATER })]);
      expect(github.exchangeCommits).toHaveBeenCalledWith({ cwd: "/wt", from: HEAD });
      expect(runUpdates().at(-1)).toEqual(["run1", expect.objectContaining({ commits })]);
    });

    it("a resume whose worktree the sweep removed sends the HEAD of the worktree that make worktree made again", async () => {
      const { fake, runner, github, worktrees, runUpdates, stored } = setup({ queue: [] });
      const gone = "/repo/.worktrees/wt-12";
      const again = "/repo/.worktrees/wt-12-again";
      fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "interrupted", branch: "greg/wt-12", worktree: gone, cwd: gone }));
      worktrees.present.mockResolvedValue(false);
      worktrees.ensureWorktree.mockResolvedValue(again);
      // The read before the change to running finds no worktree: the open exchange has no HEAD.
      github.exchangeHead.mockImplementation(async ({ cwd }) => (cwd === again ? HEAD : null));
      fake.runs.update.mockImplementation(async (id: string, set: unknown) => run({ id, exchangeHead: (set as { head?: string }).head ?? null }));
      github.exchangeCommits.mockResolvedValue(commits);
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
      await runner.poll();
      await runner.idle();
      expect(runUpdates()).toContainEqual(["run1", { cwd: again, head: HEAD }]);
      expect(github.exchangeCommits).toHaveBeenCalledWith({ cwd: again, from: HEAD });
      expect(runUpdates().at(-1)).toEqual(["run1", expect.objectContaining({ commits })]);
    });

    it("the interrupt of a stop sends the commits of the exchange: the interrupt limit can fail the run", async () => {
      const { fake, runner, github } = setup({
        script: async function* ({ options }) {
          yield init("sdk-1");
          // Waits until the stop aborts the query.
          await new Promise((_, reject) => options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        },
      });
      github.exchangeHead.mockResolvedValue(HEAD);
      github.exchangeCommits.mockResolvedValue(commits);
      await runner.claim();
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { sdkSessionId: "sdk-1" }));
      await runner.stop();
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith("run1", "The runner stopped before the turn ended.", { commits, runner: RUNNER_ID });
      expect(github.exchangeCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: HEAD });
    });

    it("a failed read of the commits logs one line and sends commits null: they are not known", async () => {
      const logs: string[] = [];
      const { runner, github, runUpdates } = setup({ log: (line) => logs.push(line) });
      github.exchangeHead.mockResolvedValue(HEAD);
      github.exchangeCommits.mockRejectedValue(new Error("git log failed: bad revision"));
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(logs).toContain("run run1: the commits of the exchange: git log failed: bad revision");
    });
  });

  it("works a Scoping issue as a scoping run and keeps its status", async () => {
    const { runner, linear, calls } = setup({ found: issue({ status: "Scoping" }) });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  // The contract of a target repo (docs/target-repo.md): a real worktree port reads a fake Makefile, and a fake exec
  // stands in for make worktree.
  describe("the targets of the target repo", () => {
    function repoWithMakefile(makefile: string | null) {
      const repo = mkdtempSync(join(tmpdir(), "runner-targets-"));
      if (makefile !== null) writeFileSync(join(repo, "Makefile"), makefile);
      const make = vi.fn<ExecFn>(async (_file, _args, { env }) => {
        const path = join(repo, ".worktrees", env.NAME!);
        mkdirSync(path, { recursive: true });
        return { stdout: `WORKTREE=${path}\n`, stderr: "" };
      });
      return { repo, make, worktreePort: createWorktrees({ repo, base: "origin/main", exec: make, log: () => {} }) };
    }

    it("works a dev run in a repo in stack mode, with make install in the prompt", async () => {
      const { repo, make, worktreePort } = repoWithMakefile("worktree:\nup:\ndown:\ninstall:\n");
      const { runner, calls } = setup({ worktreePort });
      await runner.claim();
      await runner.idle();
      expect(make).toHaveBeenCalledOnce();
      expect(calls[0]!.options.cwd).toBe(join(repo, ".worktrees", "wt-12"));
      expect(calls[0]!.prompt).toContain("run `make install` in the worktree root");
    });

    it("works a dev run in a repo with no stack, and names no make install in the prompt", async () => {
      const { repo, make, worktreePort } = repoWithMakefile("worktree:\n\tscripts/worktree\n");
      const { runner, calls } = setup({ worktreePort });
      await runner.claim();
      await runner.idle();
      expect(make).toHaveBeenCalledOnce();
      expect(calls[0]!.options.cwd).toBe(join(repo, ".worktrees", "wt-12"));
      expect(calls[0]!.prompt).not.toContain("run `make install`");
      expect(calls[0]!.prompt).toContain("The repo has no `make install`");
    });

    it.each([
      ["only up", "worktree:\nup:\n", "down", "The Makefile of"],
      ["only down", "worktree:\ndown:\n", "up", "The Makefile of"],
      ["no worktree", "up:\ndown:\n", "worktree", "The Makefile of"],
      ["no Makefile", null, "worktree", "has no Makefile"],
    ])("fails a dev run before make worktree in a repo with %s, and names the missing targets", async (_name, makefile, missing, where) => {
      const { make, worktreePort } = repoWithMakefile(makefile);
      const { fake, runner, calls } = setup({ worktreePort });
      await runner.claim();
      await runner.idle();
      expect(make).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      const failed = fake.runs.update.mock.calls.find(([, set]) => (set as { status?: string }).status === "failed");
      const error = (failed![1] as { error: string }).error;
      expect(error).toContain(where);
      expect(error).toContain(`misses the make targets ${missing}.`);
      expect(error).toContain("See docs/target-repo.md");
    });

    // The partial set is the cause, not the fetch: the error does not name the fetch.
    it("fails a dev run with the error of a partial set alone when the fetch of origin also fails", async () => {
      const { repo, make, worktreePort } = repoWithMakefile("worktree:\nup:\n");
      const { fake, runner, github } = setup({ worktreePort });
      github.fetch.mockRejectedValueOnce(new Error("git fetch failed: fatal: unable to access"));
      await runner.claim();
      await runner.idle();
      expect(make).not.toHaveBeenCalled();
      const failed = fake.runs.update.mock.calls.find(([, set]) => (set as { status?: string }).status === "failed");
      expect((failed![1] as { error: string }).error).toBe(
        `The Makefile of ${repo} misses the make targets down. A target repo has worktree, up and down, or worktree only. ` +
          "See docs/target-repo.md of Watch Tower.",
      );
    });

    // The claim reads the Makefile before the fetch. A Makefile that stops to read during the fetch fails the read of
    // make worktree.
    it("fails a dev run with the error of a Makefile that does not read alone when the fetch of origin also fails", async () => {
      const { repo, worktreePort } = repoWithMakefile("worktree:\n");
      const { fake, runner, github } = setup({ worktreePort });
      github.fetch.mockImplementationOnce(async () => {
        rmSync(join(repo, "Makefile"));
        mkdirSync(join(repo, "Makefile"));
        throw new Error("git fetch failed: fatal: unable to access");
      });
      await runner.claim();
      await runner.idle();
      const failed = fake.runs.update.mock.calls.find(([, set]) => (set as { status?: string }).status === "failed");
      const error = (failed![1] as { error: string }).error;
      expect(error).toMatch(new RegExp(`^The Makefile of ${repo} does not read: EISDIR`));
      expect(error).not.toContain("git fetch origin failed");
    });

    it("fails a dev run before make worktree with the error of a Makefile that does not read", async () => {
      const { repo, make, worktreePort } = repoWithMakefile(null);
      mkdirSync(join(repo, "Makefile"));
      const { fake, runner, calls } = setup({ worktreePort });
      await runner.claim();
      await runner.idle();
      expect(make).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      const failed = fake.runs.update.mock.calls.find(([, set]) => (set as { status?: string }).status === "failed");
      const error = (failed![1] as { error: string }).error;
      expect(error).toContain(`The Makefile of ${repo} does not read: EISDIR`);
      expect(error).not.toContain("has no Makefile");
    });

    it("starts a scoping run in a repo with a partial set of targets", async () => {
      const { repo, make, worktreePort } = repoWithMakefile("worktree:\nup:\n");
      const { fake, runner, calls } = setup({ worktreePort, queue: [run({ kind: "scoping" })], found: issue({ status: "Scoping" }) });
      await runner.claim();
      await runner.idle();
      expect(make).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.options.cwd).toBe(repo);
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
    });
  });

  // The store of the api can be one sync old: the live issue decides.
  it.each([
    ["Done", issue({ status: "Done", closedAt: "2026-10-22T10:00:00.000Z" }), "WT-12 is Done."],
    ["Canceled", issue({ status: "Canceled" }), "WT-12 is Canceled."],
    ["Duplicate", issue({ status: "Duplicate" }), "WT-12 is Duplicate."],
    ["a close time", issue({ status: "Scoping", closedAt: "2026-10-22T10:00:00.000Z" }), "WT-12 is Scoping."],
  ])("fails a scoping run on an issue that is closed by %s, with no turn and no draft", async (_name, found, is) => {
    const { fake, runner, calls, linear, runUpdates } = setup({ queue: [run({ kind: "scoping" })], found });
    await runner.claim();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(fake.drafts.open).not.toHaveBeenCalled();
    expect(linear.children).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: `${is} A scoping run needs an open issue.`, runner: RUNNER_ID }],
    ]);
  });

  // A handoff, merge or answer run reads the live issue at its claim too (WT-717). The API queues it with no check of
  // the issue.
  describe.each(["handoff", "merge", "answer"] as const)("a %s run", (kind) => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";

    it.each([
      ["Canceled", issue({ status: "Canceled" }), "WT-12 is Canceled."],
      ["Done", issue({ status: "Done", closedAt: "2026-10-22T10:00:00.000Z" }), "WT-12 is Done."],
      ["a close time", issue({ status: "In Review", closedAt: "2026-10-22T10:00:00.000Z" }), "WT-12 is In Review."],
    ])("fails on an issue that is closed by %s, with no worktree, no fetch and no turn", async (_name, found, is) => {
      const { fake, runner, calls, worktrees, github, runUpdates } = setup({ queue: [run({ kind })], found });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      await runner.claim();
      await runner.idle();
      expect(calls).toEqual([]);
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(github.findOpenPr).not.toHaveBeenCalled();
      expect(github.fetch).not.toHaveBeenCalled();
      // No handoff shape, and no other write: only the failure.
      expect(runUpdates()).toEqual([["run1", { status: "failed", error: `${is} A ${kind} run needs an open issue.`, runner: RUNNER_ID }]]);
    });

    it("starts on an open issue in In Review", async () => {
      const { fake, runner, calls, worktrees } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }) });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      await runner.claim();
      await runner.idle();
      expect(worktrees.ensureWorktree).toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
    });

    // The PR check of the claim comes before the worktree (WT-970).
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    it.each([
      ["the PR of the watch merged", prUrl, { state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z" }, null, `${prUrl} is merged. A ${kind} run needs an open PR.`],
      ["the PR of the watch closed", prUrl, { state: "CLOSED", mergedAt: null }, null, `${prUrl} is closed. A ${kind} run needs an open PR.`],
      ["the watch has no PR", null, { state: "OPEN", mergedAt: null }, null, "greg/wt-12-store-the-runs has no open PR."],
      ["the read of the state fails", prUrl, new Error("gh pr view failed: HTTP 502"), null, "greg/wt-12-store-the-runs has no open PR."],
      ["the branch has another open PR", prUrl, { state: "OPEN", mergedAt: null }, other, `The open PR of greg/wt-12-store-the-runs changed from ${prUrl} to ${other}.`],
    ] as const)("fails when %s, with no worktree, no fetch and no turn", async (_name, watchPr, state, open, error) => {
      const lines: string[] = [];
      const { fake, runner, calls, worktrees, github, runUpdates } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: watchPr }));
      github.findOpenPr.mockResolvedValueOnce(open && { url: open, base: "main", createdAt: PR_OPENED_AT });
      if (state instanceof Error) github.prState.mockRejectedValue(state);
      else github.prState.mockResolvedValue({ ...state, base: "main", closedAt: null });
      await runner.claim();
      await runner.idle();
      expect(calls).toEqual([]);
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(github.fetch).not.toHaveBeenCalled();
      expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-12-store-the-runs" });
      if (watchPr && !open) expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
      else expect(github.prState).not.toHaveBeenCalled();
      if (state instanceof Error) expect(lines.filter((l) => l.includes(state.message))).toHaveLength(1);
      expect(fake.watches.setPr).not.toHaveBeenCalled();
      expect(github.fastForward).not.toHaveBeenCalled();
      expect(runUpdates()).toEqual([["run1", { status: "failed", error, runner: RUNNER_ID }]]);
    });

    it("gives a watch with no PR the open PR of the branch, and works on it", async () => {
      const prompts = { handoff: SAFE_PROMPT, answer: "/wt:answer-pr 9", merge: expect.stringContaining("Merge origin/main into the branch of PR #9.") };
      const { fake, runner, calls } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }) });
      await runner.claim();
      await runner.idle();
      expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
      expect(calls[0]!.prompt).toEqual(prompts[kind]);
    });

    it("fails in a watch without an issue", async () => {
      const { runner, calls, runUpdates } = setup({ queue: [run({ kind, issue: null, prompt: "Go on" })] });
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(runUpdates()).toEqual([["run1", { status: "failed", error: `The ${kind} run has no issue.`, runner: RUNNER_ID }]]);
    });

    it("makes the worktree, fetches and starts the turn when the open PR is the PR of the watch", async () => {
      const { fake, runner, calls, worktrees, github } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }) });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      await runner.claim();
      await runner.idle();
      expect(github.prState).not.toHaveBeenCalled();
      expect(github.findOpenPr.mock.invocationCallOrder[0]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
      expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) });
      expect(calls).toHaveLength(1);
    });
  });

  it.each(["Backlog", "Scoping", "Todo", "In Progress", "In Review"])("starts a scoping run on an open issue in %s", async (status) => {
    const { fake, runner, calls } = setup({ queue: [run({ kind: "scoping" })], found: issue({ status }) });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.drafts.open).toHaveBeenCalledWith("WT-12", expect.objectContaining({ runId: "run1" }));
  });

  it("uses the kind of the run before the status", async () => {
    const { runner, linear, calls } = setup({
      queue: [run({ kind: "dev" })],
      found: issue({ status: "In Progress" }),
    });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).toContain("Edit");
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Progress");
  });

  it.each(["Backlog", "Todo", "In Progress"])(
    "works the dev run of Dev on a sighting on an issue in %s, and the issue ends In Progress",
    async (status) => {
      const { runner, linear, calls, worktrees } = setup({
        queue: [run({ kind: "dev", fromSighting: true })],
        found: issue({ status }),
      });
      await runner.claim();
      await runner.idle();
      expect(worktrees.ensureWorktree).toHaveBeenCalled();
      expect(calls[0]!.options.tools).toContain("Edit");
      if (status === "In Progress") expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Progress");
      else expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Progress");
    },
  );

  it.each(["Todo", "In Progress"])("works a dev run not from a sighting on an issue in %s", async (status) => {
    const { runner, linear, calls, worktrees } = setup({
      queue: [run({ kind: "dev", fromSighting: false })],
      found: issue({ status }),
    });
    await runner.claim();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalled();
    expect(calls[0]!.options.tools).toContain("Edit");
    if (status === "In Progress") expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Progress");
    else expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Progress");
  });

  it.each([
    { fromSighting: true, status: "Scoping", named: "Scoping", needs: "Backlog, Todo, In Progress" },
    { fromSighting: true, status: "In Review", named: "In Review", needs: "Backlog, Todo, In Progress" },
    { fromSighting: true, status: "Done", named: "Done", needs: "Backlog, Todo, In Progress" },
    { fromSighting: true, status: "Canceled", named: "Canceled", needs: "Backlog, Todo, In Progress" },
    { fromSighting: true, status: "", named: "unknown", needs: "Backlog, Todo, In Progress" },
    { fromSighting: false, status: "Backlog", named: "Backlog", needs: "Todo, In Progress" },
    { fromSighting: false, status: "Scoping", named: "Scoping", needs: "Todo, In Progress" },
    { fromSighting: false, status: "In Review", named: "In Review", needs: "Todo, In Progress" },
    { fromSighting: false, status: "Done", named: "Done", needs: "Todo, In Progress" },
    { fromSighting: false, status: "Canceled", named: "Canceled", needs: "Todo, In Progress" },
    { fromSighting: false, status: "", named: "unknown", needs: "Todo, In Progress" },
  ])(
    "fails a dev run with fromSighting $fromSighting on an issue in $named, with no worktree and no status change",
    async ({ fromSighting, status, named, needs }) => {
      const { fake, runner, calls, linear, worktrees, runUpdates } = setup({
        queue: [run({ kind: "dev", fromSighting })],
        found: issue({ status }),
      });
      await runner.claim();
      await runner.idle();
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(linear.setStatus).not.toHaveBeenCalled();
      expect(fake.runs.heartbeat).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(runUpdates()).toEqual([
        ["run1", { status: "failed", error: `WT-12 has status ${named}. A dev run needs ${needs}.`, runner: RUNNER_ID }],
      ]);
    },
  );

  it.each(["In Progress", "In Review", "Done", "Backlog"])(
    "fails a run without a kind on an issue in %s",
    async (status) => {
      const { fake, runner, worktrees, runUpdates } = setup({ found: issue({ status }) });
      await runner.claim();
      await runner.idle();
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(fake.runs.heartbeat).not.toHaveBeenCalled();
      expect(runUpdates()).toEqual([
        ["run1", { status: "failed", error: expect.stringContaining(`WT-12 has status ${status}`), runner: RUNNER_ID }],
      ]);
    },
  );

  it("fails the run when Linear fails", async () => {
    const { fake, runner, linear, runUpdates } = setup();
    linear.getIssue.mockRejectedValueOnce(new Error("Linear could not get WT-12: Entity not found"));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: "Linear could not get WT-12: Entity not found", runner: RUNNER_ID }],
    ]);
  });

  it("fails the run when the worktree cannot be made", async () => {
    const { fake, runner, linear, worktrees, runUpdates } = setup();
    worktrees.ensureWorktree.mockRejectedValueOnce(new Error("make worktree NAME=wt-12 failed: no slot"));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { branch: "greg/wt-12-store-the-runs", base: null }],
      ["run1", { status: "failed", error: "make worktree NAME=wt-12 failed: no slot", runner: RUNNER_ID }],
    ]);
  });

  it("fails the run when its first heartbeat fails, and starts no agent", async () => {
    const { fake, runner, calls, runUpdates } = setup();
    fake.runs.heartbeat.mockRejectedValueOnce(new Error("HTTP 500"));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([
      ["run1", { branch: "greg/wt-12-store-the-runs", base: null }],
      ["run1", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }],
      ["run1", { status: "failed", error: "HTTP 500", runner: RUNNER_ID }],
    ]);
  });

  it("sends heartbeats each heartbeatMs while work() hangs before the run starts, and stops them when work() ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { fake, runner, linear, runUpdates } = setup({ heartbeatMs: 1_000 });
      const slow = deferred();
      linear.getIssue.mockImplementationOnce(async () => {
        await slow.promise;
        throw new Error("Linear could not get WT-12: timeout");
      });
      await runner.claim();
      await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalled());
      expect(fake.runs.heartbeat).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.runs.heartbeat.mock.calls).toEqual([["run1"], ["run1"], ["run1"]]);
      slow.resolve();
      await runner.idle();
      expect(runUpdates()).toEqual([["run1", { status: "failed", error: "Linear could not get WT-12: timeout", runner: RUNNER_ID }]]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.runs.heartbeat).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the beats of the claim to the turn: one timer beats while the turn runs, and none after it ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const gate = deferred();
      const started = deferred();
      const { fake, runner } = setup({
        heartbeatMs: 1_000,
        script: async function* ({ tools, call }) {
          yield init("sdk-1");
          started.resolve();
          await gate.promise;
          if (tools.tools.some((t) => t.name === "open_pr")) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
          yield result();
        },
      });
      await runner.claim();
      await started.promise;
      // The direct beat of startRun only.
      expect(fake.runs.heartbeat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      // One timer: three beats in 3 heartbeatMs, not six.
      expect(fake.runs.heartbeat).toHaveBeenCalledTimes(4);
      gate.resolve();
      await runner.idle();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.runs.heartbeat).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not interrupt a run whose work() hangs in this process, though its heartbeat and claim are old", async () => {
    const at = new Date(0).toISOString();
    const { fake, runner, linear } = setup({ queue: [run({ claimedAt: at })], heartbeatMs: 1_000, now: () => 60_000 });
    const slow = deferred();
    linear.getIssue.mockImplementationOnce(async () => {
      await slow.promise;
      throw new Error("Linear could not get WT-12: timeout");
    });
    await runner.claim();
    await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalled());
    fake.runs.list.mockResolvedValue([run({ lastHeartbeatAt: at, claimedAt: at })]);
    await runner.poll();
    expect(fake.runs.interrupt).not.toHaveBeenCalled();
    slow.resolve();
    await runner.idle();
  });

  it("fails a review run: the runner does not start one", async () => {
    const { runner, calls, linear, runUpdates } = setup({ queue: [run({ kind: "review" })] });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "The runner does not start a review run.", runner: RUNNER_ID }]]);
  });

  it("fails the run with the error of a failed agent", async () => {
    const { runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_max_turns" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "error_max_turns", runner: RUNNER_ID, commits: null }]);
  });

  it("leaves the run waiting after a question, and resumes the same run after a restart", async () => {
    const asks: Script = async function* ({ call }) {
      yield init("sdk-1");
      await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
      yield result();
    };
    const first = setup({ script: asks, queue: [run()] });
    await first.runner.claim();
    await first.runner.idle();
    // The runner sets the run waiting after the turn of the question.
    expect(first.fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1" }));
    expect(first.runUpdates().map(([, update]) => update)).toEqual([
      { branch: "greg/wt-12-store-the-runs", base: null },
      { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" },
      { sdkSessionId: "sdk-1" },
      { status: "waiting", runner: RUNNER_ID, commits: null },
    ]);

    const second = setup({ queue: [], script: async function* () { yield result(); } });
    second.fake.runs.get.mockResolvedValue(second.stored({ kind: "scoping" }));
    second.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await second.runner.poll();
    await second.runner.idle();
    expect(second.calls[0]!.options.resume).toBe("sdk-1");
    // The answer is in. The run then waits for the publish of its draft.
    expect(second.runUpdates()).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }],
      ["run1", { cwd: "/repo" }],
      ["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("works at most maxRuns runs at a time", async () => {
    const gate = deferred();
    const { fake, runner } = setup({
      maxRuns: 2,
      queue: [run({ id: "r1", issue: "WT-1" }), run({ id: "r2", issue: "WT-2" }), run({ id: "r3", issue: "WT-3" })],
      script: async function* () {
        yield init("sdk-1");
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(2);
    gate.resolve();
    await runner.idle();
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(4);
  });

  describe("slots of maxRuns", () => {
    // Interrupted runs run1, run2 and run3, each with a runner-restarted wakeup, and an agent turn that holds
    // until the test ends it. Each session ID names its run.
    function interrupted(
      maxRuns: number,
      queue: Run[] = [],
      log?: (message: string) => void,
      serve: { pollMs?: number; changes?: ChangeStream; now?: () => number; settings?: RunnerDeps["settings"]; env?: NodeJS.ProcessEnv } = {},
    ) {
      const gates = new Map<string, () => void>();
      const s = setup({
        maxRuns,
        queue,
        log,
        ...serve,
        script: async function* ({ options }) {
          const id = options.resume ?? "claimed";
          yield init(id);
          await new Promise<void>((resolve) => gates.set(id, resolve));
          yield result();
        },
      });
      const ids = ["run1", "run2", "run3"];
      s.fake.runs.get.mockImplementation(async (id) =>
        s.stored({ id, kind: "scoping", status: "interrupted", sdkSessionId: `sdk-${id}`, chatBefore: { status: "waiting", error: null } }),
      );
      const pending = ids.map((id, i) => wakeup({ id: `w${i + 1}`, runId: id, reason: "runner-restarted", refId: id }));
      s.fake.wakeups.pending.mockResolvedValue(pending);
      const end = async (id: string) => {
        await vi.waitFor(() => expect(gates.has(id)).toBe(true));
        gates.get(id)!();
      };
      return { ...s, gates, pending, end };
    }

    it("resumes 2 of 3 interrupted runs with maxRuns 2, claims none, and resumes the third when a turn ends", async () => {
      const s = interrupted(2, [run({ id: "r9", issue: "WT-9" })]);
      const { fake, runner, calls, gates, pending, end } = s;
      await runner.poll();
      await runner.claim();
      await vi.waitFor(() => expect(gates.size).toBe(2));
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]);
      expect(fake.runs.claim).not.toHaveBeenCalled();
      // A poll with no free slot resumes nothing: the wakeup of run3 stays pending.
      await runner.poll();
      await settled();
      expect(calls).toHaveLength(2);
      expect(fake.wakeups.ack.mock.calls.map(([id]) => id)).not.toContain("w3");
      await end("sdk-run1");
      fake.wakeups.pending.mockResolvedValue(pending.slice(1));
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
      await vi.waitFor(async () => {
        await runner.poll();
        await runner.claim();
        expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2", "sdk-run3"]);
      });
      // The queued run waits: run2 and run3 take the 2 slots.
      expect(fake.runs.claim).not.toHaveBeenCalled();
      await end("sdk-run2");
      await end("sdk-run3");
      await runner.idle();
    });

    // A chat run takes no slot of max_runs: a person waits for its reply (WT-929).
    it("with max_runs turns of watch runs, claims a queued chat run in the same tick and resumes a chat-reply wakeup of a chat run at once", async () => {
      const s = interrupted(2);
      const { fake, runner, calls, gates, pending, end } = s;
      const readRun = fake.runs.get.getMockImplementation()!;
      fake.runs.get.mockImplementation(async (id) =>
        id === "chat-run-2" ? s.stored({ id, kind: "chat", issue: null, watchId: null, chatId: "c2", status: "done", sdkSessionId: "sdk-chat-run-2" }) : readRun(id),
      );
      await runner.poll();
      await vi.waitFor(() => expect(gates.size).toBe(2));
      // run1 and run2 take each slot of max_runs: run3 waits.
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]);
      fake.runs.chatClaim.mockResolvedValueOnce(run({ id: "chat-run-1", kind: "chat", chatId: "c1", prompt: "Look" }));
      await runner.claim();
      await vi.waitFor(() => expect(gates.has("claimed")).toBe(true));
      expect(fake.runs.chatClaim).toHaveBeenCalledTimes(2);
      // No slot of max_runs is free: no claim of a slot. The forced slot is free, so the claim asks for a forced run.
      expect(fake.runs.claim).not.toHaveBeenCalled();
      // A chat-reply wakeup of a chat run resumes at once, after the wakeup of run3 that waits for a slot.
      fake.chats.messages.mockResolvedValue([message({ id: "m1", watchId: null, chatId: "c2", text: "Go on." })]);
      const reply = wakeup({ id: "wc", runId: "chat-run-2", reason: "chat-reply", refId: "m1" });
      fake.wakeups.pending.mockResolvedValue([pending[2]!, reply]);
      await runner.poll();
      await vi.waitFor(() => expect(gates.has("sdk-chat-run-2")).toBe(true));
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2", undefined, "sdk-chat-run-2"]);
      fake.wakeups.pending.mockResolvedValue([]);
      for (const id of ["sdk-run1", "sdk-run2", "claimed", "sdk-chat-run-2"]) await end(id);
      await runner.idle();
    });

    // ADR 0036: max_runs of the store applies to the next claim and resume, with no restart.
    it("with a higher max_runs of the store, claims up to the new count at once", async () => {
      const store = await storeSettings({ maxRuns: 1 });
      let send: (event: StreamEvent) => void = () => {};
      const changes: ChangeStream = (onEvent, signal) => {
        send = onEvent;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      };
      const gate = deferred();
      const { fake, runner, calls } = setup({
        queue: [run({ id: "r1", issue: "WT-1" }), run({ id: "r2", issue: "WT-2" }), run({ id: "r3", issue: "WT-3" })],
        pollMs: 60 * 60_000,
        changes,
        settings: store.settings,
        script: async function* () {
          yield init("sdk-1");
          await gate.promise;
          yield result();
        },
      });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // One slot: the runner does not read the queue again.
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
      store.put({ maxRuns: 3 });
      send({ kind: "change", topic: "team_settings_versions" });
      // The wait of the tick is an hour: only the new count claims the two queued runs at once.
      await vi.waitFor(() => expect(calls).toHaveLength(3), { timeout: 1_000 });
      expect(store.lines).toEqual(["settings: store v2, 1 value changed", "settings: max_runs: 3 (store v2)"]);
      gate.resolve();
      stop.abort();
      await serving;
      await runner.idle();
    });

    it("with a higher max_runs of the store, resumes up to the new count at once", async () => {
      const store = await storeSettings({ maxRuns: 1 });
      let send: (event: StreamEvent) => void = () => {};
      const changes: ChangeStream = (onEvent, signal) => {
        send = onEvent;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      };
      const s = interrupted(1, [], undefined, { pollMs: 60 * 60_000, changes, settings: store.settings });
      const { runner, calls, gates, end } = s;
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(gates.size).toBe(1));
      store.put({ maxRuns: 3 });
      send({ kind: "change", topic: "team_settings_versions" });
      // The wait of the tick is an hour: only the new count starts the other two at once.
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2", "sdk-run3"]), { timeout: 1_000 });
      expect(store.lines).toEqual(["settings: store v2, 1 value changed", "settings: max_runs: 3 (store v2)"]);
      for (const id of ["sdk-run1", "sdk-run2", "sdk-run3"]) await end(id);
      stop.abort();
      await serving;
      await runner.idle();
    });

    it("with a lower max_runs of the store, stops no turn, and starts no turn until the turns are under it", async () => {
      const store = await storeSettings({ maxRuns: 2 });
      const s = interrupted(2, [run({ id: "r9", issue: "WT-9" })], undefined, { settings: store.settings });
      const { fake, runner, calls, gates, pending, end } = s;
      await runner.poll();
      await vi.waitFor(() => expect(gates.size).toBe(2));
      await store.write({ maxRuns: 1 });
      // No turn stops.
      const ends = ["failed", "interrupted", "waiting", "done"];
      expect(fake.runs.update.mock.calls.filter(([, body]) => ends.includes((body as { status?: string }).status ?? ""))).toEqual([]);
      await end("sdk-run1");
      fake.wakeups.pending.mockResolvedValue(pending.slice(2));
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
      // One turn is active, and max_runs is 1: no resume and no claim.
      await runner.poll();
      await runner.claim();
      await settled();
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]);
      expect(fake.runs.claim).not.toHaveBeenCalled();
      await end("sdk-run2");
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run2", expect.objectContaining({ status: "waiting" })));
      await vi.waitFor(async () => {
        await runner.poll();
        expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2", "sdk-run3"]);
      });
      await end("sdk-run3");
      await runner.idle();
    });

    it("logs once for each wakeup that waits for a slot", async () => {
      const logs: string[] = [];
      const { runner, gates, end } = interrupted(1, [], (m) => logs.push(m));
      await runner.poll();
      await vi.waitFor(() => expect(gates.size).toBe(1));
      await runner.poll();
      await runner.poll();
      expect(logs).toEqual([
        "runner-restarted run2: run run2 waits for a free slot: max_runs is 1.",
        "runner-restarted run3: run run3 waits for a free slot: max_runs is 1.",
      ]);
      await end("sdk-run1");
      await runner.idle();
    });

    it("serve resumes a waiting run at once when a turn frees its slot after the change of its end", async () => {
      let send: (event: StreamEvent) => void = () => {};
      const changes: ChangeStream = (onEvent, signal) => {
        send = onEvent;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      };
      const s = interrupted(1, [], undefined, { pollMs: 30_000, changes });
      const { fake, runner, calls, gates, pending, end } = s;
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 2));
      // The end update of run1 sends a change of the runs, and the tick of that change reads the slot of run1 in
      // use. The slot frees 50 ms later.
      const update = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementation(async (id, body) => {
        if (id === "run1" && (body as { status?: string }).status === "waiting") {
          fake.wakeups.pending.mockResolvedValue(pending.slice(1, 2));
          send({ kind: "change", topic: "runs" });
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return update(id, body);
      });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(gates.size).toBe(1));
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]);
      await end("sdk-run1");
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]), { timeout: 1_000 });
      await end("sdk-run2");
      stop.abort();
      await serving;
      await runner.idle();
    });

    it("serve starts no tick when a turn frees its slot and no wakeup waits for a slot", async () => {
      const { fake, runner, gates, pending, end } = interrupted(2, [], undefined, { pollMs: 30_000 });
      // Another run holds the draft, so the end of the turn reads no wakeups for the publish of the draft.
      fake.drafts.get.mockResolvedValue(draft({ runId: "another-run" }));
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(gates.has("sdk-run1")).toBe(true));
      fake.wakeups.pending.mockResolvedValue([]);
      const reads = fake.wakeups.pending.mock.calls.length;
      await end("sdk-run1");
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.wakeups.pending.mock.calls.length).toBe(reads);
      stop.abort();
      await serving;
      await runner.idle();
    });

    it("resumes no later wakeup of a run in the poll that left its restart wakeup for lack of a slot", async () => {
      const { fake, runner, calls, pending, end } = interrupted(1);
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      await runner.poll();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const endRun1 = async () => {
        await end("sdk-run1");
        await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
        await settled();
      };
      // The restart wakeup of run2 waits for a slot. When the poll reads the open questions of run2 for its
      // question-answered wakeup, the turn of run1 ends and frees the slot.
      const answered = wakeup({ id: "w4", runId: "run2", reason: "question-answered", refId: "q1" });
      fake.wakeups.pending.mockResolvedValue([pending[1]!, answered]);
      let read = false;
      fake.questions.list.mockImplementation(async () => {
        if (!read) {
          read = true;
          await endRun1();
        }
        return [];
      });
      await runner.poll();
      await settled();
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]);
      expect(fake.wakeups.ack.mock.calls.map(([id]) => id)).not.toContain("w4");
      // Without a read of the questions in the poll, the turn of run1 ends here. The next poll resumes run2 with
      // its restart wakeup.
      read = true;
      await endRun1();
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]));
      fake.wakeups.pending.mockResolvedValue([answered]);
      await end("sdk-run2");
      await vi.waitFor(() => expect(fake.wakeups.ack).toHaveBeenCalledWith("w2"));
      expect(fake.wakeups.ack.mock.calls.map(([id]) => id)).not.toContain("w4");
      await runner.idle();
    });

    it("resumes no wakeup of another run in the poll that left a restart wakeup for lack of a slot", async () => {
      const { fake, runner, calls, pending, end } = interrupted(1);
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      await runner.poll();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // The restart wakeup of run2 waits for a slot. When the poll reads the open questions of run3 for its
      // question-answered wakeup, the turn of run1 ends and frees the slot.
      const answered = wakeup({ id: "w4", runId: "run3", reason: "question-answered", refId: "q1" });
      fake.wakeups.pending.mockResolvedValue([pending[1]!, answered]);
      let read = false;
      fake.questions.list.mockImplementation(async () => {
        if (!read) {
          read = true;
          await end("sdk-run1");
          await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
          await settled();
        }
        return [];
      });
      await runner.poll();
      await settled();
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]);
      // The next poll gives the slot to the restart wakeup of run2, not to the wakeup of run3.
      await runner.poll();
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      await settled();
      expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]);
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await runner.idle();
    });

    it("claims no run while a wakeup waits for a slot, also when the slot frees during the claim", async () => {
      const { fake, runner, calls, pending, end } = interrupted(1, [run({ id: "r9", issue: "WT-9" })]);
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 2));
      await runner.poll();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // The restart wakeup of run2 waits for a slot.
      await runner.poll();
      // The turn of run1 ends while the claim reads the queued runs, before the claim loop.
      const list = fake.runs.listReadable.getMockImplementation()!;
      let read = false;
      fake.runs.listReadable.mockImplementation(async (params) => {
        if (params?.status === "queued" && !read) {
          read = true;
          await end("sdk-run1");
          await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
          await settled();
        }
        return list(params);
      });
      await runner.claim();
      expect(read).toBe(true);
      expect(fake.runs.claim).not.toHaveBeenCalled();
      // The next poll gives the slot to the restart wakeup of run2.
      fake.wakeups.pending.mockResolvedValue(pending.slice(1, 2));
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]));
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await runner.idle();
    });

    it("claims again after a poll whose wakeup waited for a slot and a later poll that resumed it", async () => {
      const { fake, runner, calls, pending, end } = interrupted(1, [run({ id: "r9", issue: "WT-9" })]);
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 2));
      await runner.poll();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // The restart wakeup of run2 waits for a slot.
      await runner.poll();
      await end("sdk-run1");
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "waiting" })));
      // The next poll resumes run2, and no wakeup waits.
      fake.wakeups.pending.mockResolvedValue(pending.slice(1, 2));
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1", "sdk-run2"]));
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run2", expect.objectContaining({ status: "waiting" })));
      await settled();
      await runner.poll();
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalled();
      await end("claimed");
      await runner.idle();
    });

    it("serve does not poll again at once when a resume throws", async () => {
      const { fake, runner } = interrupted(1, [], undefined, { pollMs: 30_000 });
      // The message of the chat reply does not exist, so the resume throws. Each read of the wakeups waits for a
      // timer, so that a loop of ticks does not stop the timers of the test.
      const reply = wakeup({ id: "w1", runId: "run1", reason: "chat-reply", refId: "m404" });
      fake.wakeups.pending.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return [reply];
      });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(fake.wakeups.pending).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fake.wakeups.pending.mock.calls.length).toBeLessThanOrEqual(2);
      stop.abort();
      await serving;
      await runner.idle();
    });

    it("serve gives the slot to the next wakeup and to the claim when the resume of the first wakeup starts no turn", async () => {
      const s = interrupted(1, [run({ id: "r9", issue: "WT-9" })], undefined, { pollMs: 100 });
      const { fake, runner, calls, pending, end } = s;
      // The runner cannot read run1, so each resume of its restart wakeup ends with no turn.
      const get = fake.runs.get.getMockImplementation()!;
      fake.runs.get.mockImplementation(async (id) => {
        if (id !== "run1") return get(id);
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        throw new UnreadableRunError("run1", raw, Run.safeParse(raw).error!);
      });
      // Each read of the wakeups waits for a timer, so that a loop of ticks does not stop the timers of the test.
      let listed = pending.slice(0, 2);
      fake.wakeups.pending.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return listed;
      });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run2"]), { timeout: 2_000 });
      listed = pending.slice(0, 1);
      await end("sdk-run2");
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume ?? "claimed")).toEqual(["sdk-run2", "claimed"]), { timeout: 2_000 });
      await end("claimed");
      stop.abort();
      await serving;
      await runner.idle();
    });

    // The next poll of serve comes pollMs after the end of the work of a tick. The resume can end before that end,
    // so the next poll can come pollMs or more after the end of the resume.
    it("skips a wakeup whose resume started no turn in the next poll, also when it comes pollMs later", async () => {
      let clock = 0;
      const { fake, runner, calls, pending, end } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
      const get = fake.runs.get.getMockImplementation()!;
      fake.runs.get.mockImplementation(async (id) => {
        if (id !== "run1") return get(id);
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        throw new UnreadableRunError("run1", raw, Run.safeParse(raw).error!);
      });
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 2));
      await runner.poll();
      await runner.idle();
      expect(calls).toHaveLength(0);
      clock += 1_000;
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run2"]));
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await runner.idle();
    });

    it("skips a wakeup whose resume started no turn in each poll less than pollMs after the end", async () => {
      let clock = 0;
      const { fake, runner, pending } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
      fake.runs.get.mockImplementation(async () => {
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        throw new UnreadableRunError("run1", raw, Run.safeParse(raw).error!);
      });
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      // Each try reads the run twice: the poll for its kind, and the resume. The kind of an unreadable run stays unknown.
      for (const at of [0, 0, 999]) {
        clock = at;
        await runner.poll();
        await runner.idle();
      }
      expect(fake.runs.get).toHaveBeenCalledTimes(2);
      clock = 1_000;
      await runner.poll();
      await runner.idle();
      expect(fake.runs.get).toHaveBeenCalledTimes(4);
    });

    it("skips a wakeup whose resume started no turn in each poll when the clock does not move", async () => {
      const { fake, runner, pending } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => 100_000 });
      fake.runs.get.mockImplementation(async () => {
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        throw new UnreadableRunError("run1", raw, Run.safeParse(raw).error!);
      });
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      for (let i = 0; i < 3; i++) {
        await runner.poll();
        await runner.idle();
      }
      // One try: the poll reads the run for its kind, and the resume reads it.
      expect(fake.runs.get).toHaveBeenCalledTimes(2);
    });

    it("tries a wakeup whose resume started no turn again after the clock steps back past the end", async () => {
      let clock = 100_000;
      const { fake, runner, pending } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
      fake.runs.get.mockImplementation(async () => {
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        throw new UnreadableRunError("run1", raw, Run.safeParse(raw).error!);
      });
      fake.wakeups.pending.mockResolvedValue(pending.slice(0, 1));
      for (let i = 0; i < 2; i++) {
        await runner.poll();
        await runner.idle();
      }
      // Each try reads the run twice: the poll for its kind, and the resume.
      expect(fake.runs.get).toHaveBeenCalledTimes(2);
      clock = 1_000;
      await runner.poll();
      await runner.idle();
      expect(fake.runs.get).toHaveBeenCalledTimes(4);
    });

    // The run of w1 is running after the change, and the worktree check throws before the turn. The wakeup stays
    // pending.
    function throwsAfterRunning() {
      const s = interrupted(1, [], undefined, { pollMs: 30_000 });
      const get = s.fake.runs.get.getMockImplementation()!;
      s.fake.runs.get.mockImplementation(async (id) =>
        id === "run1" ? { ...(await get(id)), worktree: "/repo/.worktrees/wt-1", issue: "WT-1", branch: "wt-1" } : get(id),
      );
      s.worktrees.present.mockRejectedValue(new Error("the worktree check failed"));
      s.fake.wakeups.pending.mockResolvedValue(s.pending.slice(0, 2));
      return s;
    }

    it("skips a wakeup whose resume threw after the change to running in the next poll", async () => {
      const { fake, runner, calls, end } = throwsAfterRunning();
      await runner.poll();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run2"]));
      // The read of the kind in the first poll, and the read of the resume. The poll keeps the kind.
      expect(fake.runs.get.mock.calls.filter(([id]) => id === "run1")).toHaveLength(2);
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await runner.idle();
    });

    it("serve does not poll again at once when a resume throws after the change to running and a wakeup waits", async () => {
      const { fake, runner, worktrees } = throwsAfterRunning();
      // Each read of the wakeups waits for a timer, so that a loop of ticks does not stop the timers of the test.
      const listed = fake.wakeups.pending.getMockImplementation()!;
      fake.wakeups.pending.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return listed();
      });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(worktrees.present).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fake.wakeups.pending.mock.calls.length).toBeLessThanOrEqual(2);
      stop.abort();
      await serving;
      await runner.idle();
    });

    // Else the chat turn ends the run, and the restart wakeup then finds no interrupted run: the cut turn does not
    // go on.
    it("resumes no later wakeup of a run in a poll that skips its restart wakeup", async () => {
      let clock = 0;
      const { fake, runner, calls, pending, end } = interrupted(2, [], undefined, { pollMs: 1_000, now: () => clock });
      const reply = wakeup({ id: "wc", runId: "run1", reason: "chat-reply", refId: "m1" });
      fake.watches.messages.mockResolvedValue([message({ id: "m1" })]);
      fake.wakeups.pending.mockResolvedValue([pending[0]!, reply]);
      // The read of the kind in the poll succeeds, and the read of the resume throws.
      fake.runs.get.mockImplementationOnce(fake.runs.get.getMockImplementation()!).mockRejectedValueOnce(new ApiRequestError(500, { error: "internal error" }));
      await runner.poll();
      await runner.idle();
      await runner.poll();
      // A turn of the chat reply would hold, so the test waits for a time and not for idle.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toHaveLength(0);
      clock = 1_000;
      await runner.poll();
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
      const toRunning = fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status === "running");
      expect(toRunning[0]![1]).toMatchObject({ wakeupId: "w1" });
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run1");
      await runner.idle();
    });

    describe("a wakeup whose resume always throws (WT-707)", () => {
      const MIN = 60_000;

      it("gives up at once a chat-reply wakeup whose message is not in the watch, and resumes the later wakeup of the run in the next poll", async () => {
        let clock = 0;
        const { fake, runner, calls, end } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
        const w1 = wakeup({ id: "wc1", runId: "run1", reason: "chat-reply", refId: "m1" });
        const w2 = wakeup({ id: "wc2", runId: "run1", reason: "chat-reply", refId: "m2" });
        fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        fake.wakeups.pending.mockResolvedValue([w1, w2]);
        await runner.poll();
        await runner.idle();
        expect(fake.wakeups.ack).toHaveBeenCalledWith("wc1", { delivered: false });
        expect(fake.runs.addMessage.mock.calls.map(([, input]) => input.text)).toEqual([
          "Your message did not reach the agent: No message m1 in watch w1.",
        ]);
        expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
        expect(calls).toHaveLength(0);
        // No skip: the next poll at the same time resumes the later wakeup of the run.
        fake.wakeups.pending.mockResolvedValue([w2]);
        await runner.poll();
        await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
        fake.wakeups.pending.mockResolvedValue([]);
        await end("sdk-run1");
        await runner.idle();
      });

      it("does not resume the given-up chat-reply wakeup again in a poll that still lists it", async () => {
        const clock = 0;
        const { fake, runner } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
        const w1 = wakeup({ id: "wc1", runId: "run1", reason: "chat-reply", refId: "m1" });
        fake.wakeups.pending.mockResolvedValue([w1]);
        await runner.poll();
        await runner.idle();
        await runner.poll();
        await runner.idle();
        expect(fake.wakeups.ack.mock.calls.filter(([id]) => id === "wc1")).toHaveLength(1);
        expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
      });

      it("skips the given-up chat-reply wakeup in a poll that read the pending list before the ack, and resumes the later wakeup of the run", async () => {
        const clock = 0;
        const { fake, runner, calls, end } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
        const w1 = wakeup({ id: "wc1", runId: "run1", reason: "chat-reply", refId: "m1" });
        const w2 = wakeup({ id: "wc2", runId: "run1", reason: "chat-reply", refId: "m2" });
        fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        fake.wakeups.pending.mockResolvedValue([w1, w2]);
        await runner.poll();
        await runner.idle();
        // The second poll still lists w1, as its read of the pending list came before the ack.
        await runner.poll();
        await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
        expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "wc2" }));
        expect(fake.wakeups.ack.mock.calls.filter(([id]) => id === "wc1")).toEqual([["wc1", { delivered: false }]]);
        expect(fake.runs.addMessage.mock.calls.map(([, input]) => input.text)).toEqual([
          "Your message did not reach the agent: No message m1 in watch w1.",
        ]);
        fake.wakeups.pending.mockResolvedValue([]);
        await end("sdk-run1");
        await runner.idle();
      });

      // w1: a runner-restarted wakeup of run1 (or the wakeup of first, with the ID w1) whose read of the run throws
      // state.error. w2: a later chat-reply wakeup of run1. throwNext gives w1 one more throw stepMs after the last: the
      // poll after a throw skips the wakeup, and the poll after that retries it.
      function throwing(
        stepMs: number,
        { first, env, log }: { first?: Partial<Wakeup>; env?: NodeJS.ProcessEnv; log?: (message: string) => void } = {},
      ) {
        let clock = 0;
        let started = false;
        const s = interrupted(1, [], log, { pollMs: 1_000, now: () => clock, env });
        const get = s.fake.runs.get.getMockImplementation()!;
        const state = { error: "boom" as string | null };
        // The first read of run1 is the read of its kind in the poll: it does not throw, and the poll keeps the kind
        // while a wakeup of run1 is pending. reads counts the reads after it. readKindAgain: the poll lost the kind, and
        // its next read of run1 is a read of the kind again.
        let kindRead = false;
        let again = false;
        let kindReads = 0;
        s.fake.runs.get.mockImplementation(async (id) => {
          if (id === "run1" && !kindRead) {
            kindRead = true;
            if (again) kindReads++;
            return get(id);
          }
          if (id === "run1" && state.error !== null) throw new Error(state.error);
          return get(id);
        });
        const readKindAgain = () => {
          kindRead = false;
          again = true;
        };
        const w1 = first ? wakeup({ id: "w1", runId: "run1", refId: "run1", ...first }) : s.pending[0]!;
        const w2 = wakeup({ id: "wc2", runId: "run1", reason: "chat-reply", refId: "m2" });
        s.fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        s.fake.wakeups.pending.mockResolvedValue([w1, w2]);
        const reads = () => Math.max(0, s.fake.runs.get.mock.calls.filter(([id]) => id === "run1").length - 1 - kindReads);
        const poll = async () => {
          await s.runner.poll();
          await s.runner.idle();
        };
        const throwNext = async () => {
          const before = reads();
          if (started) clock += stepMs;
          started = true;
          await poll();
          if (reads() === before) await poll();
          expect(reads()).toBe(before + 1);
        };
        const throws = async (n: number) => {
          for (let i = 0; i < n; i++) await throwNext();
        };
        const gaveUp = () => s.fake.wakeups.ack.mock.calls.some(([id, body]) => id === "w1" && body?.delivered === false);
        const notes = () => s.fake.runs.addMessage.mock.calls.map(([, input]) => input.text);
        return { ...s, w1, w2, state, reads, readKindAgain, poll, throwNext, throws, gaveUp, notes, at: () => clock, advance: (ms: number) => (clock += ms) };
      }

      it("skips and retries while the same error repeats, and gives up after 5 throws when the first is 10 minutes old", async () => {
        const s = throwing(2.5 * MIN);
        await s.throws(4);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        // Each skip holds the later wakeup of the run back.
        expect(s.calls).toHaveLength(0);
        await s.throwNext();
        expect(s.at()).toBe(10 * MIN);
        s.state.error = null;
        // After the failed update, the api gives the run back failed, with the error.
        const get = s.fake.runs.get.getMockImplementation()!;
        let failed: { status: "failed"; error: string } | undefined;
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: string; error?: string };
          if (id === "run1" && body.status === "failed") failed = { status: "failed", error: body.error! };
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) => ({ ...(await get(id)), ...(id === "run1" ? failed : undefined) }));
        // The turn of w2 holds, so the test waits for the give-up and not for idle.
        await s.runner.poll();
        await vi.waitFor(() => expect(s.notes()).toHaveLength(1));
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "boom" });
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        const order = (mock: { mock: { invocationCallOrder: number[] } }, i: number) => mock.mock.invocationCallOrder[i]!;
        const failedAt = s.fake.runs.update.mock.calls.findIndex(([, body]) => (body as { status?: string }).status === "failed");
        const ackedAt = s.fake.wakeups.ack.mock.calls.findIndex(([id]) => id === "w1");
        expect(order(s.fake.runs.update, failedAt)).toBeLessThan(order(s.fake.wakeups.ack, ackedAt));
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 5 tries over 10 min: boom."]);
        // No new resume of w1: the read of run1 after the give-up is the one of w2, which resumes in the same poll.
        expect(s.reads()).toBe(6);
        await vi.waitFor(() => expect(s.calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
        // The chat turn of w2 keeps the status and the error of the failed run.
        expect(s.fake.runs.update).toHaveBeenCalledWith(
          "run1",
          expect.objectContaining({ status: "running", wakeupId: "wc2", chatBefore: { status: "failed", error: "boom" } }),
        );
        s.fake.wakeups.pending.mockResolvedValue([]);
        await s.end("sdk-run1");
        await s.runner.idle();
      });

      it("does not give up after 5 throws in less than 10 minutes, and gives up at the throw after 10 minutes", async () => {
        const s = throwing(2 * MIN);
        await s.throws(5);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        await s.throwNext();
        expect(s.at()).toBe(10 * MIN);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 6 tries over 10 min: boom."]);
      });

      it("starts the series again at 1 when the resume throws a different error", async () => {
        const s = throwing(5 * MIN);
        await s.throws(4);
        s.state.error = "bang";
        await s.throws(4);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        // The fifth throw of bang, 20 minutes after its first.
        await s.throwNext();
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "bang" });
      });

      it("clears the series when a resume returns with no throw", async () => {
        const s = throwing(5 * MIN);
        await s.throws(4);
        // A resume that cannot read the run returns "waiting", with no throw.
        const raw = { ...run({ id: "run1" }), kind: "deploy" };
        s.fake.runs.get.mockRejectedValueOnce(new UnreadableRunError("run1", raw, Run.safeParse(raw).error!));
        await s.throwNext();
        await s.throws(4);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        await s.throwNext();
        await s.poll();
        expect(s.gaveUp()).toBe(true);
      });

      it("clears the series when the resume starts a turn", async () => {
        const s = throwing(5 * MIN);
        await s.throws(4);
        s.state.error = null;
        s.advance(5 * MIN);
        await s.runner.poll();
        await s.runner.poll();
        await vi.waitFor(() => expect(s.calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
        await s.end("sdk-run1");
        await s.runner.idle();
        // w1 is still pending, for example after an ack that failed: its throws start a new series.
        s.state.error = "boom";
        await s.throws(4);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        await s.throwNext();
        await s.poll();
        expect(s.gaveUp()).toBe(true);
      });

      it("gives up again with no new count when the ack of the give-up fails, and posts the note once", async () => {
        const s = throwing(2.5 * MIN);
        await s.throws(5);
        s.fake.wakeups.ack.mockRejectedValueOnce(new ApiRequestError(500, { error: "internal error" }));
        await s.poll();
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        expect(s.notes()).toEqual([]);
        // w1 stays pending with no new resume, and the later wakeup of the run stays back.
        expect(s.reads()).toBe(5);
        expect(s.calls).toHaveLength(0);
        s.state.error = null;
        await s.runner.poll();
        await vi.waitFor(() => expect(s.notes()).toHaveLength(1));
        expect(s.fake.wakeups.ack.mock.calls.filter(([id]) => id === "w1")).toHaveLength(2);
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 5 tries over 10 min: boom."]);
        await vi.waitFor(() => expect(s.calls.map((c) => c.options.resume)).toEqual(["sdk-run1"]));
        s.fake.wakeups.pending.mockResolvedValue([]);
        await s.end("sdk-run1");
        await s.runner.idle();
        expect(s.notes()).toHaveLength(1);
      });

      it("drops the series when the wakeup leaves the pending list", async () => {
        const s = throwing(5 * MIN);
        await s.throws(4);
        s.fake.wakeups.pending.mockResolvedValue([]);
        await s.poll();
        s.readKindAgain();
        s.fake.wakeups.pending.mockResolvedValue([s.w1, s.w2]);
        await s.throws(4);
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        await s.throwNext();
        await s.poll();
        expect(s.gaveUp()).toBe(true);
      });

      it("masks the secrets of the runner in the failed update, the note and the log of a give-up", async () => {
        const lines: string[] = [];
        const s = throwing(2.5 * MIN, { env: { GH_TOKEN: "gh-secret-123" }, log: (line) => lines.push(line) });
        s.state.error = "git fetch https://x-access-token:gh-secret-123@github.com/buzdyk/watchtower failed";
        await s.throws(5);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        const failed = s.fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status === "failed");
        expect(failed).toEqual([["run1", { status: "failed", error: "git fetch https://x-access-token:[redacted]@github.com/buzdyk/watchtower failed" }]]);
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 5 tries over 10 min: git fetch https://x-access-token:[redacted]@github.com/buzdyk/watchtower failed."]);
        expect(lines.some((line) => line.includes("The runner gives the wakeup up."))).toBe(true);
        expect(JSON.stringify([s.fake.runs.update.mock.calls, s.notes(), lines])).not.toContain("gh-secret-123");
      });

      it("sets a waiting run to failed before the ack when its question-answered wakeup gives up", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "question-answered", refId: "q1" } });
        await s.throws(5);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        const failedAt = s.fake.runs.update.mock.calls.findIndex(
          ([id, body]) => id === "run1" && JSON.stringify(body) === JSON.stringify({ status: "failed", error: "boom" }),
        );
        const ackedAt = s.fake.wakeups.ack.mock.calls.findIndex(([id, body]) => id === "w1" && body?.delivered === false);
        expect(failedAt).toBeGreaterThanOrEqual(0);
        expect(s.fake.runs.update.mock.invocationCallOrder[failedAt]!).toBeLessThan(s.fake.wakeups.ack.mock.invocationCallOrder[ackedAt]!);
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 5 tries over 10 min: boom."]);
      });

      it("puts the run back to its status and error from before the turn when a chat-reply wakeup that throws after its change to running gives up", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." }), message({ id: "m2", text: "Go on." })]);
        // The api: the change to running leaves the run running, and the put-back gives it its status and error again.
        let state: { status: Run["status"]; error: string | null } = { status: "failed", error: "The agent ended without a PR." };
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: Run["status"]; error?: string | null };
          if (id === "run1" && body.status) state = { status: body.status, error: body.error ?? null };
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) =>
          s.stored({ id, kind: "dev", sdkSessionId: `sdk-${id}`, branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12", ...state }),
        );
        // The worktree is gone, and make worktree fails: the resume throws after the change to running.
        s.worktrees.present.mockResolvedValue(false);
        s.worktrees.ensureWorktree.mockRejectedValue(new Error("make worktree failed"));
        await s.throws(5);
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w1" }));
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        const back = { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, putBack: true };
        const backAt = s.fake.runs.update.mock.calls.findIndex(([id, body]) => id === "run1" && JSON.stringify(body) === JSON.stringify(back));
        const ackedAt = s.fake.wakeups.ack.mock.calls.findIndex(([id, body]) => id === "w1" && body?.delivered === false);
        expect(backAt).toBeGreaterThanOrEqual(0);
        expect(s.fake.runs.update.mock.invocationCallOrder[backAt]!).toBeLessThan(s.fake.wakeups.ack.mock.invocationCallOrder[ackedAt]!);
        expect(s.notes()).toEqual([
          "The runner gave up on this wakeup after 5 tries over 10 min: make worktree failed. Your message waits, and goes to the agent with your next message.",
        ]);
      });

      it("leaves the run as it is when a chat-reply wakeup that throws before its change to running gives up", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.watches.messages.mockRejectedValue(new Error("down"));
        await s.throws(5);
        await s.poll();
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        expect(s.notes()).toEqual([
          "The runner gave up on this wakeup after 5 tries over 10 min: down. Your message waits, and goes to the agent with your next message.",
        ]);
        expect(s.fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "failed" }));
        expect(s.fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
      });

      it("sends no ack when the poll stops during the update of the give-up, and gives up in the next poll", async () => {
        const s = throwing(2.5 * MIN);
        await s.throws(5);
        const stop = new AbortController();
        s.fake.runs.update.mockImplementation(async (id, input) => {
          if ((input as { status?: string }).status === "failed") stop.abort();
          return run({ id });
        });
        await s.runner.poll(stop.signal);
        await s.runner.idle();
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", { status: "failed", error: "boom" });
        expect(s.fake.wakeups.ack.mock.calls.filter(([id]) => id === "w1")).toEqual([]);
        expect(s.notes()).toEqual([]);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.notes()).toEqual(["The runner gave up on this wakeup after 5 tries over 10 min: boom."]);
      });

      it("skips a chat-reply wakeup whose message is gone when the ack of its give-up fails, and reads the messages again after pollMs", async () => {
        let clock = 0;
        const { fake, runner } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
        const w1 = wakeup({ id: "wc1", runId: "run1", reason: "chat-reply", refId: "m1" });
        fake.wakeups.pending.mockResolvedValue([w1]);
        fake.wakeups.ack.mockRejectedValueOnce(new ApiRequestError(500, { error: "internal error" }));
        const acks = () => fake.wakeups.ack.mock.calls.filter(([id]) => id === "wc1").length;
        const poll = async () => {
          await runner.poll();
          await runner.idle();
        };
        await poll();
        expect(acks()).toBe(1);
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        await poll();
        expect(acks()).toBe(1);
        clock += 1_000;
        await poll();
        expect(acks()).toBe(2);
        expect(fake.runs.addMessage.mock.calls.map(([, input]) => input.text)).toEqual([
          "Your message did not reach the agent: No message m1 in watch w1.",
        ]);
      });

      it("puts the run back when a retried chat-reply resume, whose first change to running lost its response, finds its message gone", async () => {
        let clock = 0;
        const { fake, runner, stored } = interrupted(1, [], undefined, { pollMs: 1_000, now: () => clock });
        const w1 = wakeup({ id: "wc1", runId: "run1", reason: "chat-reply", refId: "m1" });
        fake.wakeups.pending.mockResolvedValue([w1]);
        fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." })]);
        // The api applies the change to running, and its response is lost: the run reads running after it.
        let status: Run["status"] = "waiting";
        fake.runs.get.mockImplementation(async (id) => stored({ id, kind: "scoping", status, error: null, sdkSessionId: `sdk-${id}` }));
        fake.runs.update.mockImplementationOnce(async () => {
          status = "running";
          throw new Error("socket hang up");
        });
        const poll = async () => {
          await runner.poll();
          await runner.idle();
        };
        await poll();
        expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "wc1" }));
        // The message is gone before the retry. The poll after the throw skips the wakeup, and the poll after that retries it.
        fake.watches.messages.mockResolvedValue([]);
        clock += 1_000;
        await poll();
        await poll();
        expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
        // A poll that still lists the acked wakeup skips it.
        await poll();
        const back = () => fake.runs.update.mock.calls.filter(([, body]) => JSON.stringify(body) === JSON.stringify({ status: "waiting", error: null, runner: RUNNER_ID, putBack: true }));
        expect(back()).toHaveLength(1);
        const backAt = fake.runs.update.mock.calls.findIndex(([, body]) => (body as { status?: string }).status === "waiting");
        expect(fake.runs.update.mock.invocationCallOrder[backAt]!).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
        expect(fake.wakeups.ack.mock.calls.filter(([id]) => id === "wc1")).toEqual([["wc1", { delivered: false }]]);
        expect(fake.runs.addMessage.mock.calls.map(([, input]) => input.text)).toEqual([
          "Your message did not reach the agent: No message m1 in watch w1.",
        ]);
      });

      it("puts the run back before the ack when each change to running of a chat-reply wakeup that gives up lost its response", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." }), message({ id: "m2", text: "Go on." })]);
        // The api applies each change to running, and its response is lost.
        let status: Run["status"] = "waiting";
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: Run["status"] };
          if (id === "run1" && body.status) status = body.status;
          if (body.status === "running") throw new Error("socket hang up");
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) => s.stored({ id, kind: "scoping", status, error: null, sdkSessionId: `sdk-${id}` }));
        await s.throws(5);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        const back = { status: "waiting", error: null, runner: RUNNER_ID, putBack: true };
        const backAt = s.fake.runs.update.mock.calls.findIndex(([id, body]) => id === "run1" && JSON.stringify(body) === JSON.stringify(back));
        const ackedAt = s.fake.wakeups.ack.mock.calls.findIndex(([id, body]) => id === "w1" && body?.delivered === false);
        expect(backAt).toBeGreaterThanOrEqual(0);
        expect(s.fake.runs.update.mock.invocationCallOrder[backAt]!).toBeLessThan(s.fake.wakeups.ack.mock.invocationCallOrder[ackedAt]!);
        expect(s.notes()).toEqual([
          "The runner gave up on this wakeup after 5 tries over 10 min: socket hang up. Your message waits, and goes to the agent with your next message.",
        ]);
      });

      it("sends no ack when the read of the run fails in the give-up of a chat-reply wakeup whose change to running lost its response, and tries again", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." }), message({ id: "m2", text: "Go on." })]);
        let status: Run["status"] = "waiting";
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: Run["status"] };
          if (id === "run1" && body.status) status = body.status;
          if (body.status === "running") throw new Error("socket hang up");
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) => s.stored({ id, kind: "scoping", status, error: null, sdkSessionId: `sdk-${id}` }));
        await s.throws(5);
        s.fake.runs.get.mockRejectedValueOnce(new Error("down"));
        await s.poll();
        expect(s.gaveUp()).toBe(false);
        expect(s.notes()).toEqual([]);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", { status: "waiting", error: null, runner: RUNNER_ID, putBack: true });
      });

      // A chat-reply w1 on a waiting run whose change to running succeeds, and whose resume then throws: make worktree
      // fails. The api: a change of status writes the run, and a change to waiting of a run that is not running gets 409.
      function chatRunningThrows(options: { env?: NodeJS.ProcessEnv; log?: (message: string) => void } = {}) {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" }, ...options });
        s.state.error = null;
        s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." }), message({ id: "m2", text: "Go on." })]);
        const api = { status: "waiting" as Run["status"], error: null as string | null };
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: Run["status"]; error?: string | null };
          if (id === "run1" && body.status === "waiting" && api.status !== "running" && api.status !== "waiting") {
            throw new ApiRequestError(409, { error: RUN_IS_NOT_RUNNING });
          }
          if (id === "run1" && body.status) Object.assign(api, { status: body.status, error: body.error ?? null });
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) =>
          s.stored({ id, kind: "dev", sdkSessionId: `sdk-${id}`, branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12", ...api }),
        );
        s.worktrees.present.mockResolvedValue(false);
        s.worktrees.ensureWorktree.mockRejectedValue(new Error("make worktree failed"));
        const waits = () => s.fake.runs.update.mock.calls.filter(([id, body]) => id === "run1" && (body as { status?: string }).status === "waiting");
        return { ...s, api, waits };
      }

      it("acks with no put-back a chat-reply wakeup whose run another write set failed after its change to running", async () => {
        const s = chatRunningThrows();
        await s.throws(5);
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w1" }));
        // The heartbeat check interrupts the run with no turn, and the give-up of its restart wakeup sets it failed.
        Object.assign(s.api, { status: "failed", error: "boom" });
        await expect(s.fake.runs.update("run1", { status: "waiting", error: null, runner: RUNNER_ID, putBack: true })).rejects.toThrow(RUN_IS_NOT_RUNNING);
        s.fake.runs.update.mockClear();
        await s.poll();
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        expect(s.waits()).toEqual([]);
      });

      it("sends no put-back and no ack when the poll stops during the read of the run in the give-up of a chat-reply wakeup", async () => {
        const s = chatRunningThrows();
        await s.throws(5);
        const stop = new AbortController();
        const get = s.fake.runs.get.getMockImplementation()!;
        s.fake.runs.get.mockImplementationOnce(async (id) => {
          stop.abort();
          return get(id);
        });
        await s.runner.poll(stop.signal);
        await s.runner.idle();
        expect(s.waits()).toEqual([]);
        expect(s.fake.wakeups.ack.mock.calls.filter(([id]) => id === "w1")).toEqual([]);
        expect(s.notes()).toEqual([]);
      });

      it("puts the run back before the ack when the message of a chat-reply wakeup whose change to running succeeded is gone at the retry", async () => {
        const s = chatRunningThrows();
        await s.throwNext();
        expect(s.api.status).toBe("running");
        s.fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        s.advance(1_000);
        await s.poll();
        await s.poll();
        expect(s.notes()).toEqual(["Your message did not reach the agent: No message m1 in watch w1."]);
        const backAt = s.fake.runs.update.mock.calls.findIndex(
          ([id, body]) => id === "run1" && JSON.stringify(body) === JSON.stringify({ status: "waiting", error: null, runner: RUNNER_ID, putBack: true }),
        );
        const ackedAt = s.fake.wakeups.ack.mock.calls.findIndex(([id, body]) => id === "w1" && body?.delivered === false);
        expect(backAt).toBeGreaterThanOrEqual(0);
        expect(s.fake.runs.update.mock.invocationCallOrder[backAt]!).toBeLessThan(s.fake.wakeups.ack.mock.invocationCallOrder[ackedAt]!);
        expect(s.api.status).toBe("waiting");
      });

      it("masks the secrets of the runner in the log of a give-up whose ack fails", async () => {
        const lines: string[] = [];
        const s = throwing(2.5 * MIN, { env: { GH_TOKEN: "gh-secret-123" }, log: (line) => lines.push(line) });
        await s.throws(5);
        s.fake.wakeups.ack.mockRejectedValueOnce(new Error("POST https://x-access-token:gh-secret-123@api.example/ack failed"));
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(lines.some((line) => line.startsWith("give up ") && line.includes("[redacted]"))).toBe(true);
        expect(lines.join("\n")).not.toContain("gh-secret-123");
      });

      it("acks with no put-back a chat-reply wakeup whose message is gone at the retry when another write set its run failed", async () => {
        const s = chatRunningThrows();
        await s.throwNext();
        expect(s.api.status).toBe("running");
        Object.assign(s.api, { status: "failed", error: "boom" });
        s.fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        s.advance(1_000);
        await s.poll();
        await s.poll();
        expect(s.waits()).toEqual([]);
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        expect(s.notes()).toEqual(["Your message did not reach the agent: No message m1 in watch w1."]);
      });

      it("acks with no put-back a chat-reply wakeup that gives up when the api did not apply its change to running, whose response was lost", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix it." }), message({ id: "m2", text: "Go on." })]);
        // The change to running throws and the api does not apply it: the run always reads waiting, so a change to
        // waiting gets 409.
        s.fake.runs.update.mockImplementation(async (id, input) => {
          const body = input as { status?: Run["status"] };
          if (body.status === "running") throw new Error("socket hang up");
          if (id === "run1" && body.status === "waiting") throw new ApiRequestError(409, { error: RUN_IS_NOT_RUNNING });
          return run({ id });
        });
        s.fake.runs.get.mockImplementation(async (id) => s.stored({ id, kind: "scoping", status: "waiting", error: null, sdkSessionId: `sdk-${id}` }));
        await s.throws(5);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.notes()).toEqual([
          "The runner gave up on this wakeup after 5 tries over 10 min: socket hang up. Your message waits, and goes to the agent with your next message.",
        ]);
      });

      it("sends no interrupt and acks a chat-reply wakeup that gives up when its resume read the run as running before the change to running", async () => {
        const s = chatRunningThrows();
        s.api.status = "running";
        await s.throws(5);
        expect(s.fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running", wakeupId: "w1" }));
        await s.poll();
        expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
        expect(s.waits()).toEqual([]);
        expect(s.gaveUp()).toBe(true);
      });

      it("sends no interrupt and acks a chat-reply wakeup whose message is gone at the retry when its resume read the run as running before the change to running", async () => {
        const s = chatRunningThrows();
        s.api.status = "running";
        await s.throwNext();
        s.fake.watches.messages.mockResolvedValue([message({ id: "m2", text: "Go on." })]);
        s.advance(1_000);
        await s.poll();
        await s.poll();
        expect(s.fake.runs.interrupt).not.toHaveBeenCalled();
        expect(s.fake.wakeups.ack).toHaveBeenCalledWith("w1", { delivered: false });
        expect(s.notes()).toEqual(["Your message did not reach the agent: No message m1 in watch w1."]);
      });

      it("posts the note of a gone message, not of a message that waits, when the ack of an at-once give-up fails long enough", async () => {
        const s = throwing(2.5 * MIN, { first: { reason: "chat-reply", refId: "m1" } });
        s.state.error = null;
        s.fake.wakeups.pending.mockResolvedValue([s.w1]);
        let fails = 5;
        const ack = s.fake.wakeups.ack.getMockImplementation()!;
        s.fake.wakeups.ack.mockImplementation(async (id, input) => {
          if (id === "w1" && fails-- > 0) throw new ApiRequestError(500, { error: "internal error" });
          return ack(id, input);
        });
        await s.throws(5);
        expect(s.notes()).toEqual([]);
        await s.poll();
        expect(s.gaveUp()).toBe(true);
        expect(s.fake.wakeups.ack.mock.calls.filter(([id]) => id === "w1")).toHaveLength(6);
        expect(s.notes()).toEqual(["Your message did not reach the agent: No message m1 in watch w1."]);
      });
    });

    // The change to running of run1 gets a 409: another run of its watch is active. The stream sends a change of the
    // runs faster than pollMs, as the heartbeats of running runs do. Each change ends the skip of the blocked wakeup,
    // so the tick of each change tries it again while the claim of that tick finds its slot in use.
    function blockedSlot(pending: (all: Wakeup[]) => Wakeup[]) {
      let send: (event: StreamEvent) => void = () => {};
      let opened!: () => void;
      const open = new Promise<void>((resolve) => (opened = resolve));
      const changes: ChangeStream = (onEvent, signal) => {
        send = onEvent;
        opened();
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      };
      const s = interrupted(1, [run({ id: "r9", issue: "WT-9" })], undefined, { pollMs: 1_000, changes });
      const { fake, runner } = s;
      fake.runs.get.mockImplementation(async (id) =>
        s.stored({ id, watchId: `w-${id}`, kind: "scoping", status: "interrupted", sdkSessionId: `sdk-${id}` }),
      );
      const update = fake.runs.update.getMockImplementation()!;
      fake.runs.update.mockImplementation(async (id, body) => {
        if (id === "run1" && (body as { status?: string }).status === "running") {
          // The 409 comes after the claim of the tick checked the slots.
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
        }
        return update(id, body);
      });
      fake.wakeups.pending.mockResolvedValue(pending(s.pending));
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      const beats = (async () => {
        await open;
        send({ kind: "ready" });
        while (!stop.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          send({ kind: "change", topic: "runs" });
        }
      })();
      const stopServe = async () => {
        stop.abort();
        await Promise.all([serving, beats]);
        await runner.idle();
      };
      return { ...s, stopServe };
    }

    it("serve gives the slot to the next wakeup within pollMs while a blocked wakeup tries again on each change of the runs", async () => {
      const { fake, calls, end, stopServe } = blockedSlot((all) => all.slice(0, 2));
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume)).toEqual(["sdk-run2"]), { timeout: 1_000 });
      expect(fake.runs.update).toHaveBeenCalledWith("run1", expect.objectContaining({ status: "running" }));
      fake.wakeups.pending.mockResolvedValue([]);
      await end("sdk-run2");
      await stopServe();
    });

    it("serve claims within pollMs while the only wakeup is blocked and tries again on each change of the runs", async () => {
      const { fake, calls, end, stopServe } = blockedSlot((all) => all.slice(0, 1));
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled(), { timeout: 1_000 });
      await vi.waitFor(() => expect(calls.map((c) => c.options.resume ?? "claimed")).toEqual(["claimed"]));
      fake.wakeups.pending.mockResolvedValue([]);
      await end("claimed");
      await stopServe();
    });

    it("stops the claim loop at claimed runs + resume turns", async () => {
      const s = interrupted(3, [run({ id: "r8", issue: "WT-8" }), run({ id: "r9", issue: "WT-9" })]);
      const { fake, runner, calls, gates, end } = s;
      fake.wakeups.pending.mockResolvedValue(s.pending.slice(0, 2));
      await runner.poll();
      await runner.claim();
      await vi.waitFor(() => expect(gates.size).toBe(3));
      // 2 resume turns and 1 claimed run fill the 3 slots.
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
      expect(calls.map((c) => c.options.resume ?? "claimed")).toEqual(["sdk-run1", "sdk-run2", "claimed"]);
      for (const id of ["sdk-run1", "sdk-run2", "claimed"]) await end(id);
      await runner.idle();
    });

    it("gives no slot to a publish", async () => {
      const gate = deferred();
      const { fake, runner, calls } = setup({
        maxRuns: 1,
        queue: [run({ id: "r9", issue: "WT-9" })],
      });
      fake.drafts.get.mockImplementation(async () => {
        await gate.promise;
        return draft({ docs: [draftDoc({ publishedAt: "2026-10-22T09:00:00.000Z" })] });
      });
      fake.wakeups.pending.mockResolvedValue([wakeup({ id: "w9", reason: "scoping-complete", refId: "WT-12" })]);
      await runner.poll();
      await vi.waitFor(() => expect(fake.drafts.get).toHaveBeenCalled());
      // The publish is at work, and the claim still takes the only slot.
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      fake.wakeups.pending.mockResolvedValue([]);
      gate.resolve();
      await runner.idle();
    });
  });

  it("fails a second run for an issue that has a run in progress", async () => {
    const gate = deferred();
    const { fake, runner } = setup({
      queue: [run({ id: "r1" }), run({ id: "r2" })],
      script: async function* () {
        yield init("sdk-1");
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    expect(fake.runs.update).toHaveBeenCalledWith("r2", {
      status: "failed",
      error: "WT-12 already has a run in progress in this runner.",
    });
    gate.resolve();
    await runner.idle();
    expect(fake.runs.heartbeat.mock.calls.map(([id]) => id)).not.toContain("r2");
  });

  // The claim set the run running, and the contract of this runner cannot read it.
  const unreadable = (over: Record<string, unknown>) => {
    const raw = { ...run(), ...over };
    const runId = typeof raw.id === "string" ? raw.id : null;
    return new UnreadableRunError(runId, raw, Run.safeParse(raw).error!);
  };

  it("fails a run of a kind that the runner does not know, by its ID, and claims the next run", async () => {
    const { fake, runner, calls } = setup({ queue: [] });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ kind: "deploy" }));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.failUnreadable).toHaveBeenCalledWith(
      "run1",
      "This runner does not know the kind deploy. Restart the runner.",
    );
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);

    fake.runs.claim.mockResolvedValueOnce(run({ id: "run2" }));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run2", { status: "done", runner: RUNNER_ID, commits: null });
  });

  it("retries failing an unreadable run on the next tick when the PATCH fails", async () => {
    const log = vi.fn();
    const { fake, runner } = setup({ queue: [], log });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ kind: "deploy" }));
    fake.runs.failUnreadable.mockRejectedValueOnce(new Error("503"));
    await runner.claim();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("run run1: the runner cannot fail the unreadable run."));
    await runner.claim();
    const failed = ["run1", "This runner does not know the kind deploy. Restart the runner."];
    expect(fake.runs.failUnreadable.mock.calls).toEqual([failed, failed]);
    await runner.claim();
    expect(fake.runs.failUnreadable).toHaveBeenCalledTimes(2);
    expect(fake.runs.claim).toHaveBeenCalledTimes(3);
  });

  it("stops failing an unreadable run when the PATCH answers 404", async () => {
    const { fake, runner } = setup({ queue: [] });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ kind: "deploy" }));
    fake.runs.failUnreadable.mockRejectedValueOnce(new ApiRequestError(404, { error: "run run1 not found" }));
    await runner.claim();
    await runner.claim();
    expect(fake.runs.failUnreadable).toHaveBeenCalledTimes(1);
  });

  it("fails a run that does not parse with the parse error", async () => {
    const { fake, runner } = setup({ queue: [] });
    const err = unreadable({ kind: 7 });
    fake.runs.claim.mockRejectedValueOnce(err);
    await runner.claim();
    expect(fake.runs.failUnreadable).toHaveBeenCalledWith("run1", err.message);
    expect(err.message).toContain("The run run1 does not parse");
  });

  it("fails a run of a known kind that does not parse with the parse error", async () => {
    const { fake, runner } = setup({ queue: [] });
    const err = unreadable({ kind: "scoping", baseSha: "not a sha" });
    fake.runs.claim.mockRejectedValueOnce(err);
    await runner.claim();
    expect(fake.runs.failUnreadable).toHaveBeenCalledWith("run1", err.message);
    expect(err.message).toContain("baseSha");
  });

  it("stops claiming when the claimed run has no readable ID, and reports the stop and its cause", async () => {
    const log = vi.fn();
    let clock = Date.parse("2026-10-26T09:00:00.000Z");
    const { fake, runner } = setup({ queue: [], log, now: () => clock });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7, kind: "deploy" }));
    await runner.claim();
    expect(fake.runs.failUnreadable).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("The runner stops claiming runs until 2026-10-26T09:01:00.000Z."),
    );
    // The first claim reports that the runner claims. The stop reports again, with the cause on one line.
    expect(claimCalls(fake.runner.report)).toEqual([
      [{ claimStop: null, usageLimit: null }],
      [
        {
          claimStop: {
            reason: expect.stringMatching(/^The claimed run without an ID does not parse: id: .+; kind: .+$/),
            since: "2026-10-26T09:00:00.000Z",
            retryAt: "2026-10-26T09:01:00.000Z",
          },
          usageLimit: null,
        },
      ],
    ]);
    clock += 59_999;
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);
    // No change: no new report.
    expect(fake.runner.report).toHaveBeenCalledTimes(2);
  });

  it("claims again after the wait, doubles the wait on each stop in a row, and clears the stop on a readable claim", async () => {
    const log = vi.fn();
    let clock = Date.parse("2026-10-26T09:00:00.000Z");
    const { fake, runner } = setup({ queue: [], log, now: () => clock });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 })).mockRejectedValueOnce(unreadable({ id: 7 }));
    await runner.claim();
    clock += 60_000;
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: expect.objectContaining({ since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:03:00.000Z" }),
      usageLimit: null,
    }), WT);
    clock += 119_999;
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(2);

    clock += 1;
    fake.runs.claim.mockResolvedValueOnce(run({ id: "run2" }));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run2", { status: "done", runner: RUNNER_ID, commits: null });
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("The runner claims runs again."));

    // A new stop starts from the first wait, with a new since.
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
    await runner.claim();
    const since = new Date(clock).toISOString();
    const retryAt = new Date(clock + 60_000).toISOString();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: expect.objectContaining({ since, retryAt }), usageLimit: null }), WT);
  });

  it("stops on an UnreadableBodyError with the body reason, backs off and reports the stop", async () => {
    let clock = Date.parse("2026-10-26T09:00:00.000Z");
    const log = vi.fn();
    const { fake, runner } = setup({ queue: [], log, now: () => clock });
    const cutOff = () => new UnreadableBodyError(200, new SyntaxError("Unterminated string in JSON at position 25"));
    const reason = "The claim response body cannot be read as JSON: Unterminated string in JSON at position 25";
    fake.runs.claim.mockRejectedValueOnce(cutOff()).mockRejectedValueOnce(cutOff());
    await runner.claim();
    expect(log).toHaveBeenCalledWith(`claim: ${reason}. The runner stops claiming runs until 2026-10-26T09:01:00.000Z.`);
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: { reason, since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:01:00.000Z" },
      usageLimit: null,
    }), WT);
    expect(fake.runs.failUnreadable).not.toHaveBeenCalled();

    clock += 59_999;
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);

    clock += 1;
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(2);
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: { reason, since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:03:00.000Z" },
      usageLimit: null,
    }), WT);
  });

  it("stops on an UnreadableRunError with a JSON null body with the parse reason, not the body reason", async () => {
    const log = vi.fn();
    const { fake, runner } = setup({ queue: [], log });
    fake.runs.claim.mockRejectedValueOnce(new UnreadableRunError(null, null, Run.safeParse(null).error!));
    await runner.claim();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^claim: The claimed run without an ID does not parse: /));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("cannot be read as JSON"));
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
      claimStop: expect.objectContaining({ reason: expect.stringMatching(/^The claimed run without an ID does not parse: /) }),
      usageLimit: null,
    }), WT);
  });

  it("clears the stop when the claim after the wait gives no run", async () => {
    let clock = 0;
    const { fake, runner } = setup({ queue: [], now: () => clock });
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
    await runner.claim();
    clock = 60_000;
    await runner.claim();
    expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }), WT);
    await runner.claim();
    expect(fake.runs.claim).toHaveBeenCalledTimes(3);
  });

  it("caps the wait at one hour", async () => {
    let clock = 0;
    const { fake, runner } = setup({ queue: [], now: () => clock });
    fake.runs.claim.mockRejectedValue(unreadable({ id: 7 }));
    // Waits of 1, 2, 4, 8, 16 and 32 minutes, then one hour. Each claim comes one hour after the last.
    for (let i = 0; i < 9; i++) {
      if (i > 0) clock += 60 * 60_000;
      await runner.claim();
    }
    expect(fake.runs.claim).toHaveBeenCalledTimes(9);
    const last = fake.runner.report.mock.calls.at(-1)![0].claimStop!;
    expect(Date.parse(last.retryAt) - clock).toBe(60 * 60_000);
  });

  it("tries the report again on the next claim when it fails, and claims on", async () => {
    const log = vi.fn();
    const { fake, runner } = setup({ queue: [], log });
    fake.runner.report.mockRejectedValueOnce(new Error("503"));
    await runner.claim();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("the runner cannot report the state of its claim"));
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);
    await runner.claim();
    await runner.claim();
    expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [{ claimStop: null, usageLimit: null }]]);
  });

  it("sends the stop again on the next claim when its report fails, inside the wait", async () => {
    let clock = Date.parse("2026-10-26T09:00:00.000Z");
    const { fake, runner } = setup({ queue: [], now: () => clock });
    // The runner does not read the answer of a report that succeeds.
    const ok = { team: "WT", report: { claimStop: null, usageLimit: null, reportedAt: "2026-10-26T09:00:00.000Z" }, lease: null, drain: null, heartbeatAt: null };
    fake.runner.report.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("503"));
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
    await runner.claim();
    clock += 1000;
    await runner.claim();
    const stop = {
      claimStop: expect.objectContaining({ since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:01:00.000Z" }),
      usageLimit: null,
    };
    expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [stop], [stop]]);
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);
  });

  it("sends the clear again on the next claim when its report fails", async () => {
    let clock = 0;
    const { fake, runner } = setup({ queue: [], now: () => clock });
    const ok = { team: "WT", report: { claimStop: null, usageLimit: null, reportedAt: "1970-01-01T00:00:00.000Z" }, lease: null, drain: null, heartbeatAt: null };
    fake.runner.report.mockResolvedValueOnce(ok).mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("503"));
    fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
    await runner.claim();
    clock = 60_000;
    await runner.claim();
    await runner.claim();
    expect(claimCalls(fake.runner.report)).toEqual([
      [{ claimStop: null, usageLimit: null }],
      [{ claimStop: expect.objectContaining({ retryAt: new Date(60_000).toISOString() }), usageLimit: null }],
      [{ claimStop: null, usageLimit: null }],
      [{ claimStop: null, usageLimit: null }],
    ]);
    expect(fake.runs.claim).toHaveBeenCalledTimes(3);
  });

  describe("the contract version before a claim", () => {
    it("claims when the api has the contract of this runner", async () => {
      const { fake, runner } = setup();
      await runner.claim();
      await runner.idle();
      expect(fake.health).toHaveBeenCalledTimes(1);
      expect(fake.health).toHaveBeenCalledWith({ timeoutMs: 5_000 });
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
      // The claim reports at its start, and at its end with the turn of the claimed run.
      expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [{ claimStop: null, usageLimit: null }]]);
    });

    it("stops claiming with the restart reason when the api has another contract, and reports the stop", async () => {
      const log = vi.fn();
      let clock = Date.parse("2026-10-26T09:00:00.000Z");
      const { fake, runner } = setup({ log, now: () => clock });
      fake.health.mockResolvedValue({ ok: true, contract: "other" });
      await runner.claim();
      expect(fake.runs.claim).not.toHaveBeenCalled();
      expect(CONTRACT_STOP).toBe(
        "The contract of this runner is not the contract of the api. Restart the runner: make runner, or the runner action of the Ops page",
      );
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: { reason: CONTRACT_STOP, since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:01:00.000Z" },
        usageLimit: null,
      }), WT);
      expect(log).toHaveBeenCalledWith(`claim: ${CONTRACT_STOP}. The runner stops claiming runs until 2026-10-26T09:01:00.000Z.`);

      // Inside the wait the runner does not read the version again. After it, the check backs off as a stop does.
      clock += 59_999;
      await runner.claim();
      expect(fake.health).toHaveBeenCalledTimes(1);
      clock += 1;
      await runner.claim();
      expect(fake.health).toHaveBeenCalledTimes(2);
      expect(fake.runs.claim).not.toHaveBeenCalled();
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: { reason: CONTRACT_STOP, since: "2026-10-26T09:00:00.000Z", retryAt: "2026-10-26T09:03:00.000Z" },
        usageLimit: null,
      }), WT);
    });

    // A project devcontainer has no make runner, and its supervisor installs the runner package of the api.
    it("stops claiming with the reason of a project in the runner of a team other than WT", async () => {
      const log = vi.fn();
      const { fake, runner } = setup({ log, team: "NS" });
      fake.health.mockResolvedValue({ ok: true, contract: "other" });
      await runner.claim();
      expect(fake.runs.claim).not.toHaveBeenCalled();
      expect(PROJECT_CONTRACT_STOP).toBe(
        "The contract of this runner is not the contract of the api. The supervisor installs the runner package of the api when no run of the team runs, or run the runner action of the Ops page",
      );
      expect(fake.runner.report.mock.lastCall?.[0].claimStop?.reason).toBe(PROJECT_CONTRACT_STOP);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^claim: ${PROJECT_CONTRACT_STOP}\\. `)));
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("make runner"));
    });

    it("clears the version stop and claims when the api has the contract of this runner again", async () => {
      const log = vi.fn();
      let clock = 0;
      const { fake, runner } = setup({ log, now: () => clock });
      fake.health.mockResolvedValueOnce({ ok: true, contract: "other" });
      await runner.claim();
      expect(fake.runs.claim).not.toHaveBeenCalled();
      clock = 60_000;
      // The claim fails after the clear: the new stop starts a new series, not the series of the version stop.
      fake.runs.claim.mockReset().mockRejectedValueOnce(unreadable({ id: 7 }));
      await runner.claim();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("The runner claims runs again."));
      expect(fake.runner.report.mock.calls.map(([r]) => r.claimStop?.reason ?? null)).toEqual([
        null,
        CONTRACT_STOP,
        null,
        expect.stringMatching(/^The claimed run without an ID does not parse: /),
      ]);
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: expect.objectContaining({ since: new Date(60_000).toISOString(), retryAt: new Date(120_000).toISOString() }),
        usageLimit: null,
      }), WT);
    });

    it("claims when GET /health fails", async () => {
      const log = vi.fn();
      const { fake, runner } = setup({ log });
      fake.health.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      await runner.claim();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
      // The claim reports at its start, and at its end with the turn of the claimed run.
      expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [{ claimStop: null, usageLimit: null }]]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("the runner cannot read the contract version of the api"));
    });

    it("logs a failed read of the version once, and again after a read that succeeds", async () => {
      const log = vi.fn();
      const { fake, runner } = setup({ log, queue: [] });
      const lines = () =>
        log.mock.calls.map(([l]) => l as string).filter((l) => l.includes("cannot read the contract version of the api"));
      fake.health.mockRejectedValueOnce(new Error("ECONNREFUSED")).mockRejectedValueOnce(new Error("ECONNREFUSED"));
      await runner.claim();
      await runner.claim();
      expect(fake.runs.claim).toHaveBeenCalledTimes(2);
      expect(lines()).toEqual([
        "claim: the runner cannot read the contract version of the api, so it claims without the check: Error: ECONNREFUSED",
      ]);
      await runner.claim();
      fake.health.mockRejectedValueOnce(new Error("ECONNRESET"));
      await runner.claim();
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toContain("ECONNRESET");
    });

    it("claims when GET /health has no contract", async () => {
      const { fake, runner } = setup();
      fake.health.mockResolvedValueOnce({ ok: true });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
      // The claim reports at its start, and at its end with the turn of the claimed run.
      expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [{ claimStop: null, usageLimit: null }]]);
    });

    it("lets the claim handle its error when GET /health fails", async () => {
      const { fake, runner } = setup({ queue: [] });
      fake.health.mockRejectedValueOnce(new Error("health: ECONNREFUSED"));
      fake.runs.claim.mockRejectedValueOnce(new Error("claim: ECONNREFUSED"));
      await expect(runner.claim()).rejects.toThrow("claim: ECONNREFUSED");
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["fails", () => Promise.reject(new Error("health: ECONNREFUSED"))],
      ["has no contract", () => Promise.resolve({ ok: true as const })],
    ])("keeps the version stop and its series when GET /health %s after the wait", async (_, health) => {
      const log = vi.fn();
      let clock = 0;
      const { fake, runner } = setup({ log, queue: [], now: () => clock });
      fake.health.mockResolvedValueOnce({ ok: true, contract: "other" });
      await runner.claim();
      clock = 60_000;
      fake.health.mockImplementationOnce(health);
      // The chat claim is the first claim of the tick (WT-929).
      fake.runs.chatClaim.mockRejectedValueOnce(new Error("claim: ECONNREFUSED"));
      await expect(runner.claim()).rejects.toThrow("claim: ECONNREFUSED");
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("The runner claims runs again."));
      expect(fake.runner.report.mock.calls.map(([r]) => r.claimStop?.reason ?? null)).toEqual([null, CONTRACT_STOP]);
      fake.health.mockResolvedValueOnce({ ok: true, contract: "other" });
      await runner.claim();
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: { reason: CONTRACT_STOP, since: new Date(0).toISOString(), retryAt: new Date(180_000).toISOString() },
        usageLimit: null,
      }), WT);
    });

    it("starts a new series for a stop for an unreadable claim after a version stop", async () => {
      let clock = 0;
      const { fake, runner } = setup({ queue: [], now: () => clock });
      fake.health.mockResolvedValueOnce({ ok: true, contract: "other" });
      await runner.claim();
      clock = 60_000;
      fake.health.mockResolvedValueOnce({ ok: true });
      fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
      await runner.claim();
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: {
          reason: expect.stringMatching(/^The claimed run without an ID does not parse: /),
          since: new Date(60_000).toISOString(),
          retryAt: new Date(120_000).toISOString(),
        },
        usageLimit: null,
      }), WT);
    });

    it("starts a new series for a version stop after a stop for an unreadable claim", async () => {
      let clock = 0;
      const { fake, runner } = setup({ queue: [], now: () => clock });
      fake.runs.claim.mockRejectedValueOnce(unreadable({ id: 7 }));
      await runner.claim();
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: expect.objectContaining({ since: new Date(0).toISOString(), retryAt: new Date(60_000).toISOString() }),
        usageLimit: null,
      }), WT);
      clock = 60_000;
      fake.health.mockResolvedValueOnce({ ok: true, contract: "other" });
      await runner.claim();
      expect(fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: { reason: CONTRACT_STOP, since: new Date(60_000).toISOString(), retryAt: new Date(120_000).toISOString() },
        usageLimit: null,
      }), WT);
    });

    it("a restarted runner has no stop, and compares again before its first claim", async () => {
      const first = setup();
      first.fake.health.mockResolvedValue({ ok: true, contract: "other" });
      await first.runner.claim();
      expect(first.fake.runs.claim).not.toHaveBeenCalled();

      expect(first.fake.runner.report).toHaveBeenLastCalledWith(claimReport({
        claimStop: expect.objectContaining({ reason: CONTRACT_STOP }),
        usageLimit: null,
      }), WT);

      // A new process: a new runner on the same api, which now has the contract of the runner. The api still
      // has the stop of the first runner, and run1 is still in the queue.
      const { fake } = first;
      fake.health.mockClear().mockResolvedValue({ ok: true, contract: CONTRACT_VERSION });
      fake.runner.report.mockClear();
      const { runner } = setup({ queue: [], shared: first });
      await runner.claim();
      await runner.idle();
      expect(fake.health).toHaveBeenCalledTimes(1);
      expect(fake.runs.claim).toHaveBeenCalled();
      expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
      // The claim reports at its start, and at its end with the turn of the claimed run.
      expect(claimCalls(fake.runner.report)).toEqual([[{ claimStop: null, usageLimit: null }], [{ claimStop: null, usageLimit: null }]]);
    });
  });

  it("serve claims runs until it stops", async () => {
    const { fake, runner } = setup();
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null }));
    stop.abort();
    await serving;
  });
});
