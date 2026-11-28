import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, ApiTimeoutError, DRAIN_MS, drainedError, type HandoffAfterDev, type InProgressWatch, type MergeMain, type ReplyRound, type ReplyRoundStatus, RELEASE_TEST_BRANCH, REVIEW_RANGE_COMMITS_MAX, Run, RUN_IS_NOT_RUNNING, RUN_IS_STOPPED, UnreadableBodyError, UnreadableRunError, type WaitingChecks, type Wakeup } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it, vi } from "vitest";
import { createCheckout } from "../src/checkout.ts";
import { LinearDeletedIdError, LinearLastingError, type LinearIssue } from "../src/linear.ts";
import { stableIssueId, textHash } from "../src/publish.ts";
import { CONTRACT_STOP, PROJECT_CONTRACT_STOP } from "../src/claim.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner, linearNote, type RunnerDeps } from "../src/runner.ts";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import { LEASE_RENEW_MS } from "../src/lease.ts";
import type { QueryUsage } from "../src/usage.ts";
import { chatReplyPrompt, drainRequest, handoffPrompt } from "../src/prompts.ts";
import { defaultHandoffFiles, handoffSkills } from "../src/handoff/blocks.ts";
import { pluginSkill } from "../src/bundle.ts";
import type { ChangeStream, StreamEvent } from "../src/events.ts";
import { createWorktrees, type ExecFn } from "../src/worktree.ts";
import {
  assistant,
  storeSettings,
  check as checkOf,
  deferred,
  draft,
  draftDoc,
  extraction,
  fakeCheckout,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  linearComment,
  MAIN_SHA,
  PR_OPENED_AT,
  message,
  question,
  result,
  review,
  run,
  RUNNER_ID,
  settled,
  TEST_LEASE,
  wakeup,
  watchWithRuns,
  type Script,
  claimReport,
  claimCalls,
  WT,
  memoryBundleFs,
  modelUsage,
  fakeProcesses,
  fixedRepos,
  bundleVersion,
  BUNDLE_FILES,
  shortPostWaits,
} from "./fakes.ts";

// The first message of a handoff run that starts with no Jev: the blocks of the safe shape (ADR 0031).
const SAFE_PROMPT = handoffPrompt(9, { proof: "shots", review: "full", maxRounds: 2 });

// A dev run ends done only with a PR, so it opens one. A scoping run has no open_pr.
const done: Script = async function* ({ tools, call }) {
  yield init("sdk-1");
  if (tools.tools.some((t) => t.name === "open_pr")) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
  yield result();
};

function setup({
  script = done,
  found = issue(),
  queue = [run()],
  maxRuns,
  env,
  linearToken,
  linearMcp,
  checkout,
  checkoutMs,
  maxMergeRuns,
  mergeMain,
  handoffAfterDev,
  prBase,
  now,
  heartbeatMs,
  log = () => {},
  shared,
  repos,
  identity,
  releaseCheckWrites,
  webSearch,
  pollMs,
  changes,
  team = "WT",
  worktreePort,
  jev,
  settings,
}: {
  script?: Script;
  found?: LinearIssue;
  queue?: Run[];
  maxRuns?: number;
  env?: NodeJS.ProcessEnv;
  linearToken?: string;
  linearMcp?: RunnerDeps["linearMcp"];
  checkout?: RunnerDeps["checkout"];
  checkoutMs?: number;
  maxMergeRuns?: number;
  mergeMain?: MergeMain;
  handoffAfterDev?: HandoffAfterDev;
  prBase?: string;
  now?: () => number;
  heartbeatMs?: number;
  log?: (message: string) => void;
  // The fake api of another setup, for a second runner on the same api.
  shared?: Pick<ReturnType<typeof fakeClient>, "fake" | "client">;
  repos?: RunnerDeps["repos"];
  identity?: RunnerDeps["identity"];
  releaseCheckWrites?: boolean;
  webSearch?: RunnerDeps["webSearch"];
  pollMs?: number;
  changes?: ChangeStream;
  team?: string;
  // A real worktree port, in place of the fake one.
  worktreePort?: RunnerDeps["worktrees"];
  jev?: RunnerDeps["jev"];
  settings?: RunnerDeps["settings"];
} = {}) {
  const { fake, client } = shared ?? fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(script);
  const linear = fakeLinear(found);
  const worktrees = fakeWorktrees();
  const github = fakeGitHub();
  const processes = fakeProcesses();
  const runner = createRunner({
    processes,
    team,
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees: worktreePort ?? worktrees,
    env,
    linearToken,
    linearMcp,
    checkout,
    checkoutMs,
    maxMergeRuns,
    // The settings of the team: the given values over the defaults, or a holder that a test gives.
    settings: settings ?? fixedSettings(team, { maxRuns, mergeMain, handoffAfterDev, releaseCheckWrites }),
    prBase,
    now,
    heartbeatMs,
    log,
    repos,
    identity,
    webSearch,
    pollMs,
    changes,
    jev,
  });
  const runUpdates = () => fake.runs.update.mock.calls;
  // A stored run that the runner resumes, as the API gives it back.
  const stored = (over: Partial<Run> = {}) => run({ status: "waiting", sdkSessionId: "sdk-1", lastHeartbeatAt: run().createdAt, ...over });
  return {
    stored, fake, client, runner, calls: q.calls, linear, worktrees, github, runUpdates, processes };
}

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
      expect(runUpdates()).toEqual([["run1", { status: "failed", error, runner: RUNNER_ID }]]);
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
      await call("ask_question", {
        question: "SQLite or Postgres?",
        options: [
          { key: "a", label: "SQLite" },
          { key: "b", label: "Postgres" },
        ],
        recommendation: "a",
      });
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

describe("dev runs", () => {
  const secrets = {
    GH_TOKEN: "gh",
    GITHUB_TOKEN: "gh2",
    LINEAR_TOKEN: "lin",
    JEV_API_TOKEN: "jev",
    WATCHTOWER_TOKEN: "wt",
  };

  it("get the write tools, bypassPermissions, the push gate and an env without secrets", async () => {
    const { runner, calls } = setup({ env: { ...secrets, PATH: "/bin", HOME: "/home/greg" } });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(options.allowedTools).toEqual(
      expect.arrayContaining(["Edit", "Write", "Bash", "mcp__watchtower__open_pr", "mcp__watchtower__comment"]),
    );
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.env).toEqual({ PATH: "/bin", HOME: "/home/greg", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", WATCHTOWER_RUN_ID: "run1", VITEST_MAX_WORKERS: "2" });
    const gate = options.hooks!.PreToolUse![0]!;
    expect(gate.matcher).toBeUndefined();
    const decision = await gate.hooks[0]!(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push" } } as never,
      "t1",
      { signal: new AbortController().signal },
    );
    expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  });

  it("get upload_proof, with the secrets of the runner env, for a file of the worktree only (WT-686)", async () => {
    const root = mkdtempSync(join(tmpdir(), "wt-dev-"));
    const dir = join(root, "wt");
    mkdirSync(dir);
    writeFileSync(join(dir, "style-a.png"), Buffer.from([137, 80, 78, 71]));
    writeFileSync(join(dir, "out.log"), "token gh-secret-123");
    writeFileSync(join(root, "outside.png"), Buffer.from([137, 80, 78, 71]));
    const res: Record<string, unknown> = {};
    const { runner, calls, linear, worktrees } = setup({
      env: { GH_TOKEN: "gh-secret-123", PATH: "/bin" },
      script: async function* ({ call }) {
        yield init("sdk-1");
        res.inside = await call("upload_proof", { path: "style-a.png" });
        res.outside = await call("upload_proof", { path: "../outside.png" });
        res.secret = await call("upload_proof", { path: "out.log" });
        yield result();
      },
    });
    worktrees.ensureWorktree.mockResolvedValue(dir);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__upload_proof");
    expect(res.inside).not.toHaveProperty("isError");
    expect(res.outside).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("is outside the worktree") }] });
    expect(res.secret).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("contains the value of GH_TOKEN") }] });
    expect(linear.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(linear.uploadAttachment).toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-12", filename: "style-a.png" }));
  });

  it("get the dev prompt with the steps", async () => {
    const { runner, calls } = setup({ queue: [run()] });
    await runner.claim();
    await runner.idle();
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Issue: WT-12 Store the runs");
    expect(prompt).toContain("Keep each run in SQLite.");
    expect(prompt).toContain("call hand_back");
    expect(prompt).toContain("Call ask_question only when a decision stops you");
    expect(prompt).toContain("take the conventional option and go on");
    expect(prompt).toContain("Call record_decision for a choice that you took without asking only when it departs from the spec");
    expect(prompt).toContain("Do not record small choices.");
    expect(prompt).toContain("Do not push.");
    expect(prompt).toContain("Call open_pr");
  });

  it("get ask_question, record_decision and hand_back", async () => {
    const { runner, calls } = setup();
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain("call ask_question");
    expect(append).toContain("Call record_decision");
    expect(options.allowedTools).toEqual(
      expect.arrayContaining([
        "mcp__watchtower__ask_question",
        "mcp__watchtower__record_decision",
        "mcp__watchtower__hand_back",
      ]),
    );
  });

  it("record a decision and put it in the PR body", async () => {
    const { fake, runner, github, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        const recorded = await call("record_decision", {
          question: "SQLite or Postgres?",
          options: [
            { key: "a", label: "SQLite" },
            { key: "b", label: "Postgres" },
          ],
          pick: "a",
          reason: "Keep it local.",
          runId: "evil",
        });
        expect(recorded).not.toHaveProperty("isError");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.questions.list.mockResolvedValueOnce([
      question({ id: "d1", answer: { ...question().answer!, answeredBy: "agent" } }),
      question({ id: "q2", answer: { ...question().answer!, answeredBy: "user" } }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(fake.questions.record).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run1", pick: "a", reason: "Keep it local." }),
    );
    expect(fake.questions.create).not.toHaveBeenCalled();
    expect(fake.questions.list).toHaveBeenCalledWith({ status: "answered", issue: "WT-12" });
    expect(github.openDraftPr.mock.calls[0]![0].body).toBe(
      [
        "Adds a table.",
        "## Decisions made without asking\n\n- **SQLite or Postgres?**: SQLite. Keep it local.",
        "Linear: [WT-12](https://linear.app/vibegarage/issue/WT-12)",
      ].join("\n\n"),
    );
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end done after hand_back, with the run done and its handBack with no reason (WT-1083)", async () => {
    let hookOutput: unknown;
    const { runner, linear, runUpdates } = setup({
      queue: [run()],
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        const matcher = options.hooks!.PostToolUse![1]!;
        expect(matcher.matcher).toBe("mcp__watchtower__hand_back");
        hookOutput = await matcher.hooks[0]!({} as never, "t1", { signal: new AbortController().signal });
        yield result({ subtype: "error_during_execution" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(hookOutput).toMatchObject({ continue: false });
    expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
  });

  it("stores the handBack of a dev run at the hand_back call, so that a failed end write does not lose it (WT-1083)", async () => {
    // The writes of the run up to the end of the hand_back call.
    let inCall: unknown[] = [];
    const { fake, runner, runUpdates } = setup({
      queue: [run()],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        inCall = runUpdates().map(([, body]) => body);
        yield result({ subtype: "error_during_execution" });
      },
    });
    // The end of the turn fails.
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw new Error("HTTP 502");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(inCall).toContainEqual({ handBack: { reason: null, gap: "No store chosen." }, runner: RUNNER_ID });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
  });

  // The drain request and drain_stop (WT-847). The drain record names the runner from the middle of the turn: a drain
  // at the claim claims no run.
  describe("a drain of the runner during the turn", () => {
    const NOTE = "The changes are committed on the branch. Next: open the PR.";
    const drainRecord = () => ({ opsRunId: null, runner: RUNNER_ID, since: new Date().toISOString(), until: new Date(Date.now() + DRAIN_MS).toISOString(), stopAt: null });
    const signal = new AbortController().signal;
    const toolResult = (over: Record<string, unknown> = {}) =>
      ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: "", tool_use_id: "toolu_1", ...over }) as never;
    const toolFailure = (over: Record<string, unknown> = {}) =>
      ({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: {}, error: "exit 1", tool_use_id: "toolu_1", ...over }) as never;
    // The additionalContext of each hook with no matcher of the event of the input, for one tool result.
    async function contextOf(options: Options, input: never): Promise<string[]> {
      const event = (input as { hook_event_name: "PostToolUse" | "PostToolUseFailure" }).hook_event_name;
      const outputs = [];
      for (const m of options.hooks![event]!.filter((m) => m.matcher === undefined)) {
        for (const hook of m.hooks) outputs.push(await hook(input, "toolu_1", { signal }));
      }
      return outputs.flatMap((o) => {
        const context = (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
        return context === undefined ? [] : [context];
      });
    }

    it("adds the request to the next tool result of the main agent once, not to a subagent call, and drain_stop interrupts the run with a drained wakeup", async () => {
      const shared = fakeClient();
      const contexts: string[][] = [];
      let stopOutput: unknown;
      const { runner, fake, runUpdates } = setup({
        shared,
        script: async function* ({ options, call }) {
          yield init("sdk-1");
          contexts.push(await contextOf(options, toolResult()));
          shared.drain.record = drainRecord();
          await runner.poll();
          contexts.push(await contextOf(options, toolResult({ agent_id: "agent-1", agent_type: "general-purpose" })));
          contexts.push(await contextOf(options, toolFailure({ agent_id: "agent-1", agent_type: "general-purpose" })));
          // A failed tool call of the main agent gets the request too.
          contexts.push(await contextOf(options, toolFailure()));
          contexts.push(await contextOf(options, toolResult()));
          await call("drain_stop", { note: NOTE });
          const matcher = options.hooks!.PostToolUse!.find((m) => m.matcher === "mcp__watchtower__drain_stop")!;
          stopOutput = await matcher.hooks[0]!({} as never, "t1", { signal });
          yield result({ subtype: "error_during_execution" });
        },
      });
      await runner.claim();
      await runner.idle();
      expect(contexts).toEqual([[], [], [], [drainRequest("dev")], []]);
      expect(stopOutput).toMatchObject({ continue: false, stopReason: "Stopped for a drain of the runner." });
      expect(fake.runs.addMessage).toHaveBeenCalledWith(
        "run1",
        { text: `The agent stopped at a safe point for a drain of the runner. Note: ${NOTE}`, note: true },
        { timeoutMs: POST_TIMEOUT_MS },
      );
      expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(
        "run1",
        drainedError(NOTE),
        { drained: true, runner: RUNNER_ID, commits: null },
        { timeoutMs: POST_TIMEOUT_MS },
      );
      expect(runUpdates().some(([, u]) => (u as { status?: string }).status === "done" || (u as { status?: string }).status === "failed")).toBe(false);
    });

    it("refuses drain_stop with no drain, and the turn goes on to its usual end", async () => {
      let refused: unknown;
      const { runner, fake, runUpdates } = setup({
        script: async function* ({ tools, call }) {
          yield init("sdk-1");
          refused = await call("drain_stop", { note: NOTE });
          await call("open_pr", { title: "Store the runs", body: "Adds a table." });
          expect(tools.drained()).toBeNull();
          yield result();
        },
      });
      await runner.claim();
      await runner.idle();
      expect(refused).toMatchObject({ isError: true });
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    });

    it("ends the run as usual when the agent ends the turn another way after the request", async () => {
      const shared = fakeClient();
      const { runner, fake, runUpdates } = setup({
        shared,
        script: async function* ({ options, call }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          expect(await contextOf(options, toolResult())).toEqual([drainRequest("dev")]);
          await call("open_pr", { title: "Store the runs", body: "Adds a table." });
          yield result();
        },
      });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    });

    // A hand back ends the run, also after the request (WT-847: the usual end).
    it("ends the run as after a hand back when the agent hands back after the request", async () => {
      const shared = fakeClient();
      const { runner, fake, linear, runUpdates } = setup({
        shared,
        script: async function* ({ options, call }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          expect(await contextOf(options, toolResult())).toEqual([drainRequest("dev")]);
          await call("hand_back", { gap: "No store chosen." });
          yield result({ subtype: "error_during_execution" });
        },
      });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    });

    it("ends the run as after a hand back, not drained, when the agent calls hand_back and drain_stop in one turn", async () => {
      const shared = fakeClient();
      const { runner, fake, linear, runUpdates } = setup({
        shared,
        script: async function* ({ call }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          await call("hand_back", { gap: "No store chosen." });
          await call("drain_stop", { note: NOTE });
          yield result({ subtype: "error_during_execution" });
        },
      });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.runs.addMessage).not.toHaveBeenCalledWith("run1", { text: expect.stringContaining("drain"), note: true }, expect.anything());
      expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    });

    // agent-turn gives the hook the kind of the run: each kind gets its safe point.
    const inReview = issue({ status: "In Review" });
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    it.each([
      ["scoping", run({ kind: "scoping" }), issue({ status: "Scoping" })],
      ["handoff", run({ kind: "handoff" }), inReview],
      ["merge", run({ kind: "merge" }), inReview],
      ["answer", run({ kind: "answer" }), inReview],
      ["check", run({ id: "cr1", watchId: "wc1", issue: null, kind: "check", prompt: "" }), inReview],
      ["chat", run({ issue: null, kind: "chat", prompt: "Hi" }), inReview],
    ] as const)("gives a %s run the request of its kind", async (kind, queued, found) => {
      const shared = fakeClient();
      let contexts: string[] | undefined;
      const { runner, fake, calls } = setup({
        shared,
        queue: [queued],
        found,
        script: async function* ({ options }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          contexts = await contextOf(options, toolResult());
          yield result();
        },
      });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      if (kind === "check") {
        fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "cr1" })]);
      }
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(1);
      expect(contexts).toEqual([drainRequest(kind)]);
    });

    it("sets the run waiting after a question that comes after the request", async () => {
      const shared = fakeClient();
      const { runner, fake, runUpdates } = setup({
        shared,
        script: async function* ({ call }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          await call("ask_question", {
            question: "SQLite or Postgres?",
            options: [
              { key: "a", label: "SQLite" },
              { key: "b", label: "Postgres" },
            ],
            recommendation: "a",
          });
          yield result({ subtype: "error_during_execution" });
        },
      });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: null }]);
    });
  });

  it("hand_back comments once and moves the issue to Scoping", async () => {
    const { runner, linear } = setup({
      queue: [run()],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(linear.comment).toHaveBeenCalledWith("WT-12", "Handed back by Watch Tower: No store chosen.");
    expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
  });

  it("hand_back adds no second comment when the issue has the hand-back comment", async () => {
    const { runner, linear } = setup({
      queue: [run()],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    // A call of an earlier turn of the run saved the comment, and its commentCreate timed out.
    linear.comments.mockResolvedValue([linearComment("Handed back by Watch Tower: No store chosen.")]);
    await runner.claim();
    await runner.idle();
    expect(linear.comment).not.toHaveBeenCalled();
    expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
  });

  it("hand_back tells the agent to call it again after a comment error that is not lasting", async () => {
    const res: unknown[] = [];
    const { runner, linear } = setup({
      queue: [run()],
      script: async function* ({ call }) {
        yield init("sdk-1");
        res.push(await call("hand_back", { gap: "No store chosen." }));
        res.push(await call("hand_back", { gap: "No store chosen." }));
        yield result();
      },
    });
    linear.comment
      .mockRejectedValueOnce(new Error("Linear timed out. Linear may have added the comment: read the comments of WT-12 before you add it again."))
      .mockRejectedValueOnce(new LinearLastingError("Linear refused the comment."));
    await runner.claim();
    await runner.idle();
    expect(res[0]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Call hand_back again: it adds no second comment.") }] });
    expect(res[1]).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Linear refused the comment.") }] });
    expect(res[1]).not.toMatchObject({ content: [{ text: expect.stringContaining("Call hand_back again") }] });
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "Scoping");
  });

  it("open_pr sets the PR URL on the run and on the watch", async () => {
    const { fake, runner, github, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(github.push).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs" });
    expect(runUpdates()).toContainEqual(["run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }]);
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: null });
  });

  it("open_pr keeps the URL and time of the watch when gh gives its PR with a new URL after a move of the repo", async () => {
    const { fake, runner, github, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/greg/old-name/pull/9" }));
    // GitHub gives the repo greg/old-name its current name buzdyk/watchtower.
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates()).toContainEqual(["run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("open_pr gives the watch a new PR of the branch in place of its old PR", async () => {
    const { fake, runner } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/buzdyk/watchtower/pull/7" }));
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: "https://github.com/buzdyk/watchtower/pull/7" });
  });

  it("open_pr gives the watch its PR in place of a URL with no PR number", async () => {
    const { fake, runner, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://example.com/review" }));
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fail the run when the watch does not take the PR that open_pr opened, and name the PR in the tool result", async () => {
    let text: unknown;
    const { fake, runner, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        text = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    // The run as the API stores it: with the PR of the last update that set one.
    fake.runs.get.mockImplementation(async (id: string) => {
      const set = runUpdates().findLast(([, input]) => (input as { prUrl?: string }).prUrl);
      return run({ id, prUrl: (set?.[1] as { prUrl?: string } | undefined)?.prUrl ?? null });
    });
    fake.watches.setPr.mockRejectedValueOnce(new Error("HTTP 503"));
    await runner.claim();
    await runner.idle();
    const error = "The PR https://github.com/buzdyk/watchtower/pull/9 is open. HTTP 503";
    expect(JSON.stringify(text)).toContain(error);
    expect(runUpdates()).not.toContainEqual(["run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
  });

  it("end done when the watch takes the PR and the write to the run fails, and name the PR in the tool result", async () => {
    let text: unknown;
    const { fake, runner, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        text = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { prUrl?: string }).prUrl) throw new Error("HTTP 503");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: null });
    expect(JSON.stringify(text)).toContain("The PR https://github.com/buzdyk/watchtower/pull/9 is open. HTTP 503");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fail the run when the agent ends without a PR, and keep the issue in In Progress", async () => {
    const { fake, runner, linear, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.get).toHaveBeenCalledWith("run1");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "In Progress"]]);
  });

  it("fail a dev run that opened no PR, also when the watch has a PR from an earlier run", async () => {
    const { fake, runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/buzdyk/watchtower/pull/9" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
  });

  it("end a dev run done that saved a document and opened no PR, and move the issue to In Review", async () => {
    const results: unknown[] = [];
    const { fake, runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        results.push(await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" }));
        results.push(await call("save_issue_document", { title: "WT-12 plan", content: "# Plan v2", id: "doc1" }));
        yield result();
      },
    });
    // The branch has no work: no commits ahead of its base and no uncommitted changes.
    github.ahead.mockResolvedValue(0);
    await runner.claim();
    await runner.idle();
    expect(results).toEqual([
      expect.not.objectContaining({ isError: true }),
      expect.not.objectContaining({ isError: true }),
    ]);
    expect(linear.saveDocument.mock.calls).toEqual([
      [{ issue: "WT-12", title: "WT-12 plan", content: "# Plan" }],
      [{ issue: "WT-12", title: "WT-12 plan", content: "# Plan v2", id: "doc1" }],
    ]);
    expect(await fake.runs.documents("run1")).toEqual([
      expect.objectContaining({ documentId: "doc1", issue: "WT-12", action: "created" }),
    ]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([
      ["WT-12", "In Progress"],
      ["WT-12", "In Review"],
    ]);
    // No PR, so no handoff run.
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("fail a dev run that saved a document and opened no PR when its branch has commits ahead of its base", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(2);
    await runner.claim();
    await runner.idle();
    expect(github.ahead).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", base: "main" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("fail a dev run that saved a document and opened no PR when its worktree has uncommitted changes", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    github.uncommitted.mockResolvedValue(["src/a.ts"]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("fail a dev run that saved a document and opened no PR when the runner cannot read its branch", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockRejectedValue(new Error("git rev-list failed"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining("could not read the branch of the run: git rev-list failed"), runner: RUNNER_ID, commits: null },
    ]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("fail a dev run that saved a document and opened no PR when git gives no count of the commits ahead", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(NaN);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining("could not read the branch of the run: git gave no count"), runner: RUNNER_ID, commits: null },
    ]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("read no git state of a dev run that ends with no PR and no document", async () => {
    const { runner, github, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(github.uncommitted).not.toHaveBeenCalled();
    expect(github.ahead).not.toHaveBeenCalled();
  });

  it("record created for a document that an earlier turn of the run created and could not record", async () => {
    let turns = 0;
    const { fake, runner, stored } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        turns += 1;
        if (turns === 1) {
          await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
          await call("ask_question", {
            question: "Plan or PR?",
            options: [
              { key: "a", label: "Plan" },
              { key: "b", label: "PR" },
            ],
            recommendation: "a",
          });
        } else {
          await call("save_issue_document", { title: "WT-12 plan", content: "# Plan", id: "doc1" });
        }
        yield result();
      },
    });
    fake.runs.putDocument.mockRejectedValueOnce(new ApiRequestError(503, null));
    await runner.claim();
    await runner.idle();
    expect(await fake.runs.documents("run1")).toEqual([]);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", branch: "greg/wt-12", worktree: "/wt" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(turns).toBe(2);
    expect(await fake.runs.documents("run1")).toEqual([expect.objectContaining({ documentId: "doc1", action: "created" })]);
  });

  it("fail a dev run whose write to a document of another issue failed, and change nothing", async () => {
    let res: unknown;
    const { fake, runner, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = await call("save_issue_document", { title: "T", content: "C", id: "doc9" });
        yield result();
      },
    });
    linear.saveDocument.mockRejectedValueOnce(new Error("The document doc9 is not a document of WT-12."));
    await runner.claim();
    await runner.idle();
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not a document of WT-12") }] });
    expect(fake.runs.putDocument).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "In Progress"]]);
  });

  it("fail a dev run with the error of a failed open_pr call, also when it saved a document", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.uncommitted.mockResolvedValueOnce(["src/a.ts"]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining("uncommitted changes: src/a.ts"), runner: RUNNER_ID, commits: null },
    ]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "In Progress"]]);
  });

  it("fail a dev run with no PR when the runner cannot read the documents of the run after its tries", async () => {
    shortPostWaits();
    const { fake, runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.documents.mockRejectedValue(new ApiRequestError(503, null));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.documents).toHaveBeenCalledTimes(3);
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining("could not read the documents of the run: HTTP 503"), runner: RUNNER_ID, commits: null },
    ]);
  });

  it("end a dev run done with its document when the first read of the documents gets no answer", async () => {
    shortPostWaits();
    const { fake, runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.documents.mockRejectedValueOnce(new ApiRequestError(503, null));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.documents).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([
      ["WT-12", "In Progress"],
      ["WT-12", "In Review"],
    ]);
  });

  it("end a dev run done with its document when the move to In Review fails", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    linear.setStatus.mockImplementation(async (_key: string, status: string) => {
      if (status === "In Review") throw new Error("Linear 500");
      return "2026-10-23T10:00:00.000Z";
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("give a dev run save_issue_document and a gate that names it for a Linear write", async () => {
    const { runner, calls } = setup();
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).toContain("mcp__watchtower__save_issue_document");
    const gate = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const input = { hook_event_name: "PreToolUse", tool_name: "mcp__linear__save_document", tool_input: {} } as never;
    const out = (await gate(input, "t1", { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecisionReason?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("save_issue_document");
  });

  it("fail the run with the error of the last open_pr call", async () => {
    const { runner, github, linear, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("end done when open_pr fails and a later open_pr call opens the PR", async () => {
    const { runner, github, runUpdates } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fail the run with the push error when a later open_pr call fails after the first one opened the PR", async () => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    const { fake, runner, github, runUpdates, stored } = setup({
      handoffAfterDev: "auto",
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl }));
    // The watch holds the PR of the run: a done run would queue a handoff run.
    fake.watches.get.mockImplementation(async (id: string) =>
      watchWithRuns({
        id,
        prUrl,
        prOpenedAt: run().createdAt,
        runs: [run({ kind: "dev", status: "done", prUrl })],
      }),
    );
    github.push.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.claim();
    await runner.idle();
    expect(github.push).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("end done when the agent hands back after a failed open_pr on a run with a PR", async () => {
    const { fake, runner, github, runUpdates, stored } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl: "https://github.com/buzdyk/watchtower/pull/9" }));
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
  });

  it("end done when a later open_pr pushes to the PR of the run and the read of the watch fails", async () => {
    let second = false;
    const { fake, runner, github, runUpdates, stored } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        second = true;
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        second = false;
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl: "https://github.com/buzdyk/watchtower/pull/9" }));
    fake.watches.get.mockImplementation(async (id: string) => {
      if (second) throw new Error("api 503");
      return watchWithRuns({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(github.push).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end done when a later open_pr pushes to the branch of the run's PR and gh fails", async () => {
    const { fake, runner, github, runUpdates, stored } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl: "https://github.com/buzdyk/watchtower/pull/9" }));
    github.openDraftPr
      .mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/9", createdAt: null })
      .mockRejectedValueOnce(new Error("gh pr list failed: HTTP 502"));
    await runner.claim();
    await runner.idle();
    expect(github.push).toHaveBeenCalledTimes(2);
    expect(github.openDraftPr).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fail the run when open_pr opens a PR other than the PR of the run and the write to the watch fails", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl: "https://github.com/buzdyk/watchtower/pull/1" }));
    fake.watches.setPr.mockRejectedValueOnce(new Error("HTTP 503"));
    await runner.claim();
    await runner.idle();
    const error = "The PR https://github.com/buzdyk/watchtower/pull/9 is open. HTTP 503";
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
  });

  it("fail a chat turn on a done run with a PR when its open_pr push fails", async () => {
    const { fake, runner, github, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({
        kind: "dev",
        status: "done",
        branch: "greg/wt-12",
        worktree: "/wt",
        prUrl: "https://github.com/buzdyk/watchtower/pull/9",
      }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Rename the table." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.poll();
    await runner.idle();
    expect(github.push).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
  });

  it("end done when the PR opens and the move to In Review fails", async () => {
    const { runner, linear, runUpdates } = setup();
    linear.setStatus.mockResolvedValueOnce("2026-10-22T09:00:00.000Z").mockRejectedValueOnce(new Error("Linear 500"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end done after a resume when an earlier turn opened the PR", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", branch: "greg/wt-12", worktree: "/wt", prUrl: "https://github.com/buzdyk/watchtower/pull/9" }),
    );
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("fail the run with the read error when the run cannot be read at the end", async () => {
    const { fake, runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockRejectedValueOnce(new Error("HTTP 503"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: "The agent ended, and the runner could not read the PR of the run: HTTP 503", runner: RUNNER_ID, commits: null },
    ]);
  });

  it("end done on a chat turn that does not call open_pr, so a run that handed back stays done", async () => {
    const { fake, runner, runUpdates, stored, calls } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did you hand it back?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    // Only the read of the kind of the run in the poll, and the read of the run to resume. No read of its PR.
    expect(fake.runs.get).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(calls[0]!.options.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  });

  // The agent has no GitHub token (ADR 0012), so the runner fetches origin before each resume of a dev run.
  it("fetch origin in the worktree before the turn of a resumed dev run", async () => {
    const { fake, runner, github, calls, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Merge origin/main, then go on." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1", reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/wt", signal: expect.any(AbortSignal) }]]);
    // The fetch ends before the turn starts: the ack of the wakeup is at the start of the turn.
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    expect(calls).toHaveLength(1);
  });

  it("start the turn of a resumed dev run when the fetch of origin fails, and log the error", async () => {
    const log = vi.fn();
    const { fake, runner, github, calls, stored } = setup({
      log,
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: fatal: unable to access"));
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      "run run1: git fetch origin failed: git fetch failed: fatal: unable to access. The turn starts on the refs that it has.",
    );
  });

  it("not fetch origin for a resumed dev run when the runner stops before the fetch", async () => {
    const { fake, runner, github, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    let stopping: Promise<void> | undefined;
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const patch = input as Partial<Run>;
      if (patch.status === "running" && !stopping) stopping = runner.stop();
      return stored({ kind: "dev", worktree: "/wt", ...patch });
    });
    await runner.poll();
    await runner.idle();
    await stopping;
    expect(stopping).toBeDefined();
    expect(github.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a chat", { kind: "chat" as const, issue: null, worktree: null }],
    ["a scoping run", { kind: "scoping" as const, worktree: null }],
  ])("not fetch origin before the turn of %s", async (_name, over) => {
    const { fake, runner, github, calls, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ status: "done", ...over }));
    // A chat run reads the messages of its chat, another run the messages of its watch.
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    fake.chats.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(github.fetch).not.toHaveBeenCalled();
  });

  it("leave a failed run failed, with its earlier error, after a chat turn that opens no PR", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates()[0]).toEqual([
      "run1",
      { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: { status: "failed", error: "The agent ended without a PR." } },
    ]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed run failed, with its earlier error, after a chat turn that fails, and tell the user in the messages and the log", async () => {
    const logs: string[] = [];
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      env: { LINEAR_TOKEN: "lin_api_secret" },
      log: (line) => logs.push(line),
      script: async function* () {
        yield init("sdk-1");
        throw new Error("overloaded lin_api_secret.");
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded [redacted].", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(logs).toEqual(["turn of run run1: Error: overloaded [redacted]. The run stays failed with its earlier error."]);
  });

  it("leave a failed run failed, with its earlier error, after the restart turn of its chat turn fails, and tell the user", async () => {
    const logs: string[] = [];
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      log: (line) => logs.push(line),
      script: async function* () {
        yield init("sdk-1");
        throw new Error("overloaded");
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({
        kind: "dev",
        status: "interrupted",
        chatBefore: { status: "failed", error: "The agent ended without a PR." },
        branch: "greg/wt-12",
        worktree: "/wt",
      }),
    );
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(logs).toEqual(["turn of run run1: Error: overloaded. The run stays failed with its earlier error."]);
  });

  // The agent replied before the error, so the note does not say that it could not reply.
  it("leave a failed run failed after a chat turn that replies and then fails, and say that the turn failed", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      env: { LINEAR_TOKEN: "lin_api_secret" },
      script: async function* () {
        yield init("sdk-1");
        yield assistant([{ type: "text", text: "Because X." }]);
        throw new Error("overloaded lin_api_secret.");
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: "Because X.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "The turn of the agent failed: Error: overloaded [redacted].", note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  it("leave a failed run waiting after a chat turn that asks", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("ask_question", {
          question: "Push again?",
          options: [
            { key: "a", label: "Yes" },
            { key: "b", label: "No" },
          ],
          recommendation: "a",
        });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1" }));
    // The runner sets the run waiting after the turn of the question.
    expect(runUpdates()).toEqual([
      [
        "run1",
        { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: { status: "failed", error: "The agent ended without a PR." } },
      ],
      ["run1", { cwd: "/wt" }],
      ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
    ]);
    expect(fake.runs.addMessage).not.toHaveBeenCalledWith("run1", expect.objectContaining({ text: expect.stringMatching(/could not reply/) }));
  });

  it("end a failed run done after a chat turn that opens the PR", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Open the PR." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end a failed run done after a chat turn that saves a document, and move the issue to In Review (ADR 0028)", async () => {
    let res: unknown;
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(res).toEqual(expect.not.objectContaining({ isError: true }));
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "In Review"]]);
    // No PR, so no handoff run.
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("leave a failed run failed after a chat turn that saves a document when its branch has commits ahead of its base", async () => {
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(2);
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
    // The user sees in the messages that the run stays failed, and why.
    expect(fake.runs.addMessage).toHaveBeenCalledWith(
      "run1",
      { text: expect.stringContaining("The agent ended without a PR"), note: true },
      { timeoutMs: POST_TIMEOUT_MS },
    );
  });

  it("leave a failed run failed, with its earlier error, after a chat turn that saves a document when the run has a PR", async () => {
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(3);
    fake.runs.get.mockResolvedValue(
      stored({
        kind: "dev",
        status: "failed",
        error: "push failed",
        prUrl: "https://github.com/o/r/pull/7",
        branch: "greg/wt-12",
        worktree: "/wt",
      }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "push failed", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // Only the read after the save fails. A later read that succeeds must not end the run with a PR done.
  it("leave a failed run failed after a chat turn that saves a document when the run has a PR and the read of the PR fails once", async () => {
    let fake!: ReturnType<typeof setup>["fake"];
    const s = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        fake.runs.get.mockRejectedValueOnce(new Error("api down"));
        yield result();
      },
    });
    fake = s.fake;
    s.github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      s.stored({
        kind: "dev",
        status: "failed",
        error: "push failed",
        prUrl: "https://github.com/o/r/pull/7",
        branch: "greg/wt-12",
        worktree: "/wt",
      }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await s.runner.poll();
    await s.runner.idle();
    const error = "The agent ended, and the runner could not read the PR of the run: api down";
    expect(s.runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([["run1", { text: `The agent could not reply: ${error}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    expect(s.linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("fail the run with the error of a chat turn that saves a document and then fails, and tell the user in the messages", async () => {
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        throw new Error("overloaded");
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "Error: overloaded", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("fail a failed run after a chat turn that saves a document when the runner cannot read the PR of the run", async () => {
    let fake!: ReturnType<typeof setup>["fake"];
    const s = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        fake.runs.get.mockRejectedValue(new Error("api down"));
        yield result();
      },
    });
    fake = s.fake;
    s.github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      s.stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await s.runner.poll();
    await s.runner.idle();
    const error = "The agent ended, and the runner could not read the PR of the run: api down";
    expect(s.runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: `The agent could not reply: ${error}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(s.linear.setStatus).not.toHaveBeenCalled();
  });

  it("leave a done dev run done, with its issue status, after a chat turn that saves a document", async () => {
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan v2", id: "doc1" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Update the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("count the commits of a failed dev run with a document against the base of the run when origin has it", async () => {
    const { fake, runner, github, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    github.remoteBranches.mockResolvedValue(["main", "greg/wt-11"]);
    fake.runs.get.mockResolvedValue(
      stored({
        kind: "dev",
        status: "failed",
        error: "The agent ended without a PR.",
        branch: "greg/wt-12",
        base: "greg/wt-11",
        worktree: "/wt",
      }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(github.ahead).toHaveBeenCalledWith(expect.objectContaining({ base: "greg/wt-11" }));
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed run failed, with its earlier error, after a chat turn whose save Linear refuses", async () => {
    let res: unknown;
    const { fake, runner, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = await call("save_issue_document", { title: "T", content: "C", id: "doc9" });
        yield result();
      },
    });
    linear.saveDocument.mockRejectedValueOnce(new Error("The document doc9 is not a document of WT-12."));
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The turn of the agent failed: overloaded.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Update the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not a document of WT-12") }] });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The turn of the agent failed: overloaded.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("leave a failed run failed, with its earlier error, after a chat turn whose save the api does not record", async () => {
    const { fake, runner, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
    });
    fake.runs.putDocument.mockRejectedValueOnce(new ApiRequestError(503, null));
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The turn of the agent failed: overloaded.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The turn of the agent failed: overloaded.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("fail the run on a chat turn whose open_pr fails", async () => {
    const { fake, runner, github, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "failed", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Open the PR." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
  });

  it("fail a failed run on a chat turn whose open_pr fails, and tell the user in the messages", async () => {
    const logs: string[] = [];
    const { fake, runner, github, runUpdates, stored } = setup({
      queue: [],
      log: (line) => logs.push(line),
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Open the PR." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    const error = "The branch has no commits ahead of origin/main. Commit the change, then call open_pr again.";
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `The agent could not reply: ${error.replace(/\.$/, "")}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(logs).toEqual([`turn of run run1: ${error.replace(/\.$/, "")}. The run stays failed.`]);
  });

  it("post the open_pr error once in the messages after a chat turn on a failed run that saves a document and whose open_pr fails", async () => {
    const { fake, runner, github, linear, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        yield result();
      },
    });
    github.ahead.mockResolvedValue(0);
    fake.runs.get.mockResolvedValue(
      stored({ kind: "dev", status: "failed", error: "The agent ended without a PR.", branch: "greg/wt-12", worktree: "/wt" }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Write the plan." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    const error = "The branch has no commits ahead of origin/main. Commit the change, then call open_pr again.";
    expect(linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `The agent could not reply: ${error.replace(/\.$/, "")}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("get the issue tools again after a restart, from the run", async () => {
    const { fake, runner, calls, stored } = setup({ queue: [] });
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "dev", branch: "greg/wt-12", worktree: "/wt" });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__hand_back");
    expect(calls[0]!.options.cwd).toBe("/wt");
    // Only the heartbeat check of the poll lists runs. The tools do not come from a list of runs.
    expect(fake.runs.list.mock.calls).toEqual([[{ status: "running", team: "WT" }]]);
  });
});

describe("the usage of the queries of a turn", () => {
  const usage = { "claude-opus-5-5": modelUsage({ costUSD: 0.5, costBasis: undefined }) };
  // The done script, with the usage on its result.
  const doneWith = (over: Record<string, unknown>): Script =>
    async function* ({ call }) {
      yield init("sdk-1");
      await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      yield result(over);
    };
  const opus = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 3000, cacheCreationInputTokens: 400, costUsd: 0.5, costBasis: "list" };

  it("posts the modelUsage of the result with the session of the result and the source turn", async () => {
    const { fake, runner, runUpdates } = setup({
      script: doneWith({ modelUsage: usage, session_id: "sdk-result" }),
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage.mock.calls).toEqual([
      ["run1", { key: expect.any(String), sessionId: "sdk-result", source: "turn", models: { "claude-opus-5-5": opus }, at: expect.any(String) }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("posts the modelUsage of an error result, and the run fails as before", async () => {
    const { fake, runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_max_turns", modelUsage: usage });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addUsage.mock.calls[0]![1]).toMatchObject({ source: "turn" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "error_max_turns", runner: RUNNER_ID, commits: null }]);
  });

  it("posts nothing for a query that ends with no result message", async () => {
    const { fake, runner } = setup({
      script: async function* () {
        yield init("sdk-1");
        throw new Error("the Claude Code process exited");
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("posts nothing for an empty modelUsage", async () => {
    const { fake, runner } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ modelUsage: {} });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addUsage).not.toHaveBeenCalled();
  });

  it("logs a failed post, and the run gets its status as before", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates } = setup({
      log: (l) => lines.push(l),
      script: doneWith({ modelUsage: usage }),
    });
    fake.runs.addUsage.mockRejectedValueOnce(new ApiRequestError(400, null));
    await runner.claim();
    await runner.idle();
    expect(lines.filter((l) => l.startsWith("usage run1: "))).toHaveLength(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("gives the run its status after the usage post", async () => {
    const posted = deferred();
    const { fake, runner } = setup({
      script: doneWith({ modelUsage: usage }),
    });
    fake.runs.addUsage.mockImplementationOnce(async () => {
      await posted.promise;
      return { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400, costUsd: 0.5, queries: 1 };
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.addUsage).toHaveBeenCalled());
    await settled();
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: "done" }));
    posted.resolve();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
  });
});

describe("handoff runs that the runner queues", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const at = run().createdAt;
  const later = new Date(Date.parse(at) + 60_000).toISOString();
  const earlier = new Date(Date.parse(at) - 60_000).toISOString();
  // The watch as the API gives it after the dev run: the run and the watch hold the PR that open_pr opened.
  const afterDev = (fake: ReturnType<typeof setup>["fake"], runs: Run[] = []) =>
    fake.watches.get.mockImplementation(async (id: string) =>
      watchWithRuns({
        id,
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl }), ...runs],
      }),
    );
  const queued = (fake: ReturnType<typeof setup>["fake"]) => fake.runs.create.mock.calls.filter(([i]) => i.kind === "handoff");
  // A merge run after the dev run: the claim gives it, and the watch lists it with the status of its end.
  const mergeRun = (over: Partial<Run> = {}) => run({ id: "run2", kind: "merge", ...over });
  const mergeEnded = (over: Partial<Run> = {}) => mergeRun({ status: "done", createdAt: later, updatedAt: later, ...over });

  it("queue a handoff run on the watch after a dev run ends done with a PR, which runs in the worktree and on the branch of the issue", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, calls } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    // The done of the dev run comes before the queue: the API refuses a run while another run is active.
    expect(fake.runs.update.mock.invocationCallOrder.at(-1)!).toBeLessThan(fake.runs.create.mock.invocationCallOrder[0]!);
    expect(lines).toContain(`run run9: queued a handoff of ${prUrl} after run run1`);

    // The runner claims the queued run as any handoff run.
    fake.runs.claim.mockResolvedValueOnce(run({ id: "run9", kind: "handoff" }));
    await runner.claim();
    await runner.idle();
    expect(calls[1]!.prompt).toBe(SAFE_PROMPT);
    expect(calls[1]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(runUpdates()).toContainEqual(["run9", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }]);
  });

  it("runs a handoff on the branch of the dev run of the watch when Linear gives a new branch name after a new title (WT-659)", async () => {
    const devBranch = "greg/wt-12-store-the-runs-of-a-watch";
    const { fake, github, runUpdates, runner } = setup({ queue: [run({ id: "run9", kind: "handoff" })] });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ id: "w1", runs: [run({ id: "run1", kind: "dev", status: "done", branch: devBranch })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(github.findOpenPr.mock.calls.map(([input]) => input.branch)).toEqual([devBranch]);
    expect(runUpdates()).toContainEqual(["run9", { worktree: "/repo/.worktrees/wt-12", branch: devBranch, cwd: "/repo/.worktrees/wt-12" }]);
  });

  it("queue a handoff run when the write of the PR to the run fails after the watch holds it", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    // The watch holds the PR. The run has no PR: the write failed.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl: null })] }),
    );
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { prUrl?: string }).prUrl) throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue a handoff run on the PR of the turn when the write to a run with an earlier PR fails", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    // The run keeps its earlier PR: the write of the new PR failed. The watch holds the new PR.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl: "https://github.com/buzdyk/watchtower/pull/1" })],
      }),
    );
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { prUrl?: string }).prUrl) throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue the handoff run after a merge run that ends done, when the queue after the dev run got 409 (WT-590)", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, linear } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    // The merge check queued a merge run before the queue of the handoff run.
    fake.runs.create.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toHaveLength(1);

    afterDev(fake, [mergeEnded()]);
    linear.getIssue.mockResolvedValue(issue({ status: "In Review" }));
    fake.runs.claim.mockResolvedValueOnce(mergeRun());
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }], [{ watchId: "w1", kind: "handoff" }]]);
    // The done of the merge run comes before the queue.
    expect(fake.runs.update.mock.invocationCallOrder.at(-1)!).toBeLessThan(fake.runs.create.mock.invocationCallOrder.at(-1)!);
    expect(lines).toContain(`run run9: queued a handoff of ${prUrl} after run run2`);
  });

  it("queue no handoff run after a merge run that ends done when the handoff run handed back and no dev run ended done after it (WT-193)", async () => {
    // The issue left Scoping with no new dev run.
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [
      run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: later, updatedAt: later }),
      mergeEnded({ id: "run3" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue the handoff run after a merge run that ends done when a dev run ended done after the hand back (WT-193)", async () => {
    // The queue after the second dev run got 409, as in WT-590.
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run4" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [
      run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: later, updatedAt: later }),
      run({ id: "run3", kind: "dev", status: "done", prUrl, createdAt: later, updatedAt: later }),
      mergeEnded({ id: "run4" }),
    ]);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run4", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  // The queue table of WT-715: a handoff run of the PR in each state, after a dev run and after a merge run. Each row
  // lists the handoff run before the merge run, so a done one reviewed an older head.
  it.each([
    ["no handoff run", true, true, null],
    ["a queued handoff run", false, false, { status: "queued" }],
    ["a running handoff run", false, false, { status: "running" }],
    ["a waiting handoff run", false, false, { status: "waiting" }],
    ["a handoff run that ended done before the merge run", false, true, { status: "done" }],
    ["a handoff run that failed before the merge run", true, true, { status: "failed" }],
    ["a handoff run that handed back, and no later dev run ended done", true, false, { status: "done", handedBack: true }],
  ] as const)("queue table (WT-715): with %s, queue after a dev run %s, after a merge run %s", async (_what, afterDevRun, afterMergeRun, handoff) => {
    const handoffs = handoff ? [run({ id: "run2", kind: "handoff", createdAt: later, updatedAt: later, ...handoff })] : [];
    for (const [ended, queues] of [["dev", afterDevRun], ["merge", afterMergeRun]] as const) {
      const ran = ended === "dev" ? run({ kind: "dev" }) : mergeRun({ id: "run3" });
      const found = issue({ status: ended === "dev" ? "In Progress" : "In Review" });
      const { fake, runner, runUpdates } = setup({ queue: [ran], found });
      afterDev(fake, ended === "dev" ? handoffs : [...handoffs, mergeEnded({ id: "run3" })]);
      fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual([ran.id, { status: "done", runner: RUNNER_ID, commits: null }]);
      expect([ended, queued(fake)]).toEqual([ended, queues ? [[{ watchId: "w1", kind: "handoff" }]] : []]);
    }
  });

  it("queue no handoff run after a merge run that ends done when a handoff run ended done after the merge run", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [
      mergeEnded({ id: "run3" }),
      run({ id: "run4", kind: "handoff", status: "done", createdAt: later, updatedAt: later }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  // The newest round of the PR covers COVERS, and the merge run pushed MERGED (#510 B1).
  const COVERS = "c".repeat(40);
  const MERGED = "d".repeat(40);
  const roundAt = (fake: ReturnType<typeof setup>["fake"], github: ReturnType<typeof setup>["github"], own: string[] | null) => {
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: COVERS }]);
    github.head.mockResolvedValue(MERGED);
    github.ownCommits.mockResolvedValue(own);
  };

  it("queue no handoff run after a merge run that ends done with a clean merge of the base: no commit has changes of its own after the round", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    afterDev(fake, [run({ id: "run4", kind: "handoff", status: "done", updatedAt: at }), mergeEnded({ id: "run3" })]);
    roundAt(fake, github, []);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
    // The test of the merge verdict, in the worktree of the merge run, from the head of the round to the pushed head.
    expect(fake.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/watchtower", pr: 9 });
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", ref: "origin/greg/wt-12-store-the-runs" });
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: COVERS, to: MERGED, base: "main" });
    expect(lines).toContain("queue a handoff after run run3: no handoff: no commit with changes of its own after ccccccc, the head of the newest round");
  });

  it("queue a handoff run after a merge run that ends done with a conflict fix: a commit has changes of its own after the round", async () => {
    const { fake, runner, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [run({ id: "run4", kind: "handoff", status: "done", updatedAt: at }), mergeEnded({ id: "run3" })]);
    roundAt(fake, github, [MERGED]);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue a handoff run after a merge run that ends done when git cannot read the commits after the round", async () => {
    const { fake, runner, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [mergeEnded({ id: "run3" })]);
    roundAt(fake, github, null);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue a handoff run when a turn ends done on a merge run after a later merge run ended done: a done handoff run before the later merge run does not count", async () => {
    // Merge run run3 ended done, then handoff run run4, then merge run run5. The queue after run5 failed. A chat turn
    // then ends done on run3: run4 reviewed a head before run5, so no round covers the head.
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [
      mergeEnded({ id: "run3" }),
      run({ id: "run4", kind: "handoff", status: "done", createdAt: later, updatedAt: later }),
      mergeEnded({ id: "run5" }),
    ]);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue no handoff run after a merge run that ends done when the dev run of the PR failed", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Progress" }) });
    // A later dev run on the same PR failed.
    afterDev(fake, [
      run({ id: "run2", kind: "dev", status: "failed", prUrl, createdAt: later, updatedAt: later }),
      mergeEnded({ id: "run3" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that ends done when the last dev run ended done with another PR", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
    // The user linked the PR of the watch after the dev run, which opened pull/8.
    fake.watches.get.mockImplementation(async (id: string) =>
      watchWithRuns({
        id,
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl: "https://github.com/buzdyk/watchtower/pull/8" }), mergeEnded()],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that ends done when the last dev run ended done with no PR", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Progress" }) });
    // A later dev run handed back with no open_pr, and the user then moved the issue out of Scoping.
    afterDev(fake, [
      run({ id: "run2", kind: "dev", status: "done", prUrl: null, createdAt: later, updatedAt: later }),
      mergeEnded({ id: "run3" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that ends done when the issue is in Scoping", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun()], found: issue({ status: "Scoping" }) });
    afterDev(fake, [mergeEnded()]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that ends done when GitHub has the PR closed or merged", async () => {
    for (const state of [
      { state: "CLOSED", mergedAt: null, base: "main", closedAt: later },
      { state: "MERGED", mergedAt: later, base: "main", closedAt: later },
    ] as const) {
      const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
      afterDev(fake, [mergeEnded()]);
      github.prState.mockResolvedValue(state);
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
      expect(queued(fake)).toEqual([]);
    }
  });

  it("queue no handoff run after a merge run that ends done when GitHub does not give the state of the PR", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    afterDev(fake, [mergeEnded()]);
    github.prState.mockRejectedValue(new Error("gh pr failed: HTTP 502"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
    expect(lines).toContain(`queue a handoff after run run2: the state of ${prUrl}: gh pr failed: HTTP 502`);
  });

  it("queue no handoff run after a merge run that ends done with handoffAfterDev manual, or after its PR merged", async () => {
    for (const [handoffAfterDev, prMergedAt] of [["manual", null], ["auto", later]] as const) {
      const { fake, runner, runUpdates } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), handoffAfterDev });
      fake.watches.get.mockResolvedValue(
        watchWithRuns({
          prUrl,
          prOpenedAt: at,
          prMergedAt,
          runs: [run({ kind: "dev", status: "done", prUrl }), mergeEnded()],
        }),
      );
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(queued(fake)).toEqual([]);
    }
  });

  it("queue no handoff run after a merge run that fails", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [mergeRun()],
      found: issue({ status: "In Review" }),
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_during_execution", is_error: true });
      },
    });
    afterDev(fake, [mergeEnded({ status: "failed" })]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", expect.objectContaining({ status: "failed" })]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run when the done of the dev run fails", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // The client throws UnreadableRunError and UnreadableBodyError only on a 2xx: the api stored the done (WT-840). A run
  // that does not parse is, for example, a run with a field value that a newer release of the api added.
  const unparsable = (over: Partial<Run> = {}) => ({ ...run({ kind: "dev", status: "done", prUrl, ...over }), chatBefore: { status: "parked", error: null } });
  const unreadableRun = (raw: { id: string }) => new UnreadableRunError(raw.id, raw, Run.safeParse(raw).error!);
  // The watch as the real client reads it when runs do not parse: each such run is in unreadable, not in watch.runs.
  const readWith = (fake: ReturnType<typeof setup>["fake"], runs: Run[], unreadable: UnreadableRunError[]) =>
    fake.watches.getReadable.mockImplementation(async (id: string) => ({
      watch: watchWithRuns({ id, prUrl, prOpenedAt: at, runs }),
      unreadable,
    }));

  it.each([
    ["UnreadableRunError", () => unreadableRun(unparsable())],
    ["UnreadableBodyError", () => new UnreadableBodyError(200, new SyntaxError("Unterminated string in JSON at position 25"))],
  ])("queue a handoff run when the done of the dev run throws %s: the api stored the done (WT-840)", async (name, unreadable) => {
    const lines: string[] = [];
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    // The done run does not parse in the reply of the write, so it does not parse in the watch either.
    if (name === "UnreadableRunError") readWith(fake, [], [unreadable() as UnreadableRunError]);
    else afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    const ends = lines.filter((l) => l.startsWith("end run run1"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).not.toContain("\n");
    expect(ends[0]).toContain("the api stored the end, and the reply is not readable");
    expect(ends[0]).toContain(name === "UnreadableRunError" ? "The run run1 does not parse: chatBefore.status: Invalid option" : "The API answered 200");
  });

  it("queue a handoff run when the done of the merge run throws UnreadableRunError: the api stored the done (WT-840)", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    // The PR of a merge run is the PR of the watch. The merge run is in unreadable, and the done dev run is in watch.runs.
    const unreadable = () => unreadableRun(unparsable({ id: "run2", kind: "merge", prUrl: null, createdAt: later, updatedAt: later }));
    readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadable()]);
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    const ends = lines.filter((l) => l.startsWith("end run run2"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toContain("the api stored the end, and the reply is not readable");
  });

  it("queue a handoff run when the done of the merge run throws UnreadableRunError and a done handoff run comes after a done merge run in the list: the place of the merge run is not known (WT-840)", async () => {
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
    // The merge run run2 is in unreadable. The done handoff run run4 has a later createdAt than run2, but it ended before
    // run2 and after run3. run3 is an older done merge run, created before run2: when the runner takes it as the last
    // done merge run, the handoff run counts, and no handoff run is queued.
    const unreadable = () => unreadableRun(unparsable({ id: "run2", kind: "merge", prUrl: null, createdAt: later, updatedAt: later }));
    const before = new Date(Date.parse(later) - 30_000).toISOString();
    const lastly = new Date(Date.parse(later) + 60_000).toISOString();
    readWith(
      fake,
      [
        run({ kind: "dev", status: "done", prUrl }),
        mergeEnded({ id: "run3", createdAt: before, updatedAt: before }),
        run({ id: "run4", kind: "handoff", status: "done", createdAt: lastly, updatedAt: lastly }),
      ],
      [unreadable()],
    );
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it.each([
    ["handoff", { kind: "handoff" }],
    ["dev", { kind: "dev" }],
    ["no kind", { kind: undefined }],
  ])("queue no handoff run when another run of the watch of %s does not parse, and log one line (WT-840)", async (_what, over) => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    // run1 is done with the PR. run5 can be a dev run or a handoff run of the PR: the runner does not know the state.
    readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadableRun(unparsable({ id: "run5", createdAt: later, updatedAt: later, ...over } as Partial<Run>))]);
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    const line = lines.filter((l) => l.startsWith("queue a handoff after run run1"));
    expect(line).toHaveLength(1);
    expect(line[0]).toMatch(/^queue a handoff after run run1: no handoff: The run run5 does not parse: /);
    expect(line[0]).toContain("chatBefore.status: Invalid option");
  });

  it.each([["review"], ["deploy"]])(
    "queue a handoff run when another run of the watch of the kind %s does not parse: it does not change the decision (WT-840)",
    async (kind) => {
      const lines: string[] = [];
      const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
      // run1 is done with the PR. run5 is not a dev run or a handoff run, also when its kind is not known.
      readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadableRun(unparsable({ id: "run5", kind, createdAt: later, updatedAt: later } as Partial<Run>))]);
      fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
      await runner.claim();
      await runner.idle();
      expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
      expect(lines.filter((l) => l.includes("no handoff"))).toEqual([]);
    },
  );

  it("queue no handoff run when the done dev run does not parse and the turn gave no PR, and log one line (WT-840)", async () => {
    const lines: string[] = [];
    // The turn saves a document, opens no PR and ends done. The PR of the watch can be of an earlier dev run.
    const { fake, runner, github } = setup({
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_issue_document", { title: "WT-12 plan", content: "# Plan" });
        yield result();
      },
      queue: [run({ kind: "dev" })],
      log: (l) => lines.push(l),
    });
    github.ahead.mockResolvedValue(0);
    readWith(fake, [], [unreadableRun(unparsable({ prUrl: null }))]);
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("queue a handoff after run run1"))).toEqual([
      "queue a handoff after run run1: no handoff: the run does not parse, and no PR is known",
    ]);
  });

  it("queue no handoff run when the done of the dev run gets the 409 of a user stop: the run ends failed", async () => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw new ApiRequestError(409, { error: RUN_IS_STOPPED });
      return run({ id });
    });
    const cwd = "/repo/.worktrees/wt-12";
    const outcome = await runner.startRun(run({ kind: "dev" }), { kind: "dev", prompt: "Work WT-12.", cwd, branch: "greg/wt-12-store-the-runs", worktree: cwd });
    expect(outcome).toBe("failed");
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("end run run1"))).toEqual([]);
  });

  it.each([
    ["a 404", () => new ApiRequestError(404, { error: "run run1 not found" })],
    ["a 503", () => new ApiRequestError(503, { error: "unavailable" })],
    ["a timeout", () => new ApiTimeoutError(10_000)],
    ["a network error", () => new TypeError("fetch failed")],
  ])("queue no handoff run when the done of the dev run gets %s, and log one line", async (_what, failure) => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw failure();
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("end run run1"))).toHaveLength(1);
  });

  it("queue no handoff run with handoffAfterDev manual", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], handoffAfterDev: "manual" });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // ADR 0036: the end of the next turn reads handoff_after_dev of the store.
  it("uses a new handoff_after_dev of the store at the end of the next dev run", async () => {
    const store = await storeSettings({ handoffAfterDev: "manual" });
    const { fake, runner } = setup({ queue: [run({ id: "run1", kind: "dev" })], settings: store.settings });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
    await store.write({ handoffAfterDev: "auto" });
    fake.runs.claim.mockResolvedValueOnce(run({ id: "run3", kind: "dev" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toHaveLength(1);
    expect(store.lines).toEqual(["settings: store v2, 1 value changed", "settings: handoff_after_dev: auto (store v2)"]);
  });

  it("queue no handoff run after a dev run that fails", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    afterDev(fake);
    fake.runs.get.mockResolvedValue(run({ prUrl: null }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that waits for an answer", async () => {
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("ask_question", {
          question: "SQLite or Postgres?",
          options: [
            { key: "a", label: "SQLite" },
            { key: "b", label: "Postgres" },
          ],
          recommendation: "a",
        });
        yield result();
      },
    });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(fake.questions.create).toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that the stop interrupts", async () => {
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        // Waits until the stop aborts the query.
        await new Promise((_, reject) =>
          options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      },
    });
    afterDev(fake);
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { prUrl }));
    await runner.stop();
    expect(fake.runs.interrupt).toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that hands back with no PR", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ runs: [run({ kind: "dev", status: "done" })] }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a hand back on a watch that has a PR", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl: null })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that opens a PR and then hands back", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("hand_back", { gap: "No store chosen." });
        yield result();
      },
    });
    // The watch and the run hold the PR that open_pr opened.
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run when the PR of the run is not the PR of the watch", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    // The user gave the watch another PR after the dev run opened its PR.
    const other = "https://github.com/buzdyk/watchtower/pull/8";
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl: other, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a handoff run after a dev run ends done on a watch whose handoff run handed back (WT-193)", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: later, updatedAt: later })]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue no second handoff run when a chat turn ends the dev run done again, in each status of the handoff run but failed", async () => {
    for (const status of ["queued", "running", "waiting", "interrupted", "done"] as const) {
      const { fake, runner, runUpdates, stored } = setup({
        queue: [],
        script: async function* () {
          yield init("sdk-1");
          yield result();
        },
      });
      afterDev(fake, [run({ id: "run2", kind: "handoff", status, createdAt: later, updatedAt: later })]);
      fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
      fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why SQLite?" })]);
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
      await runner.poll();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(fake.runs.create).not.toHaveBeenCalled();
    }
  });

  it("queue no handoff run when a chat turn ends done a dev run that handed back with a PR", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      found: issue({ status: "Scoping" }),
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    // An earlier turn opened the PR and then handed back: the issue is in Scoping. This turn calls no hand_back.
    afterDev(fake);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did you hand it back?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run when a chat turn ends the dev run done after its PR merged", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    // The watch has no handoff run, and stays open after the merge: the checks of Mark done failed.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, prMergedAt: later, runs: [run({ kind: "dev", status: "done", prUrl })] }),
    );
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why SQLite?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a handoff run when the only handoff run of the watch ended before its PR", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, updatedAt: earlier, statusAt: earlier })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  // A handoff run of an old PR that ended before the open of the new PR, then a later write to it, for example the
  // stack sweep or a clear of the cwd: its updatedAt is after the open, its statusAt is not (WT-896).
  it("queue a handoff run when the handoff run of an old PR ended done before the new PR and a later write moved its updatedAt", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, statusAt: earlier, updatedAt: later })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue no handoff run when a handoff run of the PR ended done at or after its open", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, statusAt: at, updatedAt: at })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
  });

  it.each([
    ["at or after its open", "queue no handoff run", false],
    ["before its open, and a later write moved its updatedAt", "queue a handoff run", true],
  ] as const)("after a merge run, a handoff run of the PR that handed back and ended %s: %s", async (_, __, queues) => {
    const { fake, runner } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    const statusAt = queues ? earlier : at;
    afterDev(fake, [
      run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: earlier, statusAt, updatedAt: later }),
      mergeEnded({ id: "run3" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual(queues ? [[{ watchId: "w1", kind: "handoff" }]] : []);
  });

  it.each(["queued", "running", "waiting", "interrupted"] as const)("queue no handoff run when a handoff run is %s, also from before the open of the PR", async (status) => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status, createdAt: earlier, statusAt: earlier, updatedAt: earlier })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
  });

  it("queue no second handoff run when a handoff run that started before prOpenedAt was active after it", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    // The handoff run started at t0 - 60s. The PR got its time at t0 - 59s, for example from the web form.
    // The dev run then gets the same PR from open_pr.
    const t0 = Date.parse(at);
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: iso(-59_000),
        runs: [
          run({ kind: "dev", status: "done", prUrl }),
          run({ id: "run0", kind: "handoff", status: "done", createdAt: iso(-60_000), updatedAt: iso(-30_000), statusAt: iso(-30_000) }),
        ],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no second handoff run when the handoff run that gave the watch its PR started after the PR opened on GitHub", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    // A user opened the PR at t0 - 1h. The handoff run started at t0 - 60s and gave the PR to the watch with
    // its GitHub open time. The dev run then gets the same PR from open_pr.
    const t0 = Date.parse(at);
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: iso(-3_600_000),
        runs: [
          run({ kind: "dev", status: "done", prUrl }),
          run({ id: "run0", kind: "handoff", status: "done", createdAt: iso(-60_000), updatedAt: iso(-30_000), statusAt: iso(-30_000) }),
        ],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a handoff run when a handoff run failed after the PR opened on GitHub and before the watch took the PR", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    // A user opened the PR at t0 - 1h and closed it. A handoff run failed at t0 - 30min. The user opened the PR
    // again, and a merge run gave the PR to the watch with its GitHub open time. The dev run then ends done.
    const t0 = Date.parse(at);
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: iso(-3_600_000),
        runs: [
          run({ kind: "dev", status: "done", prUrl }),
          run({ id: "run0", kind: "handoff", status: "failed", createdAt: iso(-1_900_000), updatedAt: iso(-1_800_000), statusAt: iso(-1_800_000) }),
        ],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("log one line when the API refuses the handoff run, and leave the dev run done", async () => {
    for (const refusal of ["the watch is done", "the watch already has a queued, running, waiting or interrupted run"]) {
      const lines: string[] = [];
      const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
      afterDev(fake);
      fake.runs.create.mockRejectedValueOnce(new ApiRequestError(409, { error: refusal }));
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
      expect(queued(fake)).toHaveLength(1);
      const handoffLines = lines.filter((l) => l.includes("handoff"));
      expect(handoffLines).toHaveLength(1);
      expect(handoffLines[0]).toContain(refusal);
    }
  });
});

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

  it("give a watch with no PR the open PR of the branch, and work on it", async () => {
    const { fake, runner, calls } = setup({ queue: [handoffRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
    expect(calls[0]!.prompt).toBe(SAFE_PROMPT);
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

  it("fail when the open PR of the branch is not the PR of the watch, and start no agent", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    withPr(fake);
    github.findOpenPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: `The open PR of greg/wt-12-store-the-runs changed from ${prUrl} to https://github.com/buzdyk/watchtower/pull/11.`,
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("work on the PR of the watch when the repo moved, on the URL that gh gives, and keep the URL of the watch", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({
      queue: [handoffRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("update_pr", { body: "## What\nNew body" });
        yield result();
      },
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
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("record_handoff_outcome", outcome);
        yield result();
      },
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

  it("fail when the branch has no open PR, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = setup({ queue: [handoffRun()], found: inReview });
    github.findOpenPr.mockResolvedValueOnce(null);
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: "greg/wt-12-store-the-runs has no open PR.", runner: RUNNER_ID }],
    ]);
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

  it("fail in a watch without an issue", async () => {
    const { runner, calls, runUpdates } = setup({ queue: [handoffRun({ issue: null, prompt: "Hand it off" })] });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "The handoff run has no issue.", runner: RUNNER_ID }]]);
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
      await call("ask_question", {
        question: "Fix SB1 here?",
        options: [
          { key: "a", label: "Fix here" },
          { key: "b", label: "File" },
        ],
        recommendation: "a",
      });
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

const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";

describe("answer runs", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const answerRun = (over: Partial<Run> = {}) => run({ kind: "answer", ...over });
  const inReview = issue({ status: "In Review" });
  const withPr = (fake: ReturnType<typeof setup>["fake"]) => fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
  const gateInput = (tool_name: string, tool_input: unknown, agent_id?: string) =>
    ({ hook_event_name: "PreToolUse", tool_name, tool_input, agent_id }) as never;
  const signal = { signal: new AbortController().signal };
  const headSha = "b".repeat(40);
  const reply = {
    threadId: "PRRT_1",
    pr: 9,
    path: "packages/runner/src/gate.ts",
    label: "B1",
    triage: "fix",
    body: "B1 — Fixed in c0ffee1.",
    resolve: true,
  };

  it("run /answer-pr on the PR of the watch in the worktree of the issue, after a fetch of origin", async () => {
    const { fake, runner, calls, worktrees, github, runUpdates } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    // The PR check reads GitHub from the root checkout, before the worktree (WT-970).
    expect(github.findOpenPr).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-12-store-the-runs" });
    expect(github.findOpenPr.mock.invocationCallOrder[0]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
    expect(github.fetch.mock.invocationCallOrder[1]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.prompt).toBe("/wt:answer-pr 9");
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(runUpdates()[0]).toEqual(["run1", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }]);
  });

  it("fast-forward the branch to origin before the agent starts", async () => {
    const { fake, runner, calls, github } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    github.fastForward.mockResolvedValueOnce({ ahead: 0, behind: 2 });
    await runner.claim();
    await runner.idle();
    expect(github.fastForward).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs" });
    expect(github.fastForward.mock.invocationCallOrder[0]).toBeGreaterThan(github.fetch.mock.invocationCallOrder[1]!);
    expect(github.fastForward.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.prompt).toBe("/wt:answer-pr 9");
  });

  it("start the agent when the branch is only ahead of origin: the commits of a round that the user did not send", async () => {
    const { fake, runner, calls, github } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    github.fastForward.mockResolvedValueOnce({ ahead: 3, behind: 0 });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toBe("/wt:answer-pr 9");
  });

  it("fail when the branch and origin diverged, and start no agent", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    github.fastForward.mockResolvedValueOnce({ ahead: 1, behind: 2 });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([
      [
        "run1",
        {
          status: "failed",
          error:
            "greg/wt-12-store-the-runs and origin/greg/wt-12-store-the-runs diverged: 1 local commits are not on origin, and " +
            "origin has 2 commits that the branch does not have. Merge or rebase the branch in /repo/.worktrees/wt-12, then start the run again.",
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  // WT-926: the runner force-pushes a new commit to the branch of the test PR for each new test PR, so the branch of
  // the worktree can have the commit of the old test PR.
  it("move the branch of the test PR to origin when it diverged, and start the agent; another branch still fails", async () => {
    const testBranch = "watchtower/release-checks";
    const log = vi.fn();
    const { fake, runner, calls, github } = setup({ queue: [answerRun()], found: issue({ status: "In Review", branch: testBranch }), log });
    withPr(fake);
    github.fastForward.mockResolvedValueOnce({ ahead: 1, behind: 2 });
    await runner.claim();
    await runner.idle();
    expect(github.resetToOrigin).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: testBranch });
    expect(github.resetToOrigin.mock.invocationCallOrder[0]).toBeGreaterThan(github.fastForward.mock.invocationCallOrder[0]!);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`so it moved to origin/${testBranch}`));
    expect(calls[0]!.prompt).toBe("/wt:answer-pr 9");

    const other = setup({ queue: [answerRun()], found: inReview });
    withPr(other.fake);
    other.github.fastForward.mockResolvedValueOnce({ ahead: 1, behind: 2 });
    await other.runner.claim();
    await other.runner.idle();
    expect(other.github.resetToOrigin).not.toHaveBeenCalled();
    expect(other.calls).toHaveLength(0);
    expect(other.runUpdates()[0]![1]).toMatchObject({ status: "failed", error: expect.stringContaining("diverged") });
  });

  it("give a watch with no PR the open PR of the branch, and work on it", async () => {
    const { fake, runner, calls } = setup({ queue: [answerRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
    expect(calls[0]!.prompt).toBe("/wt:answer-pr 9");
  });

  it("put the message of the user after /answer-pr", async () => {
    const { fake, runner, calls } = setup({ queue: [answerRun({ prompt: "Skip the nits." })], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toMatch(/^\/wt:answer-pr 9\n[\s\S]*Skip the nits\.$/);
  });

  it("fail when the branch has no open PR, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = setup({ queue: [answerRun()], found: inReview });
    github.findOpenPr.mockResolvedValueOnce(null);
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "greg/wt-12-store-the-runs has no open PR.", runner: RUNNER_ID }]]);
  });

  it("fail when the open PR of the branch is not the PR of the watch, and start no agent", async () => {
    const { fake, runner, calls, github, runUpdates } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    github.findOpenPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(github.fastForward).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: `The open PR of greg/wt-12-store-the-runs changed from ${prUrl} to https://github.com/buzdyk/watchtower/pull/11.`,
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("fail a resume of an answer run whose branch has another open PR, and start no agent", async () => {
    const s = setup({ queue: [], script: async function* () { yield result(); } });
    s.fake.runs.get.mockResolvedValue(s.stored({ kind: "answer", branch: "greg/wt-12", worktree: "/wt" }));
    withPr(s.fake);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    s.github.findOpenPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await s.runner.poll();
    await s.runner.idle();
    expect(s.calls).toHaveLength(0);
    expect(s.runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: expect.stringContaining(`changed from ${prUrl} to https://github.com/buzdyk/watchtower/pull/11`), closeQuestions: expect.stringMatching(/ to https:\/\/github\.com\/buzdyk\/watchtower\/pull\/11\. No run reads this answer\.$/), runner: RUNNER_ID, commits: null },
    ]);
  });

  it("fail in a watch without an issue", async () => {
    const { runner, calls, runUpdates } = setup({ queue: [answerRun({ issue: null, prompt: "Answer it" })] });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "The answer run has no issue.", runner: RUNNER_ID }]]);
  });

  it("give the session GH_TOKEN, as a handoff run", async () => {
    const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", PATH: "/bin" };
    const { fake, runner, calls } = setup({ queue: [answerRun()], found: inReview, env });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.env).toMatchObject({ GH_TOKEN: "gh-secret-123", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(calls[0]!.options.env).not.toHaveProperty("LINEAR_TOKEN");
  });

  it("get Agent, Skill, only the skills of /answer-pr, save_replies, and none of push_branch, update_pr, open_pr or hand_back", async () => {
    const { fake, runner, calls } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash", "Agent", "SendMessage", "Skill"]);
    expect(options.skills).toEqual(["wt:answer-pr", "wt:grill-pr"]);
    expect(options.agents).toBeUndefined();
    expect(options.allowedTools).toEqual(
      expect.arrayContaining(["Agent", "Skill", "mcp__watchtower__save_replies", "mcp__watchtower__ask_question", "mcp__watchtower__record_extraction"]),
    );
    for (const name of ["push_branch", "update_pr", "upload_proof", "save_issue_document", "open_pr", "hand_back"]) {
      expect(options.allowedTools).not.toContain(`mcp__watchtower__${name}`);
    }
    expect(options.hooks!.PostToolUse!.map((m) => m.matcher)).not.toContain("mcp__watchtower__hand_back");
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain("answer run on PR #9");
    expect(append).toContain("§6 of /wt:answer-pr ends at save_replies");
    expect(append).toContain("QUESTIONS — PR #9 <step>");
  });

  it("get a gate that denies the pushes and the posts, and save_replies and ask_question to a subagent", async () => {
    const { fake, runner, calls } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    const gate = calls[0]!.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const reason = async (input: never) =>
      ((await gate(input, "t1", signal)) as { hookSpecificOutput?: { permissionDecisionReason?: string } })
        .hookSpecificOutput?.permissionDecisionReason;
    const fromWatch = "The user sends the replies from the watch.";
    expect(await reason(gateInput("Bash", { command: "git push" }))).toContain(fromWatch);
    expect(await reason(gateInput("Bash", { command: "gh pr comment 9 -b done" }, "sub-1"))).toContain(fromWatch);
    expect(await reason(gateInput("Bash", { command: "gh pr review 9 --comment -b done" }))).toContain(fromWatch);
    expect(await reason(gateInput("Bash", { command: "gh api -X POST repos/o/r/pulls/9/comments/1/replies -f body=x" }))).toContain(fromWatch);
    expect(await reason(gateInput("Bash", { command: "gh api graphql -f query='mutation { x }'" }, "sub-1"))).toContain(fromWatch);
    expect(await reason(gateInput("mcp__watchtower__save_replies", {}, "sub-1"))).toContain("only the main agent");
    expect(await reason(gateInput("mcp__watchtower__ask_question", {}, "sub-1"))).toContain("QUESTIONS — PR #9");
    expect(await reason(gateInput("mcp__watchtower__save_replies", {}))).toBeUndefined();
    expect(await reason(gateInput("Bash", { command: "git commit -m fix" }))).toBeUndefined();
    // An answer run has no save_issue_document, so the reason does not name it.
    const linearWrite = await reason(gateInput("mcp__linear__save_document", {}));
    expect(linearWrite).toContain("Linear save_document is blocked");
    expect(linearWrite).not.toContain("save_issue_document");
  });

  it("save the replies as a draft round with the repo, the PR and the HEAD of the worktree, and end done", async () => {
    let res: unknown;
    const { fake, runner, linear, github, runUpdates } = setup({
      queue: [answerRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = await call("save_replies", { headSha, replies: [reply] });
        yield result();
      },
    });
    withPr(fake);
    github.head.mockImplementation(async ({ ref }) => (ref === "HEAD" ? "c".repeat(40) : MAIN_SHA));
    await runner.claim();
    await runner.idle();
    expect(res).toMatchObject({ content: [{ text: JSON.stringify({ roundId: "round1" }) }] });
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", ref: "HEAD" });
    expect(fake.runs.saveReplyRound).toHaveBeenCalledWith("run1", {
      repo: "buzdyk/watchtower",
      pr: 9,
      headSha,
      pushSha: "c".repeat(40),
      replies: [reply],
    });
    expect(github.pushHead).not.toHaveBeenCalled();
    expect(github.push).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("fail the run when the last save_replies call failed", async () => {
    let res: { isError?: boolean } | undefined;
    const { fake, runner, runUpdates } = setup({
      queue: [answerRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        res = (await call("save_replies", { headSha, replies: [reply] })) as { isError?: boolean };
        yield result();
      },
    });
    withPr(fake);
    fake.runs.saveReplyRound.mockRejectedValueOnce(new Error("the watch is done"));
    await runner.claim();
    await runner.idle();
    expect(res?.isError).toBe(true);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The last save_replies call failed: the watch is done", runner: RUNNER_ID, commits: null }]);
  });

  it("end done when a later save_replies call saves the round after a call that failed", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [answerRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_replies", { headSha, replies: [reply] });
        await call("save_replies", { headSha, replies: [reply] });
        yield result();
      },
    });
    withPr(fake);
    fake.runs.saveReplyRound.mockRejectedValueOnce(new Error("the watch is done"));
    await runner.claim();
    await runner.idle();
    expect(fake.runs.saveReplyRound).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end done with no round when the agent ends with no save_replies call, and keep the status of the issue", async () => {
    const { fake, runner, linear, runUpdates } = setup({ queue: [answerRun()], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(fake.runs.saveReplyRound).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
    // An answer run queues no handoff run.
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("end a failed answer run done after a chat turn whose save_replies call saves the round", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_replies", { headSha, replies: [reply] });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "answer", status: "failed", error: "The last save_replies call failed: busy", branch: "greg/wt-12", worktree: "/wt" }),
    );
    withPr(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Save the replies again." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(fake.runs.saveReplyRound).toHaveBeenCalledTimes(1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed answer run failed, with the new error and a chat note, after a chat turn whose save_replies call fails", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_replies", { headSha, replies: [reply] });
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(
      stored({ kind: "answer", status: "failed", error: "The last save_replies call failed: busy", branch: "greg/wt-12", worktree: "/wt" }),
    );
    withPr(fake);
    fake.runs.saveReplyRound.mockRejectedValueOnce(new Error("the watch is done"));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Save the replies again." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    const error = "The last save_replies call failed: the watch is done";
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: `The agent could not reply: ${error}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("leave a failed answer run failed, with its earlier error, after a chat turn with no save_replies call", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: async function* () {
        yield init("sdk-1");
        yield result();
      },
    });
    const error = "The last save_replies call failed: busy";
    fake.runs.get.mockResolvedValue(stored({ kind: "answer", status: "failed", error, branch: "greg/wt-12", worktree: "/wt" }));
    withPr(fake);
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did it fail?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
  });

  it("resume an answer run on the PR of the watch, checked again, with save_replies", async () => {
    const s = setup({ queue: [], script: async function* () { yield result(); } });
    s.fake.runs.get.mockResolvedValue(s.stored({ kind: "answer", branch: "greg/wt-12", worktree: "/wt" }));
    withPr(s.fake);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await s.runner.poll();
    await s.runner.idle();
    expect(s.github.findOpenPr).toHaveBeenCalledWith({ cwd: "/wt", branch: "greg/wt-12" });
    const { options } = s.calls[0]!;
    expect(options.resume).toBe("sdk-1");
    expect(options.allowedTools).toContain("mcp__watchtower__save_replies");
    expect(options.skills).toEqual(["wt:answer-pr", "wt:grill-pr"]);
    expect(s.runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });
});

describe("merge runs", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const mergeRun = (over: Partial<Run> = {}) => run({ kind: "merge", ...over });
  const inReview = issue({ status: "In Review" });

  it("fetch origin, then merge main into the PR of the watch in the worktree of the issue", async () => {
    const { fake, runner, calls, linear, worktrees, github, runUpdates } = setup({
      queue: [mergeRun({ prompt: "Keep the new route of main." })],
      found: inReview,
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    await runner.claim();
    await runner.idle();
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    // The first fetch is the one in the root, before make worktree.
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
    expect(github.fetch.mock.invocationCallOrder[1]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.prompt).toContain("Merge origin/main into the branch of PR #9.");
    expect(calls[0]!.prompt).toContain("call push_branch");
    expect(calls[0]!.prompt).toContain("Message from the user:\n\nKeep the new route of main.");
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(calls[0]!.options.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(runUpdates()[0]).toEqual([
      "run1",
      { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12", baseSha: MAIN_SHA },
    ]);
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", ref: "origin/main" });
    expect(github.head.mock.invocationCallOrder[0]).toBeGreaterThan(github.fetch.mock.invocationCallOrder[1]!);
    // The agent ends: the run is done, and the issue keeps its status.
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("get the write tools and push_branch, and no subagents, Skill tool, PR or proof tools, open_pr or hand_back", async () => {
    const { runner, calls } = setup({ queue: [mergeRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    // The skills of the bundle, as each run kind other than a handoff and an answer run. The run has no Skill tool.
    expect(options.skills).toEqual(["wt:answer-pr", "wt:grill-pr", "wt:grill-pr-review", "wt:handoff-pr", "wt:proof-pr"]);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowedTools).toEqual(
      expect.arrayContaining(["mcp__watchtower__push_branch", "mcp__watchtower__ask_question", "mcp__watchtower__record_extraction"]),
    );
    for (const name of ["update_pr", "upload_proof", "save_issue_document", "open_pr", "hand_back"]) {
      expect(options.allowedTools).not.toContain(`mcp__watchtower__${name}`);
    }
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain("merge run on PR #9");
    expect(append).not.toContain("handoff run");
  });

  it("push HEAD to the PR branch through push_branch", async () => {
    const { runner, github } = setup({
      queue: [mergeRun()],
      found: inReview,
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("push_branch", {});
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(github.pushHead).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs" });
  });

  it("push through push_branch only after an update of the checkout settles: the push writes the refs of origin", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "current", commit: "3333333cccc" };
    });
    let pushedBeforeUpdate: boolean | undefined;
    const { runner, github } = setup({
      queue: [mergeRun()],
      found: inReview,
      checkout,
      script: async function* ({ call }) {
        yield init("sdk-1");
        const update = runner.updateCheckout(true);
        // The update reads the blockers out of the queue of the fetches. It joins the queue first, then the push.
        await settled();
        const push = call("push_branch", {});
        await settled();
        pushedBeforeUpdate = github.pushHead.mock.calls.length > 0;
        pending.resolve();
        await update;
        await push;
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(pushedBeforeUpdate).toBe(false);
    expect(github.pushHead).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder.at(-1)).toBeLessThan(github.pushHead.mock.invocationCallOrder[0]!);
  });

  it("deny git push and gh pr edit, with reasons that name push_branch", async () => {
    let gate: Options["hooks"];
    const { runner } = setup({
      queue: [mergeRun()],
      found: inReview,
      script: async function* ({ options }) {
        gate = options.hooks;
        yield init("sdk-1");
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    const hook = gate!.PreToolUse![0]!.hooks[0]!;
    const deny = async (command: string) =>
      ((await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } } as never, undefined, {
        signal: new AbortController().signal,
      })) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason;
    expect(await deny("git push origin HEAD")).toContain("call push_branch");
    expect(await deny("gh pr edit 9 --body x")).toBe(
      "gh pr edit is blocked. A merge run does not change the PR. Merge the base, commit, then call push_branch.",
    );
    // A merge run has no save_issue_document, so the reason does not name it.
    const linearWrite = ((await hook(
      { hook_event_name: "PreToolUse", tool_name: "mcp__linear__save_document", tool_input: {} } as never,
      undefined,
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason;
    expect(linearWrite).toContain("Linear save_document is blocked");
    expect(linearWrite).not.toContain("save_issue_document");
  });

  it("give a watch with no PR the open PR of the branch, and merge into it", async () => {
    const { fake, runner, calls } = setup({ queue: [mergeRun()], found: inReview });
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: null });
    expect(calls[0]!.prompt).toContain("Merge origin/main into the branch of PR #9.");
  });

  it("fail when the open PR of the branch is not the PR of the watch, and make no worktree, fetch nothing and start no agent", async () => {
    const { fake, runner, calls, github, worktrees, runUpdates } = setup({ queue: [mergeRun()], found: inReview });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    github.findOpenPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/11", base: "main", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    // The PR check comes before make worktree and its fetch in the root (WT-970).
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: `The open PR of greg/wt-12-store-the-runs changed from ${prUrl} to https://github.com/buzdyk/watchtower/pull/11.`,
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("fail when the branch has no open PR, and make no worktree, fetch nothing and start no agent", async () => {
    const { runner, calls, github, worktrees, runUpdates } = setup({ queue: [mergeRun()], found: inReview });
    github.findOpenPr.mockResolvedValueOnce(null);
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    // The PR check comes before make worktree and its fetch in the root (WT-970).
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "greg/wt-12-store-the-runs has no open PR.", runner: RUNNER_ID }]]);
  });

  it("fail a merge run on a PR whose base is not main, before the worktree, the fetch and the agent", async () => {
    const { fake, runner, calls, github, worktrees, runUpdates } = setup({ queue: [mergeRun()], found: inReview });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    // The PR check comes before make worktree and its fetch in the root (WT-970).
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: `The base of ${prUrl} is greg/wt-11, not main. A merge of main would add its commits to the diff.`,
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("merge prBase into a PR whose base is prBase, and fail a PR whose base is main, when prBase is not main", async () => {
    for (const base of ["develop", "main"]) {
      const { fake, runner, calls, github, runUpdates } = setup({ queue: [mergeRun()], found: inReview, prBase: "develop" });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base, createdAt: PR_OPENED_AT });
      await runner.claim();
      await runner.idle();
      if (base === "develop") {
        expect(calls[0]!.prompt).toContain("Merge origin/develop into the branch of PR #9.");
      } else {
        expect(calls).toHaveLength(0);
        expect(runUpdates().at(-1)).toEqual([
          "run1",
          { status: "failed", error: `The base of ${prUrl} is main, not develop. A merge of develop would add its commits to the diff.`, runner: RUNNER_ID },
        ]);
      }
    }
  });

  it("fail with the error of git when the fetch fails, and start no agent", async () => {
    const { runner, calls, github, runUpdates } = setup({ queue: [mergeRun()], found: inReview });
    github.fetch.mockImplementation(async ({ cwd }) => {
      if (cwd !== "/repo") throw new Error("git fetch failed: fatal: unable to access");
    });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "git fetch failed: fatal: unable to access", runner: RUNNER_ID }]]);
  });

  it("fail in a watch without an issue", async () => {
    const { runner, calls, runUpdates } = setup({ queue: [mergeRun({ issue: null, prompt: "Merge main" })] });
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: "The merge run has no issue.", runner: RUNNER_ID }]]);
  });

  it("fail a resume of a merge run whose PR merged, name the state, and start no agent", async () => {
    const { fake, runner, calls, github, stored, runUpdates } = setup();
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    github.findOpenPr.mockResolvedValueOnce(null);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-11-27T10:00:00.000Z", base: "main", closedAt: "2026-11-27T10:00:00.000Z" });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: `${prUrl} is merged. A merge run needs an open PR.`, closeQuestions: `The run failed: ${prUrl} is merged. No run reads this answer.`, runner: RUNNER_ID, commits: null }]);
  });

  it("fail a resume of a merge run whose PR now has another base, and start no agent", async () => {
    const { fake, runner, calls, github, stored, runUpdates } = setup();
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    github.findOpenPr.mockResolvedValueOnce({ url: prUrl, base: "greg/wt-11", createdAt: PR_OPENED_AT });
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual([
      "run1",
      { status: "failed", error: `The base of ${prUrl} is greg/wt-11, not main. A merge of main would add its commits to the diff.`, closeQuestions: `The run failed: The base of ${prUrl} is greg/wt-11, not main. A merge of main would add its commits to the diff. No run reads this answer.`, runner: RUNNER_ID, commits: null },
    ]);
  });

  it("fail a resume of a merge run that has no branch, and start no agent", async () => {
    const { fake, runner, calls, stored, runUpdates } = setup();
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: null, worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "A merge run has no branch.", closeQuestions: "The run failed: A merge run has no branch. No run reads this answer.", runner: RUNNER_ID, commits: null }]);
  });

  // The agent has no GitHub token (ADR 0013), so the runner fetches origin before each resume of a merge run (WT-587).
  it("fetch origin in the worktree before the turn of a resumed merge run, in the queue of the fetches", async () => {
    const { fake, runner, github, calls, stored } = setup({ queue: [], mergeMain: "always", script: async function* () { yield result(); } });
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    // The fetch of a merge check holds the queue: the fetch of the resume waits for its end.
    const pending = deferred();
    github.fetch.mockImplementationOnce(() => pending.promise);
    const check = runner.queueMerges();
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w1" })]);
    await runner.poll();
    await settled();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo" }]]);
    expect(calls).toHaveLength(0);
    pending.resolve();
    await check;
    await runner.idle();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo" }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
    // The fetch ends before the turn starts: the ack of the wakeup is at the start of the turn.
    expect(github.fetch.mock.invocationCallOrder[1]).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe("sdk-1");
  });

  it("start the turn of a resumed merge run when the fetch of origin fails, and log the error", async () => {
    const log = vi.fn();
    const { fake, runner, github, calls, stored } = setup({ log, queue: [], script: async function* () { yield result(); } });
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: fatal: unable to access"));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      "run run1: git fetch origin failed: git fetch failed: fatal: unable to access. The turn starts on the refs that it has.",
    );
  });

  it("not fetch origin for a resumed merge run when the runner stops before the fetch", async () => {
    const { fake, runner, github, stored } = setup({ queue: [], script: async function* () { yield result(); } });
    const worktree = "/repo/.worktrees/wt-12";
    fake.runs.get.mockResolvedValue(stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    let stopping: Promise<void> | undefined;
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const patch = input as Partial<Run>;
      if (patch.status === "running" && !stopping) stopping = runner.stop();
      return stored({ kind: "merge", branch: "greg/wt-12-store-the-runs", worktree, ...patch });
    });
    await runner.poll();
    await runner.idle();
    await stopping;
    expect(stopping).toBeDefined();
    expect(github.fetch).not.toHaveBeenCalled();
  });

  it.each(["handoff", "answer"] as const)("not fetch origin before the turn of a resumed %s run", async (kind) => {
    const { fake, runner, github, calls, stored } = setup({ queue: [], script: async function* () { yield result(); } });
    fake.runs.get.mockResolvedValue(stored({ kind, branch: "greg/wt-12-store-the-runs", worktree: "/repo/.worktrees/wt-12" }));
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(github.fetch).not.toHaveBeenCalled();
  });
});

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

  it("queue no merge run while the watch has an active run, and queue it on a later check after the run ends", async () => {
    for (const status of ["queued", "running", "waiting", "interrupted"] as const) {
      const { fake, runner, later } = behind([watchRow({ latestRun: run({ kind: "handoff", status, branch }) })]);
      await runner.queueMerges();
      expect(fake.runs.create).not.toHaveBeenCalled();
      fake.inProgress.list.mockResolvedValue([watchRow({ latestRun: run({ kind: "handoff", status: "done", branch }) })]);
      later();
      await runner.queueMerges();
      expect(fake.runs.create).toHaveBeenCalledTimes(1);
    }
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

  it("a watch with a draft reply round gets no merge run, nor with a failed or sending round", async () => {
    for (const status of ["draft", "failed", "sending"] as const) {
      const { fake, runner } = behind([watchRow({ latestRun: run({ kind: "answer", status: "done", branch }) })]);
      await runsOf(fake, [run({ id: "run2", kind: "answer", status: "done" })]);
      fake.watches.replyRounds.mockResolvedValue([round(status), round("sent")]);
      await runner.queueMerges();
      expect(fake.watches.replyRounds).toHaveBeenCalledWith("w1");
      expect(fake.runs.create).not.toHaveBeenCalled();
    }
  });

  it("a watch whose newest reply round is sent or superseded gets a merge run", async () => {
    for (const status of ["sent", "superseded"] as const) {
      const { fake, runner } = behind([watchRow({ latestRun: run({ kind: "answer", status: "done", branch }) })]);
      await runsOf(fake, [run({ id: "run2", kind: "answer", status: "done" })]);
      fake.watches.replyRounds.mockResolvedValue([round(status), round("draft")]);
      await runner.queueMerges();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
    }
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

  it("queue a merge run when the repo moved and the open PR of the branch is the PR of the watch", async () => {
    const { fake, runner, github } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })]);
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
    expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "old/watchtower" });
    expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge", baseSha: MAIN_SHA });
  });

  it("queue a merge run when the open PR of the branch has the repo of the watch in another case", async () => {
    const { fake, runner, github } = behind([watchRow({ prUrl: "https://github.com/old/watchtower/pull/9" })]);
    github.findOpenPr.mockResolvedValue({ url: "https://github.com/Buzdyk/Watchtower/pull/9", base: "main", createdAt: PR_OPENED_AT });
    github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
    await runner.queueMerges();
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

describe("watches that the merge of their PR ends", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const mergedAt = "2026-10-28T09:00:00.000Z";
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
  // A runner with a clock that the test moves. mergeMain is never, so the check of merged PRs runs alone.
  function open(rows: InProgressWatch[], repos?: RunnerDeps["repos"], prBase?: string, team?: string) {
    let at = 0;
    const lines: string[] = [];
    const ctx = setup({ queue: [], now: () => at, mergeMain: "never", log: (line) => lines.push(line), repos, prBase, team });
    ctx.fake.inProgress.list.mockResolvedValue(rows);
    const later = () => (at += 60_000);
    return { ...ctx, lines, later };
  }

  // ADR 0033: the runner of a team ends only the watches of its team.
  it("check only the watches of the team of the runner", async () => {
    const { fake, runner, github } = open([watchRow({ id: "w-ns", issue: "NS-4", team: "NS" }), watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
    expect(fake.watches.merged.mock.calls.map((c) => c[0])).toEqual(["w1"]);
    const ns = open([watchRow({ id: "w-ns", issue: "NS-4", team: "NS" }), watchRow()], undefined, undefined, "NS");
    ns.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await ns.runner.checkMergedPrs();
    expect(ns.fake.watches.merged.mock.calls.map((c) => c[0])).toEqual(["w-ns"]);
  });

  it("call the route with the merge time when the PR merged, also in a watch without an issue", async () => {
    const { fake, runner, github, lines } = open([watchRow(), watchRow({ id: "w2", issue: null })]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.watches.merged.mock.calls).toEqual([
      ["w1", { prUrl, mergedAt }],
      ["w2", { prUrl, mergedAt }],
    ]);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, so the watch is done`,
      `merged check watch w2: ${prUrl} merged, so the watch is done`,
    ]);
  });

  it("log the blocked check once while it stays the same", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const blocked = (reason: string) =>
      fake.watches.merged.mockImplementation(async (id, input) => ({
        watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
        blocked: reason,
      }));
    blocked("a run of the watch has an open question");
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    blocked("the watch has 1 unfiled extraction");
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, but the watch stays open: a run of the watch has an open question`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 1 unfiled extraction`,
    ]);
  });

  it("call the route with prMergedAt and ask GitHub nothing when the API has the merge", async () => {
    const { fake, runner, github } = open([watchRow({ prMergedAt: mergedAt })]);
    await runner.checkMergedPrs();
    expect(github.prState).not.toHaveBeenCalled();
    expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
  });

  it("do nothing for an open or closed PR, a watch without a PR, or a watch that the merge ended once", async () => {
    const { fake, runner, github, lines, later } = open([
      watchRow(),
      watchRow({ id: "w2", prUrl: null }),
      watchRow({ id: "w3", prMergedAt: mergedAt, mergeDoneAt: "2026-10-28T09:01:00.000Z" }),
    ]);
    await runner.checkMergedPrs();
    github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.watches.merged).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("log a failure of gh or of the route, go on to the next watch, and try again on the next check", async () => {
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    const { fake, runner, github, lines, later } = open([watchRow(), watchRow({ id: "w2", issue: "WT-13", prUrl: other })]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    github.prState.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 502"));
    await runner.checkMergedPrs();
    expect(fake.watches.merged.mock.calls).toEqual([["w2", { prUrl: other, mergedAt }]]);
    expect(lines[0]).toBe("merged check WT-12: Error: gh pr view failed: HTTP 502");

    fake.watches.merged.mockRejectedValueOnce(new Error("500 Internal Server Error"));
    later();
    await runner.checkMergedPrs();
    expect(lines).toContain("merged check WT-12: Error: 500 Internal Server Error");
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged.mock.calls.filter(([id]) => id === "w1")).toHaveLength(2);
  });

  it("check at most once each mergeMs, also while mergeMain is never, and nothing after stop", async () => {
    const { runner, github, later } = open([watchRow()]);
    await runner.checkMergedPrs();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
    await runner.stop();
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
  });

  it("serve checks the merged PRs", async () => {
    const { fake, runner, github } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt }));
    stop.abort();
    await serving;
  });

  it("log a failure of the list, and try again on the next check", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    fake.inProgress.list.mockRejectedValueOnce(new Error("503"));
    await runner.checkMergedPrs();
    expect(lines).toEqual(["merged check: Error: 503"]);
    expect(github.prState).not.toHaveBeenCalled();
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
  });

  it("stop waits for a check that runs, and checks no more watches", async () => {
    const { fake, runner, github } = open([watchRow(), watchRow({ id: "w2" })]);
    const pending = deferred();
    github.prState.mockImplementationOnce(async () => {
      await pending.promise;
      return { state: "MERGED" as const, mergedAt, base: "main", closedAt: mergedAt };
    });
    void runner.checkMergedPrs();
    await vi.waitFor(() => expect(github.prState).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stopping = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    pending.resolve();
    await stopping;
    expect(fake.watches.merged.mock.calls.map(([id]) => id)).toEqual(["w1"]);
    expect(github.prState).toHaveBeenCalledTimes(1);
  });

  // The route blocks with the text of the API until the runner linked each issue, then marks the watch done.
  function leftovers(rows: InProgressWatch[], extractions: ReturnType<typeof extraction>[], blocked: string) {
    const ctx = open(rows);
    ctx.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    ctx.fake.watches.extractions.mockResolvedValue(extractions);
    ctx.fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked,
    }));
    return ctx;
  }
  const filedBody = (body: string) => `${body}\n\nFiled by Watch Tower when ${prUrl} merged.`;

  it("file nothing when a check other than the unfiled extractions blocks", async () => {
    for (const blocked of [
      "the watch has a queued, running, waiting or interrupted run",
      "a run of the watch has an open question",
      "a review of the watch has an open finding",
      "a message waits for the agent",
      "an answer waits for its run",
    ]) {
      const { fake, runner, lines } = leftovers([watchRow()], [extraction()], blocked);
      await runner.checkMergedPrs();
      expect(fake.watches.extractions).not.toHaveBeenCalled();
      expect(fake.extractions.file).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, but the watch stays open: ${blocked}`]);
    }
  });

  // leftover tells the API that the merge made the filing, and keeps a drop since the list.
  it("file each unfiled extraction to Backlog with the body line and leftover, and log one line for each filing", async () => {
    const { fake, runner, lines } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2", team: "NS", body: "Cap the retries." })],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    expect(fake.watches.extractions).toHaveBeenCalledWith("w1");
    expect(fake.extractions.file.mock.calls).toEqual([
      ["e1", { body: filedBody("It stops after one error."), leftover: true }],
      ["e2", { body: filedBody("Cap the retries."), leftover: true }],
    ]);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e1 to Backlog`,
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 2 unfiled extractions`,
    ]);
  });

  it("file an extraction with no body or a body of only whitespace with only the body line", async () => {
    const { fake, runner } = leftovers(
      [watchRow()],
      [extraction({ body: "" }), extraction({ id: "e2", body: "  \n" })],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls).toEqual([
      ["e1", { body: `Filed by Watch Tower when ${prUrl} merged.`, leftover: true }],
      ["e2", { body: `Filed by Watch Tower when ${prUrl} merged.`, leftover: true }],
    ]);
  });

  it("log the same filing error once, and log a different error again", async () => {
    const { fake, runner, lines, later } = leftovers([watchRow()], [extraction()], "the watch has 1 unfiled extraction");
    fake.extractions.file.mockRejectedValue(new Error("500 Internal Server Error"));
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    fake.extractions.file.mockRejectedValue(new Error("503 Service Unavailable"));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(3);
    expect(lines.filter((l) => l.includes("file extraction"))).toEqual([
      "merged check WT-12: file extraction e1: Error: 500 Internal Server Error",
      "merged check WT-12: file extraction e1: Error: 503 Service Unavailable",
    ]);
  });

  it("stop during a filing files no more extractions", async () => {
    const { fake, runner } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2" })],
      "the watch has 2 unfiled extractions",
    );
    const pending = deferred();
    fake.extractions.file.mockImplementationOnce(async (id) => {
      await pending.promise;
      return extraction({ id, filing: true });
    });
    void runner.checkMergedPrs();
    await vi.waitFor(() => expect(fake.extractions.file).toHaveBeenCalledTimes(1));
    const stopping = runner.stop();
    pending.resolve();
    await stopping;
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1"]);
  });

  it("file no extraction that is filing, failed, fixing, fixed, filed or dropped", async () => {
    const { fake, runner, later } = leftovers(
      [watchRow()],
      [
        extraction({ id: "e1", filing: true }),
        extraction({ id: "e2", error: "Linear said 400" }),
        extraction({ id: "e3", status: "fixing" }),
        extraction({ id: "e4", status: "fixed", sha: "a".repeat(40) }),
        extraction({ id: "e5", status: "filed", issue: "WT-99" }),
        extraction({ id: "e6", status: "dropped" }),
      ],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged).toHaveBeenCalledTimes(2);
    expect(fake.extractions.file).not.toHaveBeenCalled();
  });

  it("file an extraction once, and mark the watch done on a later check after the link", async () => {
    const { fake, runner, lines, later } = leftovers([watchRow()], [extraction()], "the watch has 1 unfiled extraction");
    await runner.checkMergedPrs();
    fake.watches.extractions.mockResolvedValue([extraction({ filing: true })]);
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(1);
    // The runner linked the issue: the route passes the checks.
    fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), doneAt: input.mergedAt, prMergedAt: input.mergedAt, mergeDoneAt: input.mergedAt },
      blocked: null,
    }));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(1);
    expect(lines.at(-1)).toBe(`merged check WT-12: ${prUrl} merged, so the watch is done`);
  });

  it("go on to the next extraction after an error, try again on the next check, and skip a 409 with no line", async () => {
    const { fake, runner, lines, later } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2" })],
      "the watch has 2 unfiled extractions",
    );
    fake.extractions.file.mockRejectedValueOnce(new Error("500 Internal Server Error"));
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1", "e2"]);
    expect(lines).toEqual([
      "merged check WT-12: file extraction e1: Error: 500 Internal Server Error",
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 2 unfiled extractions`,
    ]);

    lines.length = 0;
    fake.extractions.file.mockClear();
    fake.extractions.file.mockRejectedValueOnce(new ApiRequestError(409, { error: "extraction is already dropped" }));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1", "e2"]);
    // The stays-open line is the same as on the check before, so it does not log again.
    expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`]);
  });

  it("file nothing for a watch with mergeDoneAt, also after a reopen", async () => {
    const { fake, runner } = leftovers(
      [watchRow({ prMergedAt: mergedAt, mergeDoneAt: "2026-10-28T09:01:00.000Z" })],
      [extraction()],
      "the watch has 1 unfiled extraction",
    );
    await runner.checkMergedPrs();
    expect(fake.watches.merged).not.toHaveBeenCalled();
    expect(fake.extractions.file).not.toHaveBeenCalled();
  });

  it("log the blocked check again after the watch left the list and came back", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: "a message waits for the agent",
    }));
    await runner.checkMergedPrs();
    fake.inProgress.list.mockResolvedValueOnce([]);
    later();
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    const line = `merged check WT-12: ${prUrl} merged, but the watch stays open: a message waits for the agent`;
    expect(lines).toEqual([line, line]);
  });

  it("log the blocked check again after a check that the block did not stop", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const blocked = async (id: string, input: { prUrl: string; mergedAt: string }) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: "a message waits for the agent",
    });
    fake.watches.merged.mockImplementationOnce(blocked);
    await runner.checkMergedPrs();
    // The user reopened the watch that the merge ended, so the route writes nothing and blocks nothing.
    fake.watches.merged.mockImplementationOnce(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: null,
    }));
    later();
    await runner.checkMergedPrs();
    fake.watches.merged.mockImplementationOnce(blocked);
    later();
    await runner.checkMergedPrs();
    const line = `merged check WT-12: ${prUrl} merged, but the watch stays open: a message waits for the agent`;
    expect(lines).toEqual([line, line]);
  });

  describe("of a stacked PR", () => {
    const baseUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    const landedAt = "2026-10-28T10:00:00.000Z";
    type BranchPr = Awaited<ReturnType<ReturnType<typeof fakeGitHub>["branchPrs"]>>[number];
    // The PR of each branch, or its PRs with the newest first, as gh pr list gives them. A branch that is not in
    // the map never had a PR.
    function bases(github: ReturnType<typeof fakeGitHub>, prs: Record<string, BranchPr | BranchPr[]>) {
      github.branchPrs.mockImplementation(async ({ branch }) => [prs[branch] ?? []].flat());
    }
    const openPr = (n: number, base: string): BranchPr => ({ url: baseUrl(n), state: "OPEN", mergedAt: null, base });
    const closedPr = (n: number, base: string): BranchPr => ({ url: baseUrl(n), state: "CLOSED", mergedAt: null, base });
    const mergedPr = (n: number, base: string, at = landedAt): BranchPr => ({ url: baseUrl(n), state: "MERGED", mergedAt: at, base });

    it("do nothing for an open PR whose base is prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("do nothing for an open PR whose base PR is open", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": openPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11" });
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("retarget an open PR to prBase when its base PR lands, with one line, and do nothing once GitHub has the new base", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`]);

      // The PR has the base prBase now: the runner retargeted it, or GitHub did when it deleted the branch.
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      github.branchPrs.mockClear();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).toHaveBeenCalledTimes(1);
      expect(lines).toHaveLength(1);
    });

    it("retarget an open PR when its base PR merged into a branch whose base PR merged into prBase", async () => {
      const { runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10"), "greg/wt-10": mergedPr(7, "main") });
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
    });

    it("not retarget an open PR whose base PR closed without a merge, or whose base has no PR, with one line until it changes", async () => {
      const { runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": closedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      bases(github, {});
      later();
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: no retarget of ${prUrl}: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
        `merged check WT-12: no retarget of ${prUrl}: greg/wt-11 has no PR`,
      ]);
    });

    it("log a failed retarget, and try again on the next check", async () => {
      const { runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      github.retargetPr.mockRejectedValueOnce(new Error("gh pr failed: HTTP 422"));
      await runner.checkMergedPrs();
      expect(lines).toEqual([`merged check WT-12: retarget of ${prUrl} to main failed: Error: gh pr failed: HTTP 422`]);
      later();
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledTimes(2);
      expect(lines[1]).toBe(`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`);
    });

    it("end the watch of a PR that merged into a branch whose base PR landed, with the merge time of the PR into prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the watch is done`]);
    });

    it("keep the watch open with no line while the base PR of the branch that the PR merged into is open", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": openPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledTimes(2);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("keep the watch open with one line when the base PR closed without a merge, or the base has no PR", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": closedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      bases(github, {});
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: greg/wt-11 has no PR`,
      ]);
    });

    it("end the watch of a chain of two stacked levels only after the lowest PR merges into prBase", async () => {
      const { fake, runner, github, later } = open([watchRow()]);
      // The branch of WT-12 merged into the branch of WT-11, and WT-11 merged into the branch of WT-10.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T09:30:00.000Z"), "greg/wt-10": openPr(7, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T09:30:00.000Z"), "greg/wt-10": mergedPr(7, "main") });
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged.mock.calls).toEqual([["w1", { prUrl, mergedAt: landedAt }]]);
    });

    it("stop the walk after 5 levels with one line, and leave the watch and the PR as they are", async () => {
      const { fake, runner, github, lines, later } = open([watchRow(), watchRow({ id: "w2", issue: "WT-13", prUrl: baseUrl(20) })]);
      github.prState.mockImplementation(async ({ url }) =>
        url === prUrl ? { state: "MERGED", mergedAt, base: "b1", closedAt: mergedAt } : { state: "OPEN", mergedAt: null, base: "b1", closedAt: null },
      );
      // b1 into b2 into ... into b6, and b6 into main: the PR into main is 6 levels down.
      const prs: Record<string, BranchPr> = { b6: mergedPr(6, "main") };
      for (let n = 1; n <= 5; n++) prs[`b${n}`] = mergedPr(n, `b${n + 1}`);
      bases(github, prs);
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls.map(([input]) => input.branch)).toEqual([
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
      ]);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into b1, but the watch stays open: the chain of base PRs has more than 5 levels`,
        `merged check WT-13: no retarget of ${baseUrl(20)}: the chain of base PRs has more than 5 levels`,
      ]);
    });

    it("end the watch when the PR into prBase is 5 levels down", async () => {
      const { fake, runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "b1", closedAt: mergedAt });
      const prs: Record<string, BranchPr> = { b5: mergedPr(5, "main") };
      for (let n = 1; n <= 4; n++) prs[`b${n}`] = mergedPr(n, `b${n + 1}`);
      bases(github, prs);
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("stop the walk at a branch that it saw before, with one line, and leave the watch and the PR as they are", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      // The bases of two merged PRs point at each other.
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10"), "greg/wt-10": mergedPr(7, "greg/wt-11") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls.map(([input]) => input.branch)).toEqual(["greg/wt-11", "greg/wt-10", "greg/wt-11", "greg/wt-10"]);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: no retarget of ${prUrl}: the chain of base PRs comes back to greg/wt-11`]);
    });

    it("end the watch when the PR merged into a branch at the same time as the PR of the branch merged into prBase", async () => {
      const { fake, runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt: landedAt, base: "greg/wt-11", closedAt: landedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("keep the watch open with one line when the PR merged into a branch after the PR of the branch landed", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      // The PR of greg/wt-11 merged into main at 10:00, and the PR merged into greg/wt-11 at 11:00.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T11:00:00.000Z", base: "greg/wt-11", closedAt: "2026-10-28T11:00:00.000Z" });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: ${prUrl} merged into greg/wt-11 after the PR of greg/wt-11 merged into main, so its code is not on main`,
      ]);
    });

    it("keep the watch open with one line when a base PR merged into its branch after the PR of that branch landed", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      // The PR merged into greg/wt-11 at 9:00. The PR of greg/wt-10 merged into main at 10:00, and then the PR of
      // greg/wt-11 merged into greg/wt-10 at 10:30.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T10:30:00.000Z"), "greg/wt-10": mergedPr(7, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: ${baseUrl(8)} merged into greg/wt-10 after the PR of greg/wt-10 merged into main, so its code is not on main`,
      ]);
    });

    it("do nothing for a closed PR whose base is not prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "greg/wt-11", closedAt: "2026-10-28T08:00:00.000Z" });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    describe("whose base branch has more than one PR", () => {
      it("end the watch with the merge time of the older merged PR of the branch when a newer PR of the branch is open", async () => {
        const { fake, runner, github } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      });

      it("end the watch with the merge time of the earliest PR of the branch that merged at or after the PR", async () => {
        const { fake, runner, github } = open([watchRow()]);
        // The PR merged into greg/wt-11 at 9:00. PR 7 of greg/wt-11 merged before it, PR 8 at 10:00 and PR 9 at 11:00.
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
        bases(github, {
          "greg/wt-11": [
            mergedPr(9, "main", "2026-10-28T11:00:00.000Z"),
            mergedPr(8, "main"),
            mergedPr(7, "main", "2026-10-28T08:00:00.000Z"),
          ],
        });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      });

      it("keep the watch open with no line when the PR merged after each merged PR of the branch, and a PR of the branch is open", async () => {
        const { fake, runner, github, lines } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T11:00:00.000Z", base: "greg/wt-11", closedAt: "2026-10-28T11:00:00.000Z" });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      });

      it("not retarget an open PR, with one line, while a PR of its base branch is open, after an older PR of the branch merged", async () => {
        const { fake, runner, github, lines, later } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        later();
        await runner.checkMergedPrs();
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([
          `merged check WT-12: no retarget of ${prUrl}: greg/wt-11 has the open PR ${baseUrl(9)}, so its code can change`,
        ]);
      });

      it("retarget an open PR when a newer PR of its base branch closed without a merge, after an older PR merged", async () => {
        const { runner, github } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        bases(github, { "greg/wt-11": [closedPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      });
    });
  });

  // A runner that targets a product repo whose base is develop. The PR of Watch Tower merges into main, the default
  // branch of its repo, and its chain is in its repo (WT-662, ADR 0024).
  describe("of a PR in another repo than the target repo", () => {
    const product = fixedRepos("buzdyk/hapsland");
    const landedAt = "2026-10-28T10:00:00.000Z";
    const baseUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    // The PR of greg/wt-11 in the repo of Watch Tower. The product repo has a branch with the same name, whose PR
    // merged into develop: a walk in the product repo would land.
    function chain(github: ReturnType<typeof fakeGitHub>, state: "OPEN" | "MERGED" | "CLOSED") {
      github.branchPrs.mockImplementation(async ({ branch, repo }) => {
        if (branch !== "greg/wt-11") return [];
        if (repo !== "buzdyk/watchtower") {
          return [{ url: "https://github.com/buzdyk/hapsland/pull/8", state: "MERGED", mergedAt: landedAt, base: "develop" }];
        }
        if (state === "MERGED") return [{ url: baseUrl(8), state, mergedAt: landedAt, base: "main" }];
        return [{ url: baseUrl(8), state, mergedAt: null, base: "main" }];
      });
    }
    const other = (rows = [watchRow()]) => open(rows, product, "develop");

    it("do nothing for an open PR on the default branch of its repo", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("end the watch of a PR that merged into the default branch of its repo", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the watch is done`]);
    });

    it("end the watch of a stacked PR whose chain lands on the default branch in the repo of the PR, with the time of the landing", async () => {
      const { fake, runner, github } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11", repo: "buzdyk/watchtower" }]]);
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("keep the watch open with one line when the chain does not land in the repo of the PR", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      chain(github, "CLOSED");
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
      ]);
    });

    it("retarget an open stacked PR to the default branch of its repo, not to prBase, when its chain lands", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11", repo: "buzdyk/watchtower" });
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`]);
    });

    it("not retarget an open stacked PR, with one line, when its chain does not land in the repo of the PR", async () => {
      const { runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "CLOSED");
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: no retarget of ${prUrl}: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`]);
    });

    it("keep the entry of the merge check after the merged check sees the PR open on the default branch of its repo, not on prBase", async () => {
      let at = 0;
      const { fake, runner, github } = setup({ queue: [], now: () => at, mergeMain: "always", repos: product, prBase: "develop" });
      fake.inProgress.list.mockResolvedValue([watchRow()]);
      github.behind.mockResolvedValue(3);
      github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      await runner.queueMerges();
      await runner.checkMergedPrs();
      at += 60_000;
      await runner.queueMerges();
      expect(github.findOpenPr).toHaveBeenCalledTimes(1);
      expect(fake.runs.create).not.toHaveBeenCalled();
    });

    it("do nothing for a closed PR", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "greg/wt-11", closedAt: "2026-10-28T08:00:00.000Z" });
      await runner.checkMergedPrs();
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("use prBase and walk the target repo for a PR of the target repo", async () => {
      const target = "https://github.com/buzdyk/hapsland/pull/4";
      const { fake, runner, github, lines } = other([watchRow({ prUrl: target }), watchRow({ id: "w2", issue: "WT-13", prUrl: target })]);
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "OPEN");
      await runner.checkMergedPrs();
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11" }]]);
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: target, base: "develop" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-13: the base PR of ${target} landed, so the runner retargets it to develop`]);
    });

    it("use prBase when the runner cannot read the target repo, or the URL is not a GitHub PR", async () => {
      const url = "https://gitlab.com/buzdyk/watchtower/-/merge_requests/9";
      const unread = open([watchRow()], fixedRepos(null), "develop");
      unread.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
      await unread.runner.checkMergedPrs();
      expect(unread.github.repoInfo).not.toHaveBeenCalled();
      expect(unread.fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
      const notGitHub = other([watchRow({ prUrl: url })]);
      notGitHub.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
      await notGitHub.runner.checkMergedPrs();
      expect(notGitHub.github.repoInfo).not.toHaveBeenCalled();
      expect(notGitHub.fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl: url, mergedAt });
    });

    // A deleted repo, or a repo that the token cannot read: the base of the PR is not known (WT-691).
    it("not retarget and not end the watch, with one line, when GitHub gives 404 for the repo of the PR", async () => {
      const { fake, runner, github, lines } = other();
      github.repoInfo.mockResolvedValue(null);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: Error: gh api gave HTTP 404 for the repo of ${prUrl}`]);
    });

    // The repo of the PR moved: the chain is read in the repo by its current name, and the default branch is the
    // default branch of that repo (WT-691).
    it("walk the chain in the repo by its current name, and retarget to its default branch, when the repo of the PR moved", async () => {
      const { fake, runner, github, lines } = other();
      github.repoInfo.mockResolvedValue({ fullName: "greg/watchtower", gitHubName: "Greg/Watchtower", defaultBranch: "trunk" });
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      github.branchPrs.mockImplementation(async ({ branch, repo }) =>
        branch === "greg/wt-11" && repo === "greg/watchtower"
          ? [{ url: "https://github.com/greg/watchtower/pull/8", state: "MERGED", mergedAt: landedAt, base: "trunk" }]
          : [],
      );
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11", repo: "greg/watchtower" }]]);
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "trunk" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to trunk`]);
    });

    // The URL has the name of the target repo before a rename: the PR is of the target repo (WT-691).
    describe("whose URL has an old name of the target repo", () => {
      const old = "https://github.com/buzdyk/oldname/pull/4";
      function renamed() {
        const ctx = other([watchRow({ prUrl: old })]);
        ctx.github.repoInfo.mockResolvedValue({ fullName: "buzdyk/hapsland", gitHubName: "buzdyk/hapsland", defaultBranch: "main" });
        return ctx;
      }

      it("not retarget an open PR on prBase when a PR from prBase merged into the default branch", async () => {
        const { fake, runner, github, lines } = renamed();
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
        github.branchPrs.mockImplementation(async ({ branch }) =>
          branch === "develop" ? [{ url: "https://github.com/buzdyk/hapsland/pull/2", state: "MERGED", mergedAt: landedAt, base: "main" }] : [],
        );
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/oldname" });
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      });

      it("end the watch of a PR that merged into prBase, and walk the chain in root", async () => {
        const { fake, runner, github, later } = renamed();
        github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl: old, mergedAt });
        fake.inProgress.list.mockResolvedValue([watchRow({ id: "w2", prUrl: old })]);
        github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        chain(github, "OPEN");
        later();
        await runner.checkMergedPrs();
        expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11" }]]);
        expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: old, base: "develop" });
      });

      it("not retarget and not end the watch, with one line, when the runner cannot read the current name", async () => {
        const { fake, runner, github, lines, later } = other([watchRow({ prUrl: old })]);
        github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
        await runner.checkMergedPrs();
        later();
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledTimes(2);
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual(["merged check WT-12: Error: gh api failed: HTTP 502"]);
      });
    });
  });

  // ADR 0024: the poll also covers each watch with waiting checks (WT-656).
  describe("with waiting checks", () => {
    const repos = fixedRepos("buzdyk/watchtower");
    const doneAt = "2026-10-28T08:00:00.000Z";
    const waiting = (over: Partial<WaitingChecks> = {}): WaitingChecks => ({ watchId: "w5", prUrl, doneAt, prMergedAt: null, ...over });
    const dropped = (reason: string) => [checkOf({ watchId: "w5", status: "dropped", resultBody: reason })];
    // A poll with no open watch, and these watches with waiting checks.
    function poll(items: WaitingChecks[], r: RunnerDeps["repos"] = repos) {
      const ctx = open([], r);
      ctx.fake.checks.waiting.mockResolvedValue(items);
      return ctx;
    }

    it("drop the checks of a PR in another repo than the target repo of the WT runner, open or done, with a read of the repo name and no read of the PR", async () => {
      const other = "https://github.com/Buzdyk/Hapsland/pull/3";
      const { fake, runner, github, lines } = poll([waiting({ prUrl: other }), waiting({ watchId: "w6", prUrl: other, doneAt: null })], fixedRepos("buzdyk/watchtower"));
      fake.watches.dropChecks.mockResolvedValueOnce(dropped("other"));
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/hapsland" });
      expect(github.prState).not.toHaveBeenCalled();
      expect(fake.watches.setPr).not.toHaveBeenCalled();
      expect(fake.watches.dropChecks.mock.calls).toEqual([
        ["w5", { prUrl: other, reason: "other-repo" }],
        ["w6", { prUrl: other, reason: "other-repo" }],
      ]);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check watch w5: ${other} is in another repo than Watch Tower, so the runner dropped 1 waiting release check`]);
    });

    // A deleted repo, a repo that the token cannot read, or a wrong owner: a check of that PR must not wait forever (WT-691).
    it("drop the checks of a PR whose repo gives 404, with no read of the PR and no new URL", async () => {
      const gone = "https://github.com/buzdyk/gone/pull/3";
      const { fake, runner, github } = poll([waiting({ prUrl: gone })]);
      github.repoInfo.mockResolvedValue(null);
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/gone" });
      expect(fake.watches.dropChecks).toHaveBeenCalledWith("w5", { prUrl: gone, reason: "other-repo" });
      expect(fake.watches.setPr).not.toHaveBeenCalled();
      expect(github.prState).not.toHaveBeenCalled();
    });

    describe("of a PR whose URL has an old name of the target repo", () => {
      const old = "https://github.com/Buzdyk/OldName/pull/9";
      function renamed(items: WaitingChecks[]) {
        const ctx = poll(items);
        ctx.github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "develop" });
        ctx.fake.watches.get.mockImplementation(async (id) => watchWithRuns({ id, prUrl: old, prOpenedAt: PR_OPENED_AT }));
        return ctx;
      }

      it("set the URL with the current name, keep prOpenedAt, drop nothing, and then apply the rows of the PR", async () => {
        const { fake, runner, github, lines } = renamed([waiting({ prUrl: old })]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/oldname" });
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(fake.watches.setPr).toHaveBeenCalledWith("w5", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: old });
        expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
        expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl, mergedAt });
        expect(lines[0]).toBe(`merged check watch w5: the repo of ${old} is now buzdyk/watchtower, so the watch gets the PR URL ${prUrl}`);
      });

      // The merge check reads the review rounds of an open watch by the repo of its URL. The watch gets the new URL
      // after it is done.
      it("set no URL for an open watch, drop nothing, and ask GitHub nothing more", async () => {
        const { fake, runner, github } = renamed([waiting({ prUrl: old, doneAt: null })]);
        await runner.checkMergedPrs();
        expect(fake.watches.setPr).not.toHaveBeenCalled();
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(github.prState).not.toHaveBeenCalled();
      });

      it("set the URL with the current name of a done watch whose merge is known, and ask GitHub nothing more", async () => {
        const { fake, runner, github } = renamed([waiting({ prUrl: old, prMergedAt: mergedAt })]);
        await runner.checkMergedPrs();
        expect(fake.watches.setPr).toHaveBeenCalledWith("w5", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: old });
        expect(github.prState).not.toHaveBeenCalled();
      });

      it("set no URL when the watch has another PR now", async () => {
        const { fake, runner } = renamed([waiting({ prUrl: old })]);
        fake.watches.get.mockImplementation(async (id) => watchWithRuns({ id, prUrl: "https://github.com/buzdyk/watchtower/pull/10" }));
        await runner.checkMergedPrs();
        expect(fake.watches.setPr).not.toHaveBeenCalled();
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
      });

      // A turn sets PR 10 after the read of the rename: the API writes nothing and gives the watch with PR 10 (WT-901).
      it("give no URL, log no rename and read no PR state when the setPr gives another PR", async () => {
        const { fake, runner, github, lines } = renamed([waiting({ prUrl: old })]);
        const other = "https://github.com/buzdyk/watchtower/pull/10";
        fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: other }));
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(fake.watches.setPr).toHaveBeenCalledWith("w5", { prUrl, openedAt: PR_OPENED_AT, expectedPrUrl: old });
        expect(github.prState).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      });

      // GitHub ignores the case of owner/repo, and the URL keeps the case that GitHub gives.
      it("set the URL with the current name as GitHub gives it, in its case", async () => {
        const { fake, runner, github } = renamed([waiting({ prUrl: old, prMergedAt: mergedAt })]);
        github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "Buzdyk/WatchTower", defaultBranch: "main" });
        await runner.checkMergedPrs();
        expect(fake.watches.setPr).toHaveBeenCalledWith("w5", { prUrl: "https://github.com/Buzdyk/WatchTower/pull/9", openedAt: PR_OPENED_AT, expectedPrUrl: old });
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
      });

      it("set no URL when the URL has the current name in another case, with no read of GitHub", async () => {
        const url = "https://github.com/Buzdyk/WatchTower/pull/9";
        const { fake, runner, github } = renamed([waiting({ prUrl: url, prMergedAt: mergedAt })]);
        fake.watches.get.mockImplementation(async (id) => watchWithRuns({ id, prUrl: url, prOpenedAt: PR_OPENED_AT }));
        await runner.checkMergedPrs();
        expect(github.repoInfo).not.toHaveBeenCalled();
        expect(fake.watches.setPr).not.toHaveBeenCalled();
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
      });

      it("drop nothing and set no URL, with one line, when the runner cannot read the current name", async () => {
        const { fake, runner, github, lines, later } = poll([waiting({ prUrl: old })]);
        github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
        await runner.checkMergedPrs();
        later();
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledTimes(2);
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(fake.watches.setPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual(["merged check watch w5: Error: gh api failed: HTTP 502"]);
      });
    });

    it("poll no waiting check in the runner of a team other than WT", async () => {
      const ctx = open([], repos, undefined, "NS");
      ctx.fake.checks.waiting.mockResolvedValue([waiting({ prUrl: "https://github.com/buzdyk/hapsland/pull/3" }), waiting()]);
      await ctx.runner.checkMergedPrs();
      expect(ctx.fake.checks.waiting).not.toHaveBeenCalled();
      expect(ctx.fake.watches.dropChecks).not.toHaveBeenCalled();
      expect(ctx.github.prState).not.toHaveBeenCalled();
    });

    // Each pass reads the target again after its list, not only at startup (WT-900).
    describe("after a rename of the target while the runner runs", () => {
      const renamedUrl = "https://github.com/VibeGarage/WatchTower/pull/9";
      function moved(items: WaitingChecks[]) {
        const r = fixedRepos("buzdyk/watchtower");
        const ctx = poll(items, r);
        ctx.github.repoInfo.mockResolvedValue({ fullName: "vibegarage/watchtower", gitHubName: "VibeGarage/WatchTower", defaultBranch: "trunk" });
        r.set("vibegarage/watchtower");
        return { ...ctx, repos: r };
      }

      it("keep the waiting checks of a done watch with the new name, and baseOf gives prBase for it", async () => {
        const { fake, runner, github, repos: r } = moved([waiting({ prUrl: renamedUrl })]);
        // A PR that merged into prBase: baseOf with the default branch trunk of the "other" repo would follow a chain.
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(r.read).toHaveBeenCalledTimes(1);
        expect(r.target()).toBe("vibegarage/watchtower");
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(fake.watches.setPr).not.toHaveBeenCalled();
        expect(github.branchPrs).not.toHaveBeenCalled();
        expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl: renamedUrl, mergedAt });
      });

      it("land a stacked PR with the new name through its chain into prBase, not into the default branch of another repo", async () => {
        const landedAt = "2026-10-28T10:00:00.000Z";
        const { fake, runner, github } = moved([waiting({ prUrl: renamedUrl })]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
        github.branchPrs.mockImplementation(async ({ branch }) =>
          branch === "greg/wt-11" ? [{ url: "https://github.com/vibegarage/watchtower/pull/8", state: "MERGED", mergedAt: landedAt, base: "main" }] : [],
        );
        await runner.checkMergedPrs();
        expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11" });
        expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl: renamedUrl, mergedAt: landedAt });
      });

      it("read the target once in the pass, and read no repo for a URL with the name of the target", async () => {
        const r = fixedRepos("buzdyk/watchtower");
        const { fake, runner, github } = poll([waiting()], r);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(r.read).toHaveBeenCalledTimes(1);
        expect(github.repoInfo).not.toHaveBeenCalled();
        expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl, mergedAt });
      });

      it("drop the checks of another repo only after a read of the target in the pass that gives no new name", async () => {
        const other = "https://github.com/buzdyk/hapsland/pull/3";
        const r = fixedRepos("buzdyk/watchtower");
        const { fake, runner, github } = poll([waiting({ prUrl: other })], r);
        github.repoInfo.mockResolvedValue({ fullName: "buzdyk/hapsland", gitHubName: "buzdyk/hapsland", defaultBranch: "main" });
        await runner.checkMergedPrs();
        expect(r.read).toHaveBeenCalledTimes(1);
        expect(fake.watches.dropChecks).toHaveBeenCalledWith("w5", { prUrl: other, reason: "other-repo" });
      });

      it.each(["failed", "waited"] as const)(
        "drop nothing and retarget nothing in a pass whose read %s, and keep the checks of the new name in a later pass whose read works",
        async (outcome) => {
          const r = fixedRepos("buzdyk/watchtower");
          const ctx = open([watchRow({ id: "w1", prUrl: renamedUrl })], r);
          const { fake, runner, github, lines, later } = ctx;
          fake.checks.waiting.mockResolvedValue([waiting({ prUrl: renamedUrl })]);
          github.repoInfo.mockResolvedValue({ fullName: "vibegarage/watchtower", gitHubName: "VibeGarage/WatchTower", defaultBranch: "trunk" });
          // An open PR on prBase whose base PR landed in the default branch of the "other" repo: a retarget if stale.
          github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
          github.branchPrs.mockResolvedValue([{ url: "https://github.com/vibegarage/watchtower/pull/2", state: "MERGED", mergedAt, base: "trunk" }]);
          r.set("vibegarage/watchtower");
          r.mode(outcome);
          await runner.checkMergedPrs();
          expect(fake.watches.dropChecks).not.toHaveBeenCalled();
          expect(github.retargetPr).not.toHaveBeenCalled();
          expect(r.target()).toBe("buzdyk/watchtower");
          const why = outcome === "failed" ? "failed" : "waits for the end of its minute";
          const stale = `the read of the GitHub repo of the origin of WATCHTOWER_REPO in this pass ${why}, so the runner cannot tell if ${renamedUrl} is in the target repo`;
          expect(lines).toEqual([`merged check WT-12: Error: ${stale}`, `merged check watch w5: ${stale}, so its checks wait for the next check`]);
          r.mode("ok");
          later();
          await runner.checkMergedPrs();
          expect(r.target()).toBe("vibegarage/watchtower");
          expect(fake.watches.dropChecks).not.toHaveBeenCalled();
          expect(github.retargetPr).not.toHaveBeenCalled();
        },
      );

      it("drop the checks of each watch of another repo in one pass, with one read of the target", async () => {
        const r = fixedRepos("buzdyk/watchtower");
        const items = ["w5", "w6", "w7"].map((id, i) => waiting({ watchId: id, prUrl: `https://github.com/acme/repo${i}/pull/3` }));
        const { fake, runner, github } = poll(items, r);
        github.repoInfo.mockImplementation(async ({ repo }) => ({ fullName: repo, gitHubName: repo, defaultBranch: "main" }));
        await runner.checkMergedPrs();
        expect(r.read).toHaveBeenCalledTimes(1);
        expect(fake.watches.dropChecks.mock.calls.map(([id]) => id)).toEqual(["w5", "w6", "w7"]);
      });

      // N1 of the review: each watch URL still has the old name, so no PR is a mismatch, and only the read of the pass
      // gives the new target.
      it("set the URL with the new name on a done watch with the old name after a read of the pass, with no mismatch first", async () => {
        const r = fixedRepos("buzdyk/watchtower");
        const { fake, runner, github } = poll([waiting({ prMergedAt: mergedAt })], r);
        github.repoInfo.mockResolvedValue({ fullName: "vibegarage/watchtower", gitHubName: "VibeGarage/WatchTower", defaultBranch: "main" });
        fake.watches.get.mockImplementation(async (id) => watchWithRuns({ id, prUrl, prOpenedAt: PR_OPENED_AT }));
        r.set("vibegarage/watchtower");
        await runner.checkMergedPrs();
        expect(r.target()).toBe("vibegarage/watchtower");
        expect(fake.watches.dropChecks).not.toHaveBeenCalled();
        expect(fake.watches.setPr).toHaveBeenCalledWith("w5", { prUrl: renamedUrl, openedAt: PR_OPENED_AT, expectedPrUrl: prUrl });
      });

      it("read the target in a pass with a null target at the start, so that target() gives it to the runner report and the test tools", async () => {
        const r = fixedRepos(null);
        const { runner } = poll([waiting()], r);
        r.set("buzdyk/watchtower");
        await runner.checkMergedPrs();
        expect(r.read).toHaveBeenCalledTimes(1);
        expect(r.target()).toBe("buzdyk/watchtower");
      });
    });

    it("drop nothing for another repo when the runner cannot read its repo", async () => {
      const other = "https://github.com/buzdyk/hapsland/pull/3";
      const { fake, runner } = poll([waiting({ prUrl: other, doneAt: null })], fixedRepos(null));
      await runner.checkMergedPrs();
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
    });

    it("report the close of a done watch whose PR closed to its PR log, then drop its checks", async () => {
      const { fake, runner, github, lines } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
      fake.watches.dropChecks.mockResolvedValueOnce(dropped("closed"));
      await runner.checkMergedPrs();
      expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
      expect(fake.watches.prState).toHaveBeenCalledExactlyOnceWith("w5", { prUrl, state: "closed", at: expect.stringMatching(/Z$/) });
      expect(fake.watches.prState.mock.invocationCallOrder[0]).toBeLessThan(fake.watches.dropChecks.mock.invocationCallOrder[0]!);
      expect(fake.watches.dropChecks).toHaveBeenCalledWith("w5", { prUrl, reason: "closed" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check watch w5: ${prUrl} closed without a merge, so the runner dropped 1 waiting release check`]);
    });

    it("keep the checks of a done watch whose PR closed when the report of the close fails, and report again at the next poll", async () => {
      const { fake, runner, github, lines, later } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
      fake.watches.prState.mockRejectedValueOnce(new Error("down"));
      await runner.checkMergedPrs();
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check watch w5: report of ${prUrl} closed: Error: down`]);
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.prState).toHaveBeenCalledTimes(2);
      expect(fake.watches.dropChecks).toHaveBeenCalledWith("w5", { prUrl, reason: "closed" });
    });

    it("drop nothing for an open watch whose PR closed: the user can reopen the PR", async () => {
      const { fake, runner, github } = poll([waiting({ doneAt: null })]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
      await runner.checkMergedPrs();
      expect(github.prState).not.toHaveBeenCalled();
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
    });

    it("set prMergedAt of a done watch whose PR merged into the base, and the watch stays done", async () => {
      const { fake, runner, github, lines } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      fake.watches.merged.mockImplementation(async (id, input) => ({
        watch: { id, issue: "WT-12", team: "WT", createdAt: doneAt, doneAt, prUrl, prOpenedAt: doneAt, prMergedAt: input.mergedAt, mergeDoneAt: null, mergeVerdict: null, startedBy: null, startedVia: null, fullHandoff: false, testPr: false },
        blocked: null,
      }));
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl, mergedAt });
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
      expect(fake.watches.done).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check watch w5: ${prUrl} of the done watch merged, so a release after the merge starts its release checks`]);
    });

    it("set prMergedAt of a done watch whose stacked PR landed through its chain, with the time of the landing", async () => {
      const landedAt = "2026-10-28T10:00:00.000Z";
      const { fake, runner, github } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      github.branchPrs.mockImplementation(async ({ branch }) =>
        branch === "greg/wt-11" ? [{ url: "https://github.com/buzdyk/watchtower/pull/8", state: "MERGED", mergedAt: landedAt, base: "main" }] : [],
      );
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11" });
      expect(fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl, mergedAt: landedAt });
    });

    it("compare with prBase when the runner cannot read the target repo", async () => {
      const ctx = setup({ queue: [], mergeMain: "never", repos: fixedRepos(null), prBase: "develop" });
      ctx.fake.inProgress.list.mockResolvedValue([]);
      ctx.fake.checks.waiting.mockResolvedValue([waiting()]);
      ctx.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
      await ctx.runner.checkMergedPrs();
      expect(ctx.github.repoInfo).not.toHaveBeenCalled();
      expect(ctx.fake.watches.merged).toHaveBeenCalledWith("w5", { prUrl, mergedAt });
    });

    it("ask GitHub for no default branch for a PR of the target repo: its base is prBase", async () => {
      const { runner, github } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      await runner.checkMergedPrs();
      expect(github.repoInfo).not.toHaveBeenCalled();
    });

    it("set nothing for a stacked PR whose chain did not land, and log the reason once", async () => {
      const { fake, runner, github, lines, later } = poll([waiting()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check watch w5: ${prUrl} merged into greg/wt-11, but its release checks wait: greg/wt-11 has no PR`]);
    });

    it("do nothing for a done watch whose PR is open, also on another base: no retarget", async () => {
      const { fake, runner, github, lines } = poll([waiting(), waiting({ watchId: "w6" })]);
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      await runner.checkMergedPrs();
      expect(github.prState).toHaveBeenCalledTimes(2);
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("ask GitHub nothing for a done watch whose merge the API has, or an open watch in the repo of Watch Tower", async () => {
      const { fake, runner, github } = poll([waiting({ prMergedAt: mergedAt }), waiting({ watchId: "w6", doneAt: null }), waiting({ watchId: "w7", prUrl: null })]);
      await runner.checkMergedPrs();
      expect(github.prState).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(fake.watches.dropChecks).not.toHaveBeenCalled();
    });

    it("poll the waiting checks after the open watches, also when the list of open watches fails, and log a failure", async () => {
      const { fake, runner, github, lines, later } = poll([waiting()]);
      fake.inProgress.list.mockRejectedValueOnce(new Error("503"));
      github.prState.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 502"));
      await runner.checkMergedPrs();
      expect(lines).toEqual(["merged check: Error: 503", "merged check watch w5: Error: gh pr view failed: HTTP 502"]);
      fake.checks.waiting.mockRejectedValueOnce(new Error("500"));
      later();
      await runner.checkMergedPrs();
      expect(lines.at(-1)).toBe("merged check of waiting checks: Error: 500");
    });

    it("log a failure again after a poll without it: a clean poll, or a poll whose list has no watch", async () => {
      const line = "merged check watch w5: Error: gh pr view failed: HTTP 502";
      const { fake, runner, github, lines, later } = poll([waiting()]);
      github.prState.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 502"));
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      github.prState.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 502"));
      for (let i = 0; i < 3; i++) {
        await runner.checkMergedPrs();
        later();
      }
      expect(lines).toEqual([line, line]);
      // The list leaves out w5 once, and then has it again.
      github.prState.mockRejectedValue(new Error("gh pr view failed: HTTP 502"));
      fake.checks.waiting.mockResolvedValueOnce([]);
      for (let i = 0; i < 2; i++) {
        await runner.checkMergedPrs();
        later();
      }
      expect(lines).toEqual([line, line, line]);
    });
  });
});

describe("the primary checkout", () => {
  const scoping = issue({ status: "Scoping" });

  it("updates before a scoping run starts its agent", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.options.cwd).toBe("/repo");
  });

  // make worktree skips its own fetch: the runner fetches in the root in the queue of the fetches, so that two
  // fetches do not lock the same ref.
  it("makes the worktree of a dev run only after an update of the checkout settles, and with fetched", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "current", commit: "3333333cccc" };
    });
    const { runner, linear, worktrees, github, calls } = setup({ checkout });
    const update = runner.updateCheckout(true);
    await runner.claim();
    await vi.waitFor(() => expect(linear.getIssue).toHaveBeenCalledWith("WT-12"));
    await settled();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    pending.resolve();
    await update;
    await runner.idle();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }]]);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(github.fetch.mock.invocationCallOrder[0]!);
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(worktrees.ensureWorktree.mock.invocationCallOrder[0]!);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(calls).toHaveLength(1);
  });

  it("logs a failed fetch before make worktree as a WARN line, and makes the worktree on the refs that it has", async () => {
    const log = vi.fn();
    const { runner, worktrees, github, calls, runUpdates } = setup({ log, env: { GH_TOKEN: "ghp_secret" } });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: cannot lock ref ghp_secret"));
    await runner.claim();
    await runner.idle();
    expect(log).toHaveBeenCalledWith("make worktree NAME=wt-12: WARN: git fetch origin failed: git fetch failed: cannot lock ref [redacted]");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(calls).toHaveLength(1);
    expect(runUpdates().filter(([, u]) => (u as { status?: string }).status === "failed")).toEqual([]);
  });

  it("pushes for open_pr only after an update of the checkout settles: the push writes the refs of origin", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "current", commit: "3333333cccc" };
    });
    let pushedBeforeUpdate: boolean | undefined;
    const { runner, github } = setup({
      checkout,
      script: async function* ({ call }) {
        yield init("sdk-1");
        const update = runner.updateCheckout(true);
        const open = call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await settled();
        pushedBeforeUpdate = github.push.mock.calls.length > 0;
        pending.resolve();
        await update;
        await open;
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(pushedBeforeUpdate).toBe(false);
    expect(github.push).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder.at(-1)).toBeLessThan(github.push.mock.invocationCallOrder[0]!);
  });

  it("gives the masked error of a failed fetch in the error of the run when make worktree then fails", async () => {
    const { runner, worktrees, github, calls, runUpdates } = setup({ env: { GH_TOKEN: "ghp_secret" } });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: cannot lock ref ghp_secret"));
    worktrees.ensureWorktree.mockRejectedValueOnce(new Error("BASE 'origin/x' is not a commit."));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().filter(([, u]) => (u as { status?: string }).status === "failed")).toEqual([
      [
        "run1",
        {
          status: "failed",
          error: "BASE 'origin/x' is not a commit. (before make worktree, git fetch origin failed: git fetch failed: cannot lock ref [redacted])",
          runner: RUNNER_ID,
        },
      ],
    ]);
  });

  it("does not update for a run in a worktree", async () => {
    const checkout = fakeCheckout();
    const { runner } = setup({ checkout });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).not.toHaveBeenCalled();
  });

  it("does not update while a turn runs in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    const { runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    checkout.update.mockClear();
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
    gate.resolve();
    await runner.idle();
    await runner.updateCheckout(true);
    expect(checkout.update).toHaveBeenCalledTimes(1);
  });

  it("reports a skip, and fast-forwards nothing, while a turn runs in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    checkout.update.mockClear();
    fake.checkout.report.mockClear();
    await runner.updateCheckout(true);
    await vi.waitFor(() =>
      expect(fake.checkout.report).toHaveBeenCalledWith({
        status: "skipped",
        base: "main",
        commit: "3333333cccc",
        behind: 2,
        reason: "a turn runs in the checkout",
      }, WT),
    );
    expect(checkout.check).toHaveBeenCalledWith("a turn runs in the checkout");
    expect(checkout.update).not.toHaveBeenCalled();
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.stop();
  });

  it("checks at most once in checkoutMs during a turn in the checkout", async () => {
    const checkout = fakeCheckout();
    const gate = deferred();
    const started = deferred();
    let clock = 1_000_000;
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      checkoutMs: 60_000,
      now: () => clock,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    // The update before the run is older than checkoutMs, so the serve tick checks the checkout.
    clock += 60_000;
    await runner.updateCheckout();
    await vi.waitFor(() => expect(checkout.check).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "a turn runs in the checkout" }), WT));
    await settled();
    await runner.updateCheckout();
    await settled();
    expect(checkout.check).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.stop();
  });

  it("starts the update only after a check that runs ends", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    await runner.updateCheckout(true);
    expect(checkout.check).toHaveBeenCalledTimes(1);
    gate.resolve();
    await runner.idle();
    checkout.update.mockClear();
    const update = runner.updateCheckout(true);
    await settled();
    expect(checkout.update).not.toHaveBeenCalled();
    fetch.resolve();
    await update;
    expect(checkout.update).toHaveBeenCalledTimes(1);
    await runner.stop();
  });

  it("stop waits for a check that runs", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { fake, runner } = setup({
      found: scoping,
      checkout,
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    await runner.updateCheckout(true);
    expect(checkout.check).toHaveBeenCalledTimes(1);
    fake.checkout.report.mockClear();
    gate.resolve();
    let stopped = false;
    const stop = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    fetch.resolve();
    await stop;
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "a turn runs in the checkout" }), WT);
  });

  it("does not hold a turn in the checkout while a check runs", async () => {
    const checkout = fakeCheckout();
    const fetch = deferred();
    checkout.check.mockImplementation(async (reason) => {
      await fetch.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const gate = deferred();
    const started = deferred();
    const { fake, runner, calls } = setup({
      found: scoping,
      checkout,
      maxRuns: 2,
      queue: [run({ id: "r1", issue: "WT-1" })],
      script: async function* () {
        yield init("sdk-1");
        started.resolve();
        await gate.promise;
        yield result();
      },
    });
    await runner.claim();
    await started.promise;
    // The second run starts while the turn of the first runs in the checkout: it starts a check, and its
    // agent does not wait for the check.
    fake.runs.claim.mockResolvedValueOnce(run({ id: "r2", issue: "WT-2" }));
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(checkout.check).toHaveBeenCalledTimes(1);
    fetch.resolve();
    gate.resolve();
    await runner.stop();
  });

  it("starts a turn in the checkout only after an update that runs ends", async () => {
    const pending = deferred();
    const order: string[] = [];
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      order.push("update");
      return { status: "current", commit: "3333333cccc" };
    });
    const { fake, runner, stored } = setup({
      checkout,
      script: async function* () {
        order.push("agent");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "scoping" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    const update = runner.updateCheckout(true);
    await runner.poll();
    // The turn starts after the change to running. Its agent waits for the update.
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }));
    await settled();
    expect(order).toEqual([]);
    pending.resolve();
    await update;
    await runner.idle();
    expect(order).toEqual(["update", "agent"]);
  });

  it("starts a turn in the checkout after an update whose docker compose ls timed out", async () => {
    const hung = deferred();
    const order: string[] = [];
    // A docker that hangs until execFile kills it at the timeout. Git answers at once.
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") {
        await hung.promise;
        order.push("docker killed");
        throw Object.assign(new Error("Command failed: docker compose ls --format json"), { killed: true, signal: null, code: 255 });
      }
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : `${args[1] === "HEAD" ? "1111111aaaa" : "2222222bbbb"}\n`, stderr: "" };
      if (args[0] === "rev-list") return { stdout: "3\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, stored } = setup({
      checkout,
      script: async function* () {
        order.push("agent");
        yield result();
      },
    });
    fake.runs.get.mockResolvedValue(stored({ kind: "scoping" }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    const update = runner.updateCheckout(true);
    await runner.poll();
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) }));
    await settled();
    expect(order).toEqual([]);
    hung.resolve();
    await update;
    await runner.idle();
    // blocked() throws at the timeout. The error is a blocker, so docker runs one time and the agent
    // does not wait for the fetch.
    expect(order).toEqual(["docker killed", "agent"]);
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 3,
      reason: "docker compose ls timed out after 15s",
    }, WT);
    const steps = exec.mock.calls.map(([file, args]) => (file === "docker" ? "docker" : args[0]));
    expect(steps.filter((step) => step === "docker")).toHaveLength(1);
    expect(steps.indexOf("fetch")).toBeLessThan(steps.indexOf("rev-list"));
    expect(steps).not.toContain("merge");
  });

  it("skips a checkout at origin/main when the read of the stacks times out, and starts the agent before the fetch settles", async () => {
    const fetched = deferred();
    // A docker that execFile kills at the timeout. HEAD is at origin/main, and the fetch waits for fetched.
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") {
        throw Object.assign(new Error("Command failed: docker compose ls --format json"), { killed: true, signal: null, code: 255 });
      }
      if (args[0] === "fetch") await fetched.promise;
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : "1111111aaaa\n", stderr: "" };
      if (args[0] === "rev-list") return { stdout: "0\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.idle();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledTimes(1);
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 0,
      reason: "docker compose ls timed out after 15s",
    }, WT);
  });

  // A git that answers at once, except a fetch that waits for fetched. Docker lists a stack of the checkout that is up.
  function stackUpExec(fetched: Promise<void>, fetchError?: Error) {
    return vi.fn<ExecFn>(async (file, args) => {
      if (file === "docker") return { stdout: JSON.stringify([{ Name: "watchtower", Status: "running(3)", ConfigFiles: "/repo/compose.yaml" }]), stderr: "" };
      if (args[0] === "fetch") {
        await fetched;
        if (fetchError) throw fetchError;
      }
      if (args[0] === "rev-parse") return { stdout: args[1] === "--abbrev-ref" ? "main\n" : `${args[1] === "HEAD" ? "1111111aaaa" : "2222222bbbb"}\n`, stderr: "" };
      if (args[0] === "rev-list") return { stdout: "3\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
  }

  it("starts a scoping run before the fetch settles when a compose stack of the checkout is up, and reports the count after the fetch", async () => {
    const fetched = deferred();
    const exec = stackUpExec(fetched.promise);
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.idle();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: 3,
      reason: "a compose stack of the checkout is up, and new files would restart it",
    }, WT);
    expect(exec.mock.calls.map(([, args]) => args[0])).not.toContain("merge");
  });

  it("returns at once on a local blocker when the fetch fails, and reports a skip with no count and the error of the fetch", async () => {
    const fetched = deferred();
    const exec = stackUpExec(fetched.promise, Object.assign(new Error("exit 128"), { stderr: "fatal: unable to access" }));
    const checkout = createCheckout({ repo: "/repo", base: "main", env: { PATH: "/bin" }, exec });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    expect(fake.checkout.report).not.toHaveBeenCalled();
    fetched.resolve();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith({
      status: "skipped",
      base: "main",
      commit: "1111111aaaa",
      behind: null,
      reason: "a compose stack of the checkout is up, and new files would restart it; git fetch failed: fatal: unable to access",
    }, WT);
  });

  it("runs the skip of a local blocker in the queue of the fetches, and starts no second update while it runs", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockResolvedValue("the checkout has uncommitted changes");
    checkout.skip.mockImplementation(async (reason) => {
      await pending.promise;
      return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
    });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    expect(checkout.skip).toHaveBeenCalledTimes(1);
    expect(checkout.update).not.toHaveBeenCalled();
    let stopped = false;
    const stop = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    pending.resolve();
    await stop;
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "the checkout has uncommitted changes", behind: 2 }), WT);
  });

  it("waits for the fetch and the update when no local blocker stops the fast-forward", async () => {
    const pending = deferred();
    const checkout = fakeCheckout(async () => {
      await pending.promise;
      return { status: "updated", from: "1111111aaaa", to: "2222222bbbb" };
    });
    const { runner } = setup({ checkout });
    let done = false;
    const update = runner.updateCheckout(true).then(() => (done = true));
    await settled();
    expect(checkout.blocked).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    pending.resolve();
    await update;
    expect(checkout.skip).not.toHaveBeenCalled();
    expect(checkout.update).toHaveBeenCalledTimes(1);
  });

  it("returns at once when the read of the local blockers fails, and skips with the error in the queue of the fetches", async () => {
    const pending = deferred();
    const checkout = fakeCheckout();
    checkout.blocked.mockRejectedValue(new Error("docker compose ls timed out after 15s"));
    checkout.skip.mockImplementation(async (reason) => {
      await pending.promise;
      return { status: "skipped", reason, commit: "1111111aaaa", behind: 3 };
    });
    const { fake, runner } = setup({ checkout });
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
    expect(checkout.skip).toHaveBeenCalledWith("docker compose ls timed out after 15s", true);
    expect(fake.checkout.report).not.toHaveBeenCalled();
    pending.resolve();
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith(expect.objectContaining({ reason: "docker compose ls timed out after 15s", behind: 3 }), WT);
  });

  it("updates at most once in checkoutMs on the serve tick, and logs a skip with the same reason once", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout(async () => ({
      status: "skipped",
      reason: "the checkout has uncommitted changes",
      commit: "1111111aaaa",
      behind: 2,
    }));
    const { runner } = setup({ checkout, log });
    await runner.updateCheckout();
    await runner.updateCheckout();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    await runner.updateCheckout(true);
    expect(checkout.update).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.filter(([line]) => String(line).startsWith("checkout:"))).toEqual([
      ["checkout: not updated: the checkout has uncommitted changes"],
    ]);
  });

  it("updates on the serve tick after the clock steps back past the last update", async () => {
    const clock = { now: 100_000 };
    const checkout = fakeCheckout(async () => ({ status: "current", commit: "1111111aaaa" }));
    const { runner } = setup({ checkout, now: () => clock.now, checkoutMs: 60_000 });
    await runner.updateCheckout();
    clock.now = 1000;
    await runner.updateCheckout();
    expect(checkout.update).toHaveBeenCalledTimes(2);
  });

  it("logs a fast-forward with the short commits", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout(async () => ({ status: "updated", from: "1111111aaaa", to: "2222222bbbb" }));
    const { runner } = setup({ checkout, log });
    await runner.updateCheckout(true);
    expect(log).toHaveBeenCalledWith("checkout: fast-forwarded /repo from 1111111 to 2222222");
  });

  it("reports each update to the API, a skip too, with the base, the commit and the count", async () => {
    const results = [
      { status: "updated" as const, from: "1111111aaaa", to: "2222222bbbb" },
      { status: "current" as const, commit: "2222222bbbb" },
      { status: "skipped" as const, reason: "the checkout has uncommitted changes", commit: "2222222bbbb", behind: 4 },
      { status: "skipped" as const, reason: "fatal: not a git repository", commit: null, behind: null },
    ];
    const checkout = fakeCheckout();
    for (const r of results) checkout.update.mockResolvedValueOnce(r);
    const { fake, runner } = setup({ checkout });
    for (const _ of results) await runner.updateCheckout(true);
    await runner.stop();
    expect(fake.checkout.report.mock.calls.map(([input]) => input)).toEqual([
      { status: "updated", base: "main", commit: "2222222bbbb", behind: 0, reason: null },
      { status: "current", base: "main", commit: "2222222bbbb", behind: 0, reason: null },
      { status: "skipped", base: "main", commit: "2222222bbbb", behind: 4, reason: "the checkout has uncommitted changes" },
      { status: "skipped", base: "main", commit: null, behind: null, reason: "fatal: not a git repository" },
    ]);
  });

  it("reports the reason of a skip without the secret values", async () => {
    const checkout = fakeCheckout(async () => ({
      status: "skipped",
      reason: "git fetch failed: fatal: Authentication failed for token gh-secret-1",
      commit: "1111111aaaa",
      behind: null,
    }));
    const { fake, runner } = setup({ checkout, env: { GH_TOKEN: "gh-secret-1", PATH: "/bin" } });
    await runner.updateCheckout(true);
    await runner.stop();
    expect(fake.checkout.report).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "git fetch failed: fatal: Authentication failed for token [redacted]" }), WT,
    );
  });

  it("sends the reports one after the other, so the API keeps the newest", async () => {
    const checkout = fakeCheckout();
    checkout.update
      .mockResolvedValueOnce({ status: "current", commit: "1111111aaaa" })
      .mockResolvedValueOnce({ status: "current", commit: "2222222bbbb" });
    const { fake, runner } = setup({ checkout });
    const api = deferred();
    fake.checkout.report.mockImplementationOnce(async (input) => {
      await api.promise;
      return { report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } };
    });
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    await settled();
    expect(fake.checkout.report).toHaveBeenCalledTimes(1);
    api.resolve();
    await runner.stop();
    expect(fake.checkout.report.mock.calls.map(([input]) => input.commit)).toEqual(["1111111aaaa", "2222222bbbb"]);
  });

  it("logs a report that fails, and goes on", async () => {
    const log = vi.fn();
    const checkout = fakeCheckout();
    const { fake, runner } = setup({ checkout, log });
    fake.checkout.report.mockRejectedValueOnce(new Error("The API is down"));
    await runner.updateCheckout(true);
    await runner.updateCheckout(true);
    await runner.stop();
    expect(log).toHaveBeenCalledWith("checkout: report failed: Error: The API is down");
    expect(fake.checkout.report).toHaveBeenCalledTimes(2);
  });

  it("does not hold a turn in the checkout while a report waits for the API", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({ found: scoping, checkout });
    const api = deferred();
    fake.checkout.report.mockImplementationOnce(async (input) => {
      await api.promise;
      return { report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } };
    });
    await runner.claim();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    api.resolve();
    await runner.idle();
  });

  it("does not update after stop", async () => {
    const checkout = fakeCheckout();
    const { runner } = setup({ checkout });
    await runner.stop();
    await runner.updateCheckout(true);
    expect(checkout.update).not.toHaveBeenCalled();
  });

  // The fetch of a merge run waits in the queue of the fetches behind a fetch of the checkout. The
  // checkout fetch ends with a result or with an error: the merge run fetches after it in both cases.
  describe.each([
    { end: "ends", fail: false },
    { end: "fails", fail: true },
  ])("a merge run while a fetch of the checkout runs and then $end", ({ fail }) => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
    const mergeRun = run({ id: "r2", kind: "merge" });

    const error = "git fetch failed: cannot lock ref";
    const failure = `checkout: Error: ${error}`;

    // A checkout fetch that settles only when the test lets it go. It records its end before the error.
    function held() {
      const gate = deferred();
      const checkoutFetch = {
        release: gate.resolve,
        ended: false,
        settle: async () => {
          await gate.promise;
          checkoutFetch.ended = true;
          if (fail) throw new Error(error);
        },
      };
      return checkoutFetch;
    }

    // Each fetch of the merge run records if the checkout fetch has ended at its start.
    function recordFetches(s: ReturnType<typeof setup>, checkoutFetch: ReturnType<typeof held>) {
      const endedAtFetch: boolean[] = [];
      s.github.fetch.mockImplementation(async () => {
        endedAtFetch.push(checkoutFetch.ended);
      });
      return endedAtFetch;
    }

    // The merge run reads its issue just before the fetch in the root that comes before make worktree. After
    // settled(), a fetch that does not wait in the queue has started.
    async function expectNoFetch(s: ReturnType<typeof setup>, agents: number) {
      await vi.waitFor(() => expect(s.linear.getIssue).toHaveBeenCalledWith("WT-12"));
      await settled();
      expect(s.github.fetch).not.toHaveBeenCalled();
      expect(s.worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(s.calls).toHaveLength(agents);
    }

    it("fetches in its worktree and starts its agent only after an update of the checkout settles", async () => {
      const checkoutFetch = held();
      const checkout = fakeCheckout(async () => {
        await checkoutFetch.settle();
        return { status: "current", commit: "3333333cccc" };
      });
      const log = vi.fn();
      const s = setup({ queue: [mergeRun], found: issue({ status: "In Review" }), checkout, log });
      s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      const endedAtFetch = recordFetches(s, checkoutFetch);
      const update = s.runner.updateCheckout(true);
      await s.runner.claim();
      await expectNoFetch(s, 0);
      checkoutFetch.release();
      await update;
      await s.runner.idle();
      expect(checkout.update).toHaveBeenCalledTimes(1);
      expect(s.github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
      expect(endedAtFetch).toEqual([true, true]);
      expect(log.mock.calls.filter(([m]) => m === failure)).toHaveLength(fail ? 1 : 0);
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    });

    it("fetches in its worktree and starts its agent only after a check of the checkout during a turn settles", async () => {
      const checkoutFetch = held();
      const checkout = fakeCheckout();
      checkout.check.mockImplementation(async (reason) => {
        await checkoutFetch.settle();
        return { status: "skipped", reason, commit: "3333333cccc", behind: 2 };
      });
      const gate = deferred();
      const started = deferred();
      const log = vi.fn();
      const s = setup({
        found: scoping,
        checkout,
        log,
        maxRuns: 2,
        queue: [run({ id: "r1", issue: "WT-1" })],
        script: async function* ({ options }) {
          yield init("sdk-1");
          // Only the scoping run holds its turn in the checkout.
          if (options.cwd === "/repo") {
            started.resolve();
            await gate.promise;
          }
          yield result();
        },
      });
      s.fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      const endedAtFetch = recordFetches(s, checkoutFetch);
      // A failed assertion must not leave the turn or the checkout fetch open.
      try {
        await s.runner.claim();
        await started.promise;
        // The turn runs in the checkout: the update of the checkout is a check.
        await s.runner.updateCheckout(true);
        expect(checkout.check).toHaveBeenCalledTimes(1);
        s.fake.runs.claim.mockResolvedValueOnce(mergeRun);
        await s.runner.claim();
        await expectNoFetch(s, 1);
        checkoutFetch.release();
        await vi.waitFor(() => expect(s.calls).toHaveLength(2));
        expect(s.github.fetch.mock.calls).toEqual([[{ cwd: "/repo", signal: expect.any(AbortSignal) }], [{ cwd: "/repo/.worktrees/wt-12", signal: expect.any(AbortSignal) }]]);
        expect(endedAtFetch).toEqual([true, true]);
        expect(log.mock.calls.filter(([m]) => m === failure)).toHaveLength(fail ? 1 : 0);
        expect(s.calls[1]!.options.cwd).toBe("/repo/.worktrees/wt-12");
      } finally {
        checkoutFetch.release();
        gate.resolve();
        await s.runner.stop();
      }
    });
  });
});

describe("scoping runs", () => {
  it("run in the repo root without a worktree or a branch, keep the status, and wait for the publish", async () => {
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup({
      found: issue({ status: "Scoping" }),
      queue: [run()],
    });
    await runner.claim();
    await runner.idle();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.heartbeat).toHaveBeenCalledWith("run1");
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(runUpdates()).toEqual([
      ["run1", { worktree: null, branch: null, cwd: "/repo" }],
      ["run1", { sdkSessionId: "sdk-1" }],
      ["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("get only the read-only tools and the draft tools, with the default permissions and no secrets in the env", async () => {
    const { runner, calls } = setup({
      found: issue({ status: "Scoping" }),
      queue: [run()],
      env: { LINEAR_TOKEN: "x", PATH: "/bin" },
    });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.permissionMode).toBeUndefined();
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.allowedTools).toEqual(
      expect.arrayContaining([
        "Read",
        "mcp__watchtower__save_draft",
        "mcp__watchtower__drop_draft",
        "mcp__watchtower__get_draft",
        "mcp__watchtower__record_extraction",
      ]),
    );
    for (const name of [
      "Edit",
      "Write",
      "Bash",
      "mcp__watchtower__open_pr",
      "mcp__watchtower__hand_back",
      "mcp__watchtower__write_spec",
    ]) {
      expect(options.allowedTools).not.toContain(name);
    }
    expect(options.env).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", WATCHTOWER_RUN_ID: "run1", VITEST_MAX_WORKERS: "2" });
  });

  it("get the scoping prompt with the steps and the template", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()] });
    await runner.claim();
    await runner.idle();
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Issue: WT-12 Store the runs");
    expect(prompt).toContain("AGENTS.md");
    expect(prompt).toContain("docs/adrs/");
    expect(prompt).toContain("call ask_question");
    expect(prompt).toContain("Call save_draft for each document");
    expect(prompt).toContain("A save does not end the run.");
    expect(prompt).toContain(
      'New work inside the epic is a proposed child: call save_draft with action "create" and a ref "new-<slug>".',
    );
    expect(prompt).toContain("Work outside the epic is an extraction: call record_extraction.");
    expect(prompt).not.toContain("write_spec");
    expect(prompt).toContain("Call record_decision for a choice that you took without asking only when it departs from the spec");
    for (const heading of ["## What", "## Contract", "## Scope", "## Done when", "## Open"]) expect(prompt).toContain(heading);
  });

  it("list no questions of the issue to build the scoping prompt", async () => {
    const { fake, runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()] });
    await runner.claim();
    await runner.idle();
    expect(fake.questions.list).not.toHaveBeenCalled();
    expect(calls[0]!.prompt).not.toContain("Answered questions on this issue");
    expect(calls[0]!.prompt).not.toContain("Open questions on this issue");
  });

  it("get ask_question and record_decision", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }) });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.allowedTools).toEqual(
      expect.arrayContaining(["mcp__watchtower__ask_question", "mcp__watchtower__record_decision"]),
    );
  });

  it("open the draft with the parent and every child, and put each child in the prompt", async () => {
    const { fake, runner, calls, linear } = setup({ found: issue({ status: "Scoping" }) });
    linear.children.mockResolvedValueOnce([
      issue({ key: "WT-13", title: "Store the steps", description: "One row for each step.", updatedAt: "2026-10-22T09:13:00.000Z" }),
      issue({ key: "WT-14", title: "Show the runs", description: "", status: "Backlog", updatedAt: "2026-10-22T09:14:00.000Z" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(linear.children).toHaveBeenCalledWith("WT-12");
    expect(fake.drafts.open).toHaveBeenCalledWith("WT-12", {
      runId: "run1",
      members: [
        { key: "WT-12", updatedAt: "2026-10-22T09:00:00.000Z", textHash: textHash({ title: "Store the runs", description: "Keep each run in SQLite." }) },
        { key: "WT-13", updatedAt: "2026-10-22T09:13:00.000Z", textHash: textHash({ title: "Store the steps", description: "One row for each step." }) },
        { key: "WT-14", updatedAt: "2026-10-22T09:14:00.000Z", textHash: textHash({ title: "Show the runs", description: "" }) },
      ],
    });
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Scope them as one. Put the shared contracts in the parent spec, and let the children point to them.");
    expect(prompt).toContain("Parent:\n\nIssue: WT-12 Store the runs");
    expect(prompt).toContain("Child:\n\nIssue: WT-13 Store the steps\nStatus: Todo\n\nOne row for each step.");
    expect(prompt).toContain("Child:\n\nIssue: WT-14 Show the runs\nStatus: Backlog\n\nThe issue has no description.");
  });

  it("give a run on a child only that child", async () => {
    const { fake, runner, calls, linear } = setup({
      found: issue({ key: "WT-13", title: "Store the steps", status: "Scoping" }),
      queue: [run({ issue: "WT-13" })],
    });
    await runner.claim();
    await runner.idle();
    expect(linear.children).toHaveBeenCalledWith("WT-13");
    expect(fake.drafts.open).toHaveBeenCalledWith("WT-13", {
      runId: "run1",
      members: [
        { key: "WT-13", updatedAt: "2026-10-22T09:00:00.000Z", textHash: textHash({ title: "Store the steps", description: "Keep each run in SQLite." }) },
      ],
    });
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("The issue has no sub-issues. It is an epic without children.");
    expect(prompt).toContain("Issue: WT-13 Store the steps");
    expect(prompt).not.toContain("Child:");
  });

  it("fail the run when the draft does not open", async () => {
    const { fake, runner, calls, runUpdates } = setup({ found: issue({ status: "Scoping" }) });
    fake.drafts.open.mockRejectedValueOnce(new Error("HTTP 500"));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "HTTP 500", runner: RUNNER_ID }]);
  });

  it("go on after save_draft, and publish the draft when the turn ends", async () => {
    const { fake, runner, linear, runUpdates } = setup({
      found: issue({ status: "Scoping" }),
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        const res = await call("save_draft", { ref: "WT-12", action: "update", title: "Store the runs", markdown: spec });
        expect(res).not.toMatchObject({ isError: true });
        expect(options.hooks!.PostToolUse!.map((m) => m.matcher)).not.toContain("mcp__watchtower__save_draft");
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.drafts.save).toHaveBeenCalledWith("WT-12", expect.objectContaining({ ref: "WT-12", runId: "run1" }));
    // The run asks the API for the publish. The runner publishes on the scoping-complete wakeup, which ends
    // the run done. The turn writes nothing to Linear.
    expect(fake.drafts.complete).toHaveBeenCalledExactlyOnceWith("WT-12");
    expect(fake.drafts.published).not.toHaveBeenCalled();
    expect(linear.setDescription).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }]);
  });

  it("leave the run waiting for the user when the API refuses the publish, and log it", async () => {
    const logs: string[] = [];
    const { fake, runner, runUpdates } = setup({ found: issue({ status: "Scoping" }), log: (m) => logs.push(m) });
    fake.drafts.complete.mockRejectedValue(new ApiRequestError(409, { error: "ask the agent for the spec of WT-12 first" }));
    await runner.claim();
    await runner.idle();
    expect(fake.drafts.complete).toHaveBeenCalledOnce();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }]);
    expect(logs).toEqual([expect.stringMatching(/^auto-publish WT-12: .*ask the agent for the spec of WT-12 first/)]);
  });

  it("do not publish the draft while a chat message waits for the agent or a publish waits", async () => {
    const message = setup({ found: issue({ status: "Scoping" }) });
    message.fake.wakeups.pending.mockResolvedValue([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await message.runner.claim();
    await message.runner.idle();
    expect(message.fake.drafts.complete).not.toHaveBeenCalled();
    expect(message.runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }]);

    const publishing = setup({ found: issue({ status: "Scoping" }) });
    publishing.fake.drafts.get.mockResolvedValue(draft({ publishing: true }));
    await publishing.runner.claim();
    await publishing.runner.idle();
    expect(publishing.fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("end a turn after the publish done", async () => {
    const { fake, runner, runUpdates } = setup({ found: issue({ status: "Scoping" }) });
    fake.drafts.get.mockResolvedValue(draft({ completedAt: "2026-10-22T10:00:00.000Z" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: [] }]);
  });

  it("end a turn done when the draft is out of date, for example when the issue is closed", async () => {
    const { fake, runner, runUpdates } = setup({ found: issue({ status: "Scoping" }) });
    fake.drafts.get.mockResolvedValue(draft({ outdated: "WT-12 is Done in Linear" }));
    await runner.claim();
    await runner.idle();
    expect(fake.drafts.complete).not.toHaveBeenCalled();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: [] }]);
  });

  it("do not publish the draft when the run fails or waits for an answer", async () => {
    const failed = setup({
      found: issue({ status: "Scoping" }),
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_during_execution" });
      },
    });
    await failed.runner.claim();
    await failed.runner.idle();
    expect(failed.fake.drafts.complete).not.toHaveBeenCalled();

    const waiting = setup({
      found: issue({ status: "Scoping" }),
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("ask_question", {
          question: "Which store?",
          options: [
            { key: "a", label: "SQLite" },
            { key: "b", label: "Postgres" },
          ],
          recommendation: "a",
        });
        yield result();
      },
    });
    await waiting.runner.claim();
    await waiting.runner.idle();
    expect(waiting.fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("leave the run waiting when the draft does not load, and log it", async () => {
    const logs: string[] = [];
    const { fake, runner, runUpdates } = setup({ found: issue({ status: "Scoping" }), log: (m) => logs.push(m) });
    fake.drafts.get.mockRejectedValue(new Error("HTTP 500"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: [] }]);
    expect(logs).toEqual(["read draft WT-12: Error: HTTP 500"]);
  });

  it("get the draft tools again after a restart, in the repo root, with a new turn for each query call", async () => {
    const { fake, runner, calls, stored } = setup({
      queue: [run({ kind: "scoping" })],
      found: issue({ status: "Scoping" }),
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("save_draft", { ref: "WT-12", action: "update", title: "Store the runs", markdown: spec });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "scoping", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls[1]!.options.cwd).toBe("/repo");
    expect(calls[1]!.options.allowedTools).toEqual(
      expect.arrayContaining(["mcp__watchtower__save_draft", "mcp__watchtower__ask_question"]),
    );
    const turns = fake.drafts.save.mock.calls.map(([, input]) => input.turn);
    expect(turns).toHaveLength(2);
    expect(turns[0]).not.toBe(turns[1]);
    // The resume opens no second draft.
    expect(fake.drafts.open).toHaveBeenCalledTimes(1);
  });
});

describe("watches", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  // The next turn of a scoping run on WT-7, after the loads of the draft of WT-7 give this answer.
  async function nextTurn(answer: (get: ReturnType<typeof setup>["fake"]["drafts"]["get"]) => void) {
    const t = setup({ found: issue({ key: "WT-7", status: "Scoping" }), queue: [run({ issue: "WT-7", kind: "scoping" })] });
    await t.runner.claim();
    await t.runner.idle();
    // The first turn completes its own draft. The checks below are of the next turn.
    t.fake.drafts.complete.mockClear();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = t.stored({ issue: "WT-7", kind: "scoping", status: "done", worktree: null });
    t.fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    answer(t.fake.drafts.get);
    t.fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Look again." })]);
    t.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await t.runner.poll();
    await t.runner.idle();
    return t;
  }

  it("give a run on an issue the question tools and no draft tools when the issue has no draft", async () => {
    const { fake, calls } = await nextTurn((get) => get.mockRejectedValue(new ApiRequestError(404, { error: "draft not found" })));
    const options = calls[1]!.options;
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).toContain("mcp__watchtower__record_decision");
    for (const name of ["save_draft", "drop_draft", "get_draft"]) {
      expect(options.allowedTools).not.toContain(`mcp__watchtower__${name}`);
    }
    expect(fake.drafts.get).toHaveBeenCalledWith("WT-7");
    expect(fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("give a run no draft tools when another run holds the draft of the issue", async () => {
    const { fake, calls } = await nextTurn((get) => get.mockResolvedValue(draft({ root: "WT-7", runId: "run9" })));
    expect(calls[1]!.options.allowedTools).toContain("mcp__watchtower__ask_question");
    expect(calls[1]!.options.allowedTools).not.toContain("mcp__watchtower__save_draft");
    expect(fake.drafts.complete).not.toHaveBeenCalled();
  });

  it("give a run the draft tools when the draft does not load for a reason other than a 404", async () => {
    const { calls } = await nextTurn((get) =>
      get.mockRejectedValue(new ApiRequestError(500, { error: "database is locked" })),
    );
    expect(calls[1]!.options.allowedTools).toContain("mcp__watchtower__save_draft");
  });

  it.each(["scoping", "dev"] as const)("fail the %s run of a watch without an issue", async (kind) => {
    const { fake, linear, runner, runUpdates, calls } = setup({ queue: [run({ issue: null, kind })] });
    await runner.claim();
    await runner.idle();
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(fake.runs.heartbeat).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(runUpdates()).toEqual([["run1", { status: "failed", error: `The ${kind} run has no issue.`, runner: RUNNER_ID }]]);
  });

  it.each([
    ["scoping", issue({ status: "Scoping" })],
    ["dev", issue()],
  ] as const)("put the prompt of a %s run on an issue after the issue prompt, as the user message", async (kind, found) => {
    const { runner, calls } = setup({ found, queue: [run({ kind, prompt: "  Keep it small.  " })] });
    await runner.claim();
    await runner.idle();
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Issue: WT-12 Store the runs");
    expect(prompt.endsWith("\n\nMessage from the user:\n\nKeep it small.")).toBe(true);
  });

  it("start a run on an issue without a prompt as a run starts now, with no user message", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run({ kind: "scoping" })] });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).not.toContain("Message from the user");
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__save_draft");
  });
});

const remoteTools = ["get_issue", "list_comments", "save_issue"].map((name) => ({
  name,
  inputSchema: { type: "object" as const },
}));
// A fake Linear MCP server. It records the tokens that the runner gives it.
function fakeLinearMcp(listTools = vi.fn(async () => remoteTools)) {
  const tokens: string[] = [];
  const linearMcp = vi.fn((token: string) => {
    tokens.push(token);
    return { listTools, instructions: vi.fn(async () => undefined), callTool: vi.fn(async () => ({ content: [] })) };
  });
  return { linearMcp, tokens, listTools };
}

describe("Linear access", () => {
  const read = async (options: Options, tool: string) =>
    options.hooks!.PreToolUse![0]!.hooks[0]!(
      { hook_event_name: "PreToolUse", tool_name: tool, tool_input: {} } as never,
      "t1",
      { signal: new AbortController().signal },
    );
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  it.each([
    ["scoping", { found: issue({ status: "Scoping" }), queue: [run()] }],
    ["dev", {}],
  ])("gives each %s run the Linear proxy in the runner process, without the token", async (_kind, over) => {
    const { linearMcp, tokens } = fakeLinearMcp();
    const { runner, calls } = setup({
      ...over,
      linearToken: "lin-secret",
      linearMcp,
      env: { LINEAR_TOKEN: "lin-secret", PATH: "/bin" },
    });
    await runner.claim();
    await runner.idle();
    expect(tokens).toEqual(["lin-secret"]);
    const options = calls[0]!.options;
    expect(options.mcpServers!.linear).toMatchObject({ type: "sdk", name: "linear", instance: expect.anything() });
    // The Agent SDK sends the servers without an instance to Claude Code as a CLI argument.
    const { mcpServers, ...rest } = options;
    const sent = Object.fromEntries(Object.entries(mcpServers!).filter(([, c]) => !("instance" in c)));
    expect(JSON.stringify({ ...rest, mcpServers: sent })).not.toContain("lin-secret");
    expect(options.allowedTools).toContain("mcp__linear");
    expect(options.env).toEqual({ PATH: "/bin", WATCHTOWER_RUN: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", WATCHTOWER_RUN_ID: "run1", VITEST_MAX_WORKERS: "2" });
    expect(append(options)).toContain("Linear is read-only for you.");
    expect(await read(options, "mcp__linear__get_issue")).toEqual({});
    expect(await read(options, "mcp__linear__save_issue")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("connects to Linear once for all the runs", async () => {
    const { linearMcp, listTools } = fakeLinearMcp();
    const { runner } = setup({ linearToken: "lin", linearMcp, queue: [run(), run({ id: "run2", issue: "WT-13" })] });
    await runner.claim();
    await runner.idle();
    expect(linearMcp).toHaveBeenCalledTimes(1);
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it("loads only the MCP servers of the runner", async () => {
    const { runner, calls } = setup();
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.strictMcpConfig).toBe(true);
  });

  it.each([
    ["without a token", undefined],
    ["with an empty token", ""],
  ])("gives no Linear server %s", async (_case, linearToken) => {
    const { linearMcp } = fakeLinearMcp();
    const { runner, calls } = setup({ linearToken, linearMcp });
    await runner.claim();
    await runner.idle();
    expect(linearMcp).not.toHaveBeenCalled();
    const options = calls[0]!.options;
    expect(options.mcpServers).not.toHaveProperty("linear");
    expect(options.allowedTools).not.toContain("mcp__linear");
    expect(append(options)).not.toContain("mcp__linear__");
  });

  it("runs the agent without Linear when the Linear MCP server fails, and logs it", async () => {
    const { linearMcp } = fakeLinearMcp(vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED"))));
    const log = vi.fn();
    const { runner, calls, runUpdates } = setup({ linearToken: "lin", linearMcp, log });
    await runner.claim();
    await runner.idle();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("connect ECONNREFUSED"));
    const options = calls[0]!.options;
    expect(options.mcpServers).not.toHaveProperty("linear");
    expect(options.allowedTools).not.toContain("mcp__linear");
    expect(append(options)).not.toContain("mcp__linear__");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });
});

// A chat: a person leads it in the primary checkout of the runner, which it only reads (ADR 0011, ADR 0019).
describe("chats", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const chat = (over: Partial<Run> = {}) => run({ issue: null, kind: "chat", prompt: "  /adr Chats in the checkout  ", ...over });
  const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", WATCHTOWER_TOKEN: "wt-secret", PATH: "/bin" };
  const connected = [{ name: "linear", status: "connected" }];
  const chatDone: Script = async function* () {
    yield init("sdk-1", connected);
    yield result();
  };
  const notes = (fake: ReturnType<typeof setup>["fake"]) =>
    fake.runs.addMessage.mock.calls
      .filter(([, m]) => m.text.startsWith("The linear MCP server"));

  it("updates the checkout first, then works in the repo root on the message as it is, with no branch and no worktree", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup({ queue: [chat()], checkout, env, script: chatDone });
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(calls[0]!.prompt).toBe("/adr Chats in the checkout");
    expect(runUpdates()).toEqual([
      ["run1", { worktree: null, branch: null, cwd: "/repo" }],
      ["run1", { sdkSessionId: "sdk-1" }],
      ["run1", { status: "done", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("gives the session the settings of a normal Claude Code session and only the read tools, with only the watchtower server and no Linear proxy", async () => {
    const listTools = vi.fn(async () => []);
    const linearMcp = () => ({ listTools, instructions: async () => undefined, callTool: vi.fn() });
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone, linearToken: "lin", linearMcp });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    // The linear server of .mcp.json applies as it is.
    expect(Object.keys(options.mcpServers!)).toEqual(["watchtower"]);
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    // The proxy lists the tools of the remote server. A chat starts no proxy.
    expect(listTools).not.toHaveBeenCalled();
    expect(append(options)).toContain("The chat is read-only");
    expect(append(options)).not.toMatch(/Commit on main|push main/);
    expect(append(options)).not.toContain("Linear is read-only for you.");
  });

  // ADR 0019: a person leads a chat and uses the MCP servers of their own settings. A watch keeps strictMcpConfig.
  it("loads the MCP servers of the settings, of plugins and of the claude.ai connectors, with no strictMcpConfig", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.strictMcpConfig).toBeUndefined();
  });

  it.each(["failed", "needs-auth"])("tells in the Linear note for %s to set LINEAR_TOKEN and rebuild the container", (status) => {
    // The linear server of .mcp.json sends LINEAR_TOKEN in a header. The devcontainer has no OAuth login for Linear.
    const note = linearNote(status)!;
    expect(note).toContain("set a Linear API key as LINEAR_TOKEN in .devcontainer/.env, then rebuild the container.");
    expect(note).not.toMatch(/log in|authenticate|--mcp-config/);
  });

  it.each([null, "disabled"])("tells in the Linear note for %s neither a login nor a token", (status) => {
    const note = linearNote(status)!;
    expect(note).toContain("so this chat cannot read or write Linear.");
    expect(note).not.toMatch(/LINEAR_TOKEN|log in|authenticate|--mcp-config/);
  });

  it("tells in the Linear note for disabled that the settings of Claude Code disable the server", () => {
    expect(linearNote("disabled")).toContain("The settings of Claude Code disable the server.");
  });

  it("gives the session the activity hooks, the skill gate and the stop after ask_question, and no push gate", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const hooks = calls[0]!.options.hooks!;
    expect(hooks.PreToolUse!.map((h) => h.matcher)).toEqual(["Skill"]);
    expect(hooks.PostToolUse![0]!.matcher).toBe("mcp__watchtower__ask_question");
    for (const event of ["Stop", "SubagentStart", "SubagentStop"] as const) expect(hooks[event]).toHaveLength(1);
    // The activity record, then the drain request.
    expect(hooks.PostToolUseFailure).toHaveLength(2);
  });

  // The chat options have their own hooks: the drain request on a tool result and on a failed tool call, and the
  // end of the turn after drain_stop.
  it("gives a chat the drain request, ends its turn after drain_stop, and interrupts the run with a drained wakeup", async () => {
    const NOTE = "The reply is half written. Next: finish the reply.";
    const shared = fakeClient();
    const signal = new AbortController().signal;
    const contexts: string[][] = [];
    let stopOutput: unknown;
    async function contextOf(options: Options, event: "PostToolUse" | "PostToolUseFailure"): Promise<string[]> {
      const input = { hook_event_name: event, tool_name: "Read", tool_input: {}, tool_response: "", error: "no file", tool_use_id: "toolu_1" } as never;
      const outputs = [];
      for (const m of options.hooks![event]!.filter((m) => m.matcher === undefined)) {
        for (const hook of m.hooks) outputs.push(await hook(input, "toolu_1", { signal }));
      }
      return outputs.flatMap((o) => {
        const context = (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
        return context === undefined ? [] : [context];
      });
    }
    const { runner, fake, runUpdates } = setup({
      shared,
      queue: [chat()],
      env,
      script: async function* ({ options, call }) {
        yield init("sdk-1", connected);
        contexts.push(await contextOf(options, "PostToolUse"));
        shared.drain.record = {
          opsRunId: null,
          runner: RUNNER_ID,
          stopAt: null,
          since: new Date().toISOString(),
          until: new Date(Date.now() + DRAIN_MS).toISOString(),
        };
        await runner.poll();
        contexts.push(await contextOf(options, "PostToolUse"));
        contexts.push(await contextOf(options, "PostToolUseFailure"));
        await call("drain_stop", { note: NOTE });
        const matcher = options.hooks!.PostToolUse!.find((m) => m.matcher === "mcp__watchtower__drain_stop")!;
        stopOutput = await matcher.hooks[0]!({} as never, "t1", { signal });
        yield result({ subtype: "error_during_execution" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(contexts).toEqual([[], [drainRequest("chat")], []]);
    expect(stopOutput).toMatchObject({ continue: false, stopReason: "Stopped for a drain of the runner." });
    expect(fake.runs.addMessage).toHaveBeenCalledWith(
      "run1",
      { text: `The agent stopped at a safe point for a drain of the runner. Note: ${NOTE}`, note: true },
      { timeoutMs: POST_TIMEOUT_MS },
    );
    expect(fake.runs.interrupt).toHaveBeenCalledExactlyOnceWith(
      "run1",
      drainedError(NOTE),
      { drained: true, runner: RUNNER_ID, commits: null },
      { timeoutMs: POST_TIMEOUT_MS },
    );
    expect(runUpdates().some(([, u]) => ["done", "failed"].includes((u as { status?: string }).status ?? ""))).toBe(false);
  });

  it("gives a chat the drain request on a failed tool call of the main agent", async () => {
    const shared = fakeClient();
    let context: unknown;
    const { runner } = setup({
      shared,
      queue: [chat()],
      env,
      script: async function* ({ options }) {
        yield init("sdk-1", connected);
        shared.drain.record = {
          opsRunId: null,
          runner: RUNNER_ID,
          stopAt: null,
          since: new Date().toISOString(),
          until: new Date(Date.now() + DRAIN_MS).toISOString(),
        };
        await runner.poll();
        const input = { hook_event_name: "PostToolUseFailure", tool_name: "Read", tool_input: {}, error: "no file", tool_use_id: "toolu_1" } as never;
        const hooks = options.hooks!.PostToolUseFailure!.filter((m) => m.matcher === undefined).flatMap((m) => m.hooks);
        const outputs = await Promise.all(hooks.map((hook) => hook(input, "toolu_1", { signal: new AbortController().signal })));
        context = outputs.map((o) => (o as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext).filter(Boolean);
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(context).toEqual([drainRequest("chat")]);
  });

  // The person is in the chat, so the agent asks in its reply (ADR 0038).
  it("gives a chat only search_web, record_extraction, suggest_issues and drain_stop of the watchtower tools", async () => {
    const webSearch = { ask: vi.fn(async () => "fence") };
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone, webSearch });
    await runner.claim();
    await runner.idle();
    const watchtower = calls[0]!.options.allowedTools!.filter((t) => t.startsWith("mcp__watchtower__")).toSorted();
    expect(watchtower).toEqual([
      "mcp__watchtower__drain_stop",
      "mcp__watchtower__record_extraction",
      "mcp__watchtower__search_web",
      "mcp__watchtower__suggest_issues",
    ]);
  });

  it("works a chat run of a chat in the repo root after the checkout update, and posts suggest_issues to the chat", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls } = setup({
      queue: [chat({ watchId: null, chatId: "c1" })],
      checkout,
      env,
      script: async function* ({ call }) {
        yield init("sdk-1", connected);
        await call("suggest_issues", { items: [{ issue: "WT-7", summary: "It fits." }] });
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(checkout.update.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[0]!);
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.chats.suggest).toHaveBeenCalledWith("c1", expect.objectContaining({ runId: "run1", items: [{ issue: "WT-7", summary: "It fits." }] }));
  });

  it("resumes a chat run of a chat on a chat-reply wakeup with the message of the chat", async () => {
    const s = setup({ queue: [chat({ watchId: null, chatId: "c1" })], env, script: chatDone });
    await s.runner.claim();
    await s.runner.idle();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = s.stored({ status: "done", issue: null, kind: "chat", watchId: null, chatId: "c1" });
    s.fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    s.fake.chats.messages.mockResolvedValue([message({ id: "m1", watchId: null, chatId: "c1", text: "Go on." })]);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await s.runner.poll();
    await s.runner.idle();
    expect(s.fake.chats.messages).toHaveBeenCalledWith("c1");
    expect(s.fake.watches.messages).not.toHaveBeenCalled();
    expect(s.calls[1]!.prompt).toBe(chatReplyPrompt("Go on.", false, "chat"));
    expect(s.calls[1]!.prompt).toContain("The user wrote in the messages of the chat.");
    expect(s.calls[1]!.options.cwd).toBe("/repo");
  });

  it("gives the session LINEAR_TOKEN of the runner env, no other secret, and WATCHTOWER_RUN", async () => {
    const { runner, calls } = setup({ queue: [chat()], env: { ...env, GITHUB_TOKEN: "ghp", WATCHTOWER_RUN: "0" }, script: chatDone });
    await runner.claim();
    await runner.idle();
    const sessionEnv = calls[0]!.options.env!;
    // The linear server of .mcp.json sends LINEAR_TOKEN in a header (ADR 0011).
    expect(sessionEnv.LINEAR_TOKEN).toBe("lin-secret");
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "WATCHTOWER_TOKEN"]) expect(sessionEnv).not.toHaveProperty(key);
    expect(sessionEnv.WATCHTOWER_RUN).toBe("1");
  });

  it.each([
    ["scoping", run({ kind: "scoping", prompt: "Look" })],
    ["dev", run({ kind: "dev" })],
  ] as const)("gives the session of a %s run no secret", async (_kind, queued) => {
    const { runner, calls } = setup({ queue: [queued], env });
    await runner.claim();
    await runner.idle();
    for (const key of ["GH_TOKEN", "LINEAR_TOKEN", "WATCHTOWER_TOKEN"]) expect(calls[0]!.options.env).not.toHaveProperty(key);
  });

  it("masks the value of GH_TOKEN in the text of the chat", async () => {
    const { fake, runner } = setup({
      queue: [chat()],
      env,
      script: async function* () {
        yield init("sdk-1", connected);
        yield assistant([{ type: "text", text: "The token is gh-secret-123." }]);
        yield result();
      },
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The token is [redacted].", subagent: null }, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("gives a chat suggest_issues and record_extraction, and no question tools and no draft tools", async () => {
    const { runner, calls } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    const allowed = calls[0]!.options.allowedTools!;
    for (const name of ["record_extraction", "suggest_issues"]) {
      expect(allowed).toContain(`mcp__watchtower__${name}`);
    }
    for (const name of ["ask_question", "record_decision", "record_ask", "link_adr", "open_review", "save_draft", "drop_draft", "get_draft", "open_pr", "hand_back"]) {
      expect(allowed).not.toContain(`mcp__watchtower__${name}`);
    }
  });

  it("posts no note when the runner env has no GH_TOKEN and the linear server is connected", async () => {
    const { fake, runner } = setup({ queue: [chat()], env: { LINEAR_TOKEN: "lin-secret", PATH: "/bin" }, script: chatDone });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
  });

  it.each([
    ["needs-auth", [{ name: "linear", status: "needs-auth" }], "needs-auth"],
    ["failed", [{ name: "linear", status: "failed" }], "failed"],
    ["missing", [], null],
    ["disabled", [{ name: "linear", status: "disabled" }], "disabled"],
  ] as const)("posts the Linear note once for each run when the linear server is %s", async (_case, servers, status) => {
    const script: Script = async function* () {
      yield init("sdk-1", [...servers]);
      yield result();
    };
    const { fake, runner, stored } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote(status), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: "done", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([
      message({ id: "m0", author: "agent", runId: "run1", text: linearNote(status)! }),
      message({ id: "m1", text: "Go on." }),
    ]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(notes(fake)).toHaveLength(1);
  });

  it("posts no Linear note when the linear server is pending at the init", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "pending" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
  });

  it("posts at most one Linear note for each run, also when the status of the linear server changes between turns", async () => {
    const statuses = ["needs-auth", "failed"];
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: statuses.shift()! }]);
      yield result();
    };
    const { fake, runner, stored } = setup({ queue: [chat()], env, script });
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("needs-auth"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: "done", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([
      message({ id: "m0", author: "agent", runId: "run1", text: linearNote("needs-auth")! }),
      message({ id: "m1", text: "Go on." }),
    ]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(statuses).toEqual([]);
    expect(notes(fake)).toHaveLength(1);
  });

  it("posts the Linear note when an agent reply of the run starts as a Linear note", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "failed" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    // Only the runner notes stop a note. The agent replies of the run have the same author.
    fake.chats.messages.mockResolvedValue([message({ id: "m0", author: "agent", runId: "run1", text: "The linear MCP server is up." })]);
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("failed"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
  });

  it("posts the Linear note when a message of the person in the run has the text of the note", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", [{ name: "linear", status: "failed" }]);
      yield result();
    };
    const { fake, runner } = setup({ queue: [chat()], env, script });
    // Only a message of the agent author is a note of the runner.
    fake.chats.messages.mockResolvedValue([message({ id: "m0", author: "user", runId: "run1", text: linearNote("failed")! })]);
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([["run1", { text: linearNote("failed"), note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
  });

  it("ends a chat turn done when the read of the messages for a note fails", async () => {
    const script: Script = async function* () {
      yield init("sdk-1", []);
      yield result();
    };
    const { fake, runner, runUpdates } = setup({ queue: [chat()], env: { PATH: "/bin" }, script });
    fake.chats.messages.mockRejectedValue(new Error("api down"));
    await runner.claim();
    await runner.idle();
    expect(notes(fake)).toEqual([]);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: [] }]);
  });

  it.each(["chat-reply", "question-answered"] as const)("resumes a chat run on a %s in the repo root with the chat options", async (reason) => {
    const { fake, runner, calls, stored } = setup({ queue: [chat()], env, script: chatDone });
    await runner.claim();
    await runner.idle();
    // The poll reads the run for its kind, and the resume reads it again.
    const read = stored({ kind: "chat", issue: null, status: reason === "chat-reply" ? "done" : "waiting", worktree: null });
    fake.runs.get.mockResolvedValueOnce(read).mockResolvedValueOnce(read);
    fake.chats.messages.mockResolvedValue([message({ id: "m1", text: "Commit it." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason, refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    const options = calls[1]!.options;
    expect(options.cwd).toBe("/repo");
    expect(options.resume).toBe("sdk-1");
    expect(options.settingSources).toEqual(["user", "project", "local"]);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.env).not.toHaveProperty("GH_TOKEN");
  });
});

describe("serve on the changes of the store", () => {
  // A stream of GET /events that the test drives.
  function fakeChanges() {
    let send: (event: StreamEvent) => void = () => {};
    let opened!: () => void;
    const open = new Promise<void>((resolve) => (opened = resolve));
    const changes: ChangeStream = (onEvent, signal) => {
      send = onEvent;
      opened();
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    return { changes, open, send: (event: StreamEvent) => send(event) };
  }

  function serving(pollMs: number, settings?: RunnerDeps["settings"], now?: () => number) {
    const { fake, client } = fakeClient();
    const stream = fakeChanges();
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs,
      changes: stream.changes,
      ...(settings && { settings }),
      ...(now && { now }),
      log: () => {},
    });
    const stop = new AbortController();
    const done = runner.serve(stop.signal);
    return { fake, stream, end: async () => (stop.abort(), await done, await runner.stop()) };
  }

  // ADR 0036: a change of the settings needs no restart. A ready can follow a missed change, so it reads too.
  it("reads the settings again on a change of the settings topic and on a new ready, and not on another topic", async () => {
    const store = await storeSettings();
    const { stream, end } = serving(60 * 60_000, store.settings);
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(2));
    store.put({ autoMerge: "rules" });
    stream.send({ kind: "change", topic: "team_settings_versions" });
    await vi.waitFor(() => expect(store.settings.current().autoMerge).toBe("rules"));
    stream.send({ kind: "change", topic: "watches" });
    stream.send({ kind: "lost" });
    await settled();
    expect(store.read).toHaveBeenCalledTimes(3);
    // A failed read keeps the last values and logs. The next ready reads again.
    store.fail(new Error("HTTP 503"));
    store.put({ autoMerge: "never" });
    stream.send({ kind: "change", topic: "team_settings_versions" });
    await vi.waitFor(() => expect(store.lines).toContain("settings: the read failed, so the runner keeps the values of store v2: HTTP 503"));
    expect(store.settings.current().autoMerge).toBe("rules");
    store.fail(null);
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(store.settings.current().autoMerge).toBe("never"));
    expect(store.lines).toEqual([
      "settings: store v2, 1 value changed",
      "settings: auto_merge: rules (store v2)",
      "settings: the read failed, so the runner keeps the values of store v2: HTTP 503",
      "settings: store v3, 1 value changed",
      "settings: auto_merge: never (store v3)",
    ]);
    await end();
  });

  it("ticks at once on ready and on a change of the runs or the wakeups, and not on another topic", async () => {
    const { fake, stream, end } = serving(60 * 60_000);
    await stream.open;
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
    expect(fake.wakeups.pending).toHaveBeenCalledTimes(1);

    stream.send({ kind: "change", topic: "messages" });
    stream.send({ kind: "change", topic: "activity" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.runs.claim).toHaveBeenCalledTimes(1);

    stream.send({ kind: "change", topic: "runs" });
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(2));
    stream.send({ kind: "change", topic: "wakeups" });
    await vi.waitFor(() => expect(fake.wakeups.pending).toHaveBeenCalledTimes(3));
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(4));
    await end();
  });

  it("ticks again after a wake that comes during a tick", async () => {
    const { fake, stream, end } = serving(60 * 60_000);
    await stream.open;
    let release!: () => void;
    fake.runs.claim.mockImplementationOnce(async () => {
      // The run is queued after the claim read the store.
      stream.send({ kind: "change", topic: "runs" });
      await new Promise<void>((resolve) => (release = resolve));
      return null;
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(2));
    await end();
  });

  // An answer wakeup whose run is done while another run of the watch waits: no run beats, and only a change
  // of the runs can end the block.
  function blockedServing(pollMs = 5) {
    const { fake, client } = fakeClient();
    const stream = fakeChanges();
    const calls: string[] = [];
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () =>
        (async function* () {
          calls.push("turn");
          yield result();
        })(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs,
      changes: stream.changes,
      log: () => {},
    });
    fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "done", sdkSessionId: "sdk-1", worktree: "/repo" }));
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    // The ack ends the wakeup.
    fake.wakeups.ack.mockImplementation(async () => (fake.wakeups.pending.mockResolvedValue([]), wakeup()));
    const stop = new AbortController();
    const start = () => runner.serve(stop.signal);
    const end = async (done: Promise<unknown>) => (stop.abort(), await done, await runner.stop());
    return { fake, stream, calls, start, end };
  }

  const conflict = () => new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });

  it("tries a blocked wakeup again only after a change of the runs, with no call on the polls before it", async () => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    const polls = fake.wakeups.pending.mock.calls.length;
    await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 4));
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    // The read of the kind of the run in the first poll, and the read of the resume. The poll keeps the kind.
    expect(fake.runs.get).toHaveBeenCalledTimes(2);
    expect(fake.watches.get).toHaveBeenCalledTimes(1);

    // The other run ended.
    stream.send({ kind: "change", topic: "runs" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    expect(fake.runs.update).toHaveBeenNthCalledWith(2, "run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) });
    await end(done);
  });

  // A resume that started no turn skips its wakeup for pollMs. A blocked wakeup with a count of the stream does not
  // wait for that time: the change of the runs can end the block.
  it("tries a blocked wakeup again at once on a change of the runs, also with a long pollMs", async () => {
    const { fake, stream, calls, start, end } = blockedServing(60 * 60_000);
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    stream.send({ kind: "change", topic: "runs" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    await end(done);
  });

  // The run that blocks the wakeup is a running run of another watch on the same issue. Each heartbeat of that run
  // is a change of the runs, but the poll reads it as running, so the wakeup makes no call.
  it("skips a blocked wakeup with no call while a running run of another watch has the same issue", async () => {
    const { fake, stream, start, end } = blockedServing();
    const other = run({ id: "run9", watchId: "w9", issue: "WT-12", lastHeartbeatAt: new Date().toISOString() });
    fake.runs.list.mockResolvedValue([other]);
    fake.runs.update.mockRejectedValue(
      new ApiRequestError(409, { error: "issue WT-12 already has a queued, running, waiting or interrupted run" }),
    );
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i++) {
      stream.send({ kind: "change", topic: "runs" });
      const polls = fake.wakeups.pending.mock.calls.length;
      await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 2));
    }
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    await end(done);
  });

  it("tries a blocked wakeup again after a new connection of the stream, which can miss changes", async () => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalled());
    // The polls before the new connection skip the wakeup, so only the ready ends the block.
    const polls = fake.wakeups.pending.mock.calls.length;
    await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 4));
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);

    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    expect(fake.runs.update).toHaveBeenNthCalledWith(2, "run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) });
    await end(done);
  });

  // With no connection, the stream gives no change of the runs. The stream can also stay down, so the polls try
  // the wakeup again, as with no stream.
  it("tries a blocked wakeup again when the connection of the stream is lost, before a new connection", async () => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalled());
    const polls = fake.wakeups.pending.mock.calls.length;
    await vi.waitFor(() => expect(fake.wakeups.pending.mock.calls.length).toBeGreaterThan(polls + 4));
    expect(fake.runs.update).toHaveBeenCalledTimes(1);

    stream.send({ kind: "lost" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    expect(fake.runs.update).toHaveBeenNthCalledWith(2, "run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String) });
    await end(done);
  });

  // The change of the runs comes after the reads of the resume and before its 409 is handled: it is not lost.
  it("tries a blocked wakeup again when the runs change during the resume that found the block", async () => {
    const { fake, stream, calls, start, end } = blockedServing();
    fake.runs.update.mockImplementationOnce(async () => {
      stream.send({ kind: "change", topic: "runs" });
      throw conflict();
    });
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(calls).toEqual(["turn"]));
    await end(done);
  });

  // The retry after the change of the runs ends with no turn for another cause: the runner cannot read the run.
  // The block of the first resume does not wake serve again, so the wakeup gets a skip and no loop of polls.
  it("serve does not poll again at once when the run of a blocked wakeup is unreadable at the retry", async () => {
    const { fake, stream, start, end } = blockedServing(60 * 60_000);
    fake.runs.update.mockRejectedValueOnce(conflict());
    const done = start();
    await stream.open;
    stream.send({ kind: "ready" });
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledTimes(1));
    const raw = { ...run({ id: "run1" }), kind: "deploy" };
    fake.runs.get.mockRejectedValue(new UnreadableRunError("run1", raw, Run.safeParse(raw).error!));
    // Each read of the wakeups waits for a timer, so that a loop of ticks does not stop the timers of the test.
    fake.wakeups.pending.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return [wakeup()];
    });
    const gets = fake.runs.get.mock.calls.length;
    stream.send({ kind: "change", topic: "runs" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.runs.get.mock.calls.length - gets).toBeGreaterThanOrEqual(1);
    expect(fake.runs.get.mock.calls.length - gets).toBeLessThanOrEqual(2);
    await end(done);
  });

  it("works on the next tick after the clock steps back past the last work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let clock = 10 * 60 * 60_000;
      const { fake, stream, end } = serving(60 * 60_000, undefined, () => clock);
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      clock = 1000;
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(fake.runs.claim).toHaveBeenCalledTimes(2);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not work again on the next tick when the clock does not move and nothing changed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { fake, stream, end } = serving(60 * 60_000, undefined, () => 10 * 60 * 60_000);
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
      expect(fake.runs.claim).toHaveBeenCalledTimes(1);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  // The clock steps back between the end of the work and the wait. The wait then is 0, not LEASE_RENEW_MS.
  it("does not wait for the next tick when the clock steps back right after the last work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let clock = 10 * 60 * 60_000;
      let claims = () => 0;
      // After the first claim, each read of the clock is 1 ms before the last read. The end of the work is thus
      // after each later read. After the second claim, the clock stops.
      const now = () => (claims() === 1 ? --clock : clock);
      const { fake, stream, end } = serving(60 * 60_000, undefined, now);
      claims = () => fake.runs.claim.mock.calls.length;
      await stream.open;
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.runs.claim).toHaveBeenCalledTimes(2);
      await end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls after pollMs with no change", async () => {
    const { fake, stream, end } = serving(20);
    await stream.open;
    await vi.waitFor(() => expect(fake.runs.claim.mock.calls.length).toBeGreaterThanOrEqual(3));
    await end();
  });
});

// A check run: the api makes it when a release with the PR of a waiting check is live. It does the checks of the
// release in the primary checkout, and only reads (ADR 0024).
describe("check runs", () => {
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const checkRun = (over: Partial<Run> = {}) => run({ id: "cr1", watchId: "wc1", issue: null, kind: "check", prompt: "", ...over });
  const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", WATCHTOWER_TOKEN: "wt-secret", PATH: "/bin" };
  const PR = "https://github.com/buzdyk/watchtower/pull/7";
  const passAll: Script = async function* ({ call }) {
    yield init("sdk-1");
    await call("record_check_result", { checkId: "c1", result: "passed", body: "GET /asks gave 200." });
    yield result();
  };
  // The check run has one check of watch w1 with PR 7, and release rel1 with MAIN_SHA.
  const withChecks = (fake: ReturnType<typeof setup>["fake"]) => {
    fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "cr1" })]);
    fake.watches.get.mockImplementation(async (id: string) => watchWithRuns({ id, prUrl: id === "w1" ? PR : null }));
  };

  it("updates the checkout, then works in the repo root on a prompt with the release sha and each check, and ends done", async () => {
    const checkout = fakeCheckout();
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup({ queue: [checkRun()], checkout, env, script: passAll });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    expect(checkout.update).toHaveBeenCalledTimes(1);
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(fake.watches.checks).toHaveBeenCalledWith("wc1");
    expect(fake.releases.get).toHaveBeenCalledWith("rel1");
    const { prompt, options } = calls[0]!;
    expect(options.cwd).toBe("/repo");
    expect(prompt).toContain(`Do the release checks of release ${MAIN_SHA}.`);
    expect(prompt).toContain("The primary checkout of the runner can be behind this sha: get the live facts with live_get.");
    expect(prompt).not.toContain("at this sha or a later one");
    expect(prompt).toContain("## The Asks page lists the asks");
    expect(prompt).toContain("Check ID: c1");
    expect(prompt).toContain(`PR: ${PR}`);
    expect(prompt).toContain("GET /asks gives 200.");
    expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "cr1", result: "passed", body: "GET /asks gave 200." });
    expect(runUpdates()).toEqual([
      ["cr1", { worktree: null, branch: null, cwd: "/repo" }],
      ["cr1", { sdkSessionId: "sdk-1" }],
      ["cr1", { status: "done", runner: RUNNER_ID, commits: [] }],
    ]);
  });

  it("gives the session only Read, Glob and Grep, the check tools, no token, and the check lines", async () => {
    const { fake, runner, calls } = setup({ queue: [checkRun()], env, script: passAll });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
    expect(options.permissionMode).toBeUndefined();
    expect(options.strictMcpConfig).toBe(true);
    expect(options.allowedTools).toEqual([
      "Read",
      "Glob",
      "Grep",
      ...["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get", "drain_stop"].map((t) => `mcp__watchtower__${t}`),
    ]);
    expect(options.env).not.toHaveProperty("GH_TOKEN");
    expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
    expect(append(options)).toContain("This is a check run.");
    expect(append(options)).toContain("Call record_check_result once for each check");
    expect(append(options)).not.toContain("call record_check with");
    expect(append(options)).not.toContain("record_decision");
  });

  it("gives the session the Linear read tools of the proxy, without the token", async () => {
    const { linearMcp, tokens } = fakeLinearMcp();
    const { fake, runner, calls } = setup({ queue: [checkRun()], env, script: passAll, linearToken: "lin", linearMcp });
    withChecks(fake);
    await runner.claim();
    await runner.idle();
    expect(tokens).toEqual(["lin"]);
    const { options } = calls[0]!;
    expect(options.allowedTools).toContain("mcp__linear");
    expect(options.mcpServers!.linear).toMatchObject({ type: "sdk", name: "linear", instance: expect.anything() });
    expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
    expect(append(options)).toContain("Use the mcp__linear__ tools to read Linear");
    expect(append(options)).toContain("Linear is read-only for you.");
  });

  it("fails a check run with no checks, and starts no agent", async () => {
    const { runner, calls, runUpdates } = setup({ queue: [checkRun()], env, script: passAll });
    await runner.claim();
    await runner.idle();
    expect(calls).toEqual([]);
    expect(runUpdates().at(-1)).toEqual(["cr1", { status: "failed", error: "The check run has no checks.", runner: RUNNER_ID }]);
  });

  it("tells the other runs to call record_check, not record_ask, for a check that needs main", async () => {
    const { runner, calls } = setup({ env });
    await runner.claim();
    await runner.idle();
    expect(append(calls[0]!.options)).toContain("When a check can be done only after the change is on main and live, call record_check");
    expect(append(calls[0]!.options)).toContain("Do not call record_ask for it");
  });

  // ADR 0027: with release_check_writes, a check run also writes to the test PR, the open PR of the branch
  // watchtower/release-checks, and its watch, through the runner. The runner opens the PR, its issue and its watch when
  // the branch has no open PR.
  describe("with release_check_writes", () => {
    const repos = fixedRepos("buzdyk/watchtower");
    const BRANCH = "watchtower/release-checks";
    const TEST_URL = "https://github.com/buzdyk/watchtower/pull/123";
    const NEW_URL = "https://github.com/buzdyk/watchtower/pull/130";
    const TEST_TOOL_NAMES = ["test_start_run", "test_post", "test_send_replies", "test_wait"];
    const BASE = ["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get"];
    const mcp = (names: string[]) => names.map((t) => `mcp__watchtower__${t}`);
    const opened = (url: string) => ({ url, base: "main", createdAt: "2026-11-01T00:00:00.000Z" });
    // The GitHub of a target repo whose test branch has the open PR at url, or none.
    const withTestPr = (github: ReturnType<typeof setup>["github"], url: string | null) =>
      github.findOpenPr.mockImplementation(async ({ branch }) => (branch === BRANCH ? (url ? opened(url) : null) : opened("https://github.com/buzdyk/watchtower/pull/9")));
    // The store: the open watch wt of the issue WT-300, with the PR at url and the flag testPr.
    const watched = (fake: ReturnType<typeof setup>["fake"], url: string, testPr = true) =>
      fake.watches.list.mockResolvedValue([watchWithRuns({ id: "wt", issue: "WT-300", prUrl: url, testPr })]);

    it("gives the check run only the tools of WT-631, no test lines and no GitHub read of the branch, when release_check_writes is off", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: false });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(options)).toContain("and it only reads.");
      expect(append(options)).toContain("for example because it needs a write or a browser.");
      expect(append(options)).not.toContain("test_post");
      expect(github.findOpenPr).not.toHaveBeenCalledWith(expect.objectContaining({ branch: BRANCH }));
    });

    it("gives the check run the four test tools of the open PR of the branch, the lines of the test PR, and still no token and no Bash", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])]);
      expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
      expect(options.disallowedTools).toEqual(["Agent", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch"]);
      expect(options.env).not.toHaveProperty("GH_TOKEN");
      expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
      expect(options.env).not.toHaveProperty("WATCHTOWER_TOKEN");
      expect(append(options)).toContain("It reads, and it writes only through the test tools.");
      expect(append(options)).toContain("A write goes only to the test PR #123 and its watch.");
      expect(append(options)).toContain("A check that needs a write that the test tools do not cover is still needs-user.");
      expect(append(options)).toContain("for example because it needs a write that the test tools do not cover, or a browser.");
      expect(append(options)).not.toContain("because it needs a write or a browser");
      expect(append(options)).toContain("test_start_run gives 409 when another run is active on the test watch or its issue");
      expect(append(options)).toContain("The check did not fail: record needs-user with the reason, not failed.");
      expect(append(options)).toContain("When test_wait gives status waiting, the run waits for the user: record needs-user.");
      expect(append(options)).not.toContain("and it only reads.");
      // The PR and its watch are there: the runner opens nothing.
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).not.toHaveBeenCalled();
    });

    // A watch that held the test PR before the flag testPr, for example on a run of a person's branch: the migration
    // did not mark it, so the check run marks it.
    it("gives the flag testPr to the open watch of the test PR that has no flag, and starts no watch", async () => {
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL, false);
      await runner.claim();
      await runner.idle();
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).toHaveBeenCalledWith("wt", { prUrl: TEST_URL, testPr: true, expectedPrUrl: TEST_URL });
    });

    // Done when (WT-926): with release_check_writes on and no test PR, the check run opens the PR, the issue and the
    // watch, then writes to that PR.
    it("opens the PR of the branch, the Linear issue and the watch when the branch has no open PR, then writes to that PR", async () => {
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        await call("test_post", { pr: 130, body: "A comment." });
        await call("test_start_run", { pr: 130, kind: "handoff" });
        yield result();
      };
      const lines: string[] = [];
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, null);
      github.openDraftPr.mockImplementation(async () => {
        withTestPr(github, NEW_URL);
        return { url: NEW_URL, createdAt: null };
      });
      // The new watch of the issue has the new PR after the setPr of the runner.
      const create = fake.watches.create.getMockImplementation()!;
      fake.watches.create.mockImplementation(async (input) => {
        fake.watches.list.mockImplementation(async (params) => (params?.issue ? [] : [watchWithRuns({ id: `w-${input.issue}`, issue: input.issue ?? null, prUrl: NEW_URL })]));
        return create(input);
      });
      fake.runs.create.mockResolvedValue(run({ id: "r9", watchId: "w-WT-200" }));
      await runner.claim();
      await runner.idle();
      expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo" });
      expect(github.commitFile).toHaveBeenCalledWith({
        cwd: "/repo",
        base: "origin/main",
        path: ".watchtower/release-checks.md",
        content: expect.stringContaining("Watch Tower owns the branch `watchtower/release-checks`"),
        message: "The test PR of the release checks (ADR 0027)",
      });
      expect(github.pushHead).toHaveBeenCalledWith({ cwd: "/repo", branch: BRANCH, sha: "e".repeat(40), force: true });
      expect(github.openDraftPr).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo", branch: BRANCH, base: "main" }));
      expect(linear.createIssue).toHaveBeenCalledWith(expect.objectContaining({ team: "WT", title: "Release checks: the test PR", status: "In Review" }));
      expect(fake.watches.create).toHaveBeenCalledWith({ issue: "WT-200", kind: "handoff", branch: BRANCH, stopFirstRun: true, startedBy: "watchtower" }, { team: "WT" });
      expect(fake.watches.setPr).toHaveBeenCalledWith("w-WT-200", { prUrl: NEW_URL, testPr: true, openedAt: expect.any(String) });
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain("A write goes only to the test PR #130 and its watch.");
      expect(github.commentPr).toHaveBeenCalledWith({ cwd: "/repo", url: NEW_URL, body: "A comment." });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "w-WT-200", kind: "handoff" });
      expect(lines).toEqual(expect.arrayContaining([
        `test PR: the runner opened ${NEW_URL} on ${BRANCH}`,
        "test PR: the runner made the Linear issue WT-200",
        "test PR: the runner started the watch w-WT-200 on WT-200",
      ]));
    });

    // Done when (WT-926): with the test PR closed, the next check run opens a new one. The open issue of the test PR in
    // the store and its open watch take the new PR: no new issue, no new watch.
    it("opens a new test PR at the next check run after the test PR closed, on the open issue and watch of the old one", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      // A person closes the test PR: the branch has no open PR.
      withTestPr(github, null);
      github.openDraftPr.mockImplementation(async () => ({ url: NEW_URL, createdAt: null }));
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([
        { ...issue, key: "WT-299", title: "Release checks: the test PR", status: "Done", closedAt: issue.updatedAt },
        { ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" },
        { ...issue, key: "NS-1", team: "NS", title: "Release checks: the test PR", status: "In Review" },
      ]);
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(github.pushHead).toHaveBeenCalledTimes(1);
      expect(github.openDraftPr).toHaveBeenCalledTimes(1);
      expect(linear.createIssue).not.toHaveBeenCalled();
      expect(fake.watches.list).toHaveBeenCalledWith({ issue: "WT-300" });
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(fake.watches.setPr).toHaveBeenCalledWith("wt", { prUrl: NEW_URL, testPr: true, openedAt: expect.any(String) });
      expect(append(calls[1]!.options)).toContain("A write goes only to the test PR #130 and its watch.");
    });

    // The force push replaces the branch that a run of the test watch works on: the runner waits for the end of the run.
    it("opens no new test PR while the open test watch has an active run, and gives the run in the prompt", async () => {
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, null);
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([{ ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" }]);
      watched(fake, TEST_URL);
      fake.watches.get.mockImplementation(async (id) =>
        watchWithRuns({ id, issue: "WT-300", prUrl: TEST_URL, runs: id === "wt" ? [run({ id: "r7", kind: "handoff", status: "waiting", watchId: "wt" })] : [] }),
      );
      await runner.claim();
      await runner.idle();
      expect(github.commitFile).not.toHaveBeenCalled();
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(fake.watches.setPr).not.toHaveBeenCalled();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain(
        "so you have no test tools: the open of a new test PR waits: the run r7 of the test watch wt is waiting, and the push of watchtower/release-checks would replace its branch.",
      );
    });

    it("starts a new watch on the open issue of the test PR when the issue has no open watch", async () => {
      const { fake, runner, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      const issue = await fake.issues.get("WT-300");
      fake.issues.list.mockResolvedValue([{ ...issue, key: "WT-300", title: "Release checks: the test PR", status: "In Review" }]);
      fake.watches.list.mockImplementation(async (params) =>
        params?.issue ? [watchWithRuns({ id: "old", issue: "WT-300", prUrl: TEST_URL, doneAt: "2026-11-02T00:00:00.000Z" })] : [],
      );
      await runner.claim();
      await runner.idle();
      expect(github.openDraftPr).not.toHaveBeenCalled();
      expect(linear.createIssue).not.toHaveBeenCalled();
      expect(fake.watches.create).toHaveBeenCalledWith({ issue: "WT-300", kind: "handoff", branch: BRANCH, stopFirstRun: true, startedBy: "watchtower" }, { team: "WT" });
      expect(fake.watches.setPr).toHaveBeenCalledWith("w-WT-300", { prUrl: TEST_URL, testPr: true, openedAt: "2026-11-01T00:00:00.000Z" });
    });

    // A failure of a step: the check run has no test tools, and its prompt gives the step and the error, so a check that
    // needs a write ends needs-user with them.
    it.each([
      ["the push", (github: ReturnType<typeof setup>["github"]) => github.pushHead.mockRejectedValue(new Error("git push failed: rejected")), `the push of watchtower/release-checks failed: git push failed: rejected`],
      ["the open of the PR", (github: ReturnType<typeof setup>["github"]) => github.openDraftPr.mockRejectedValue(new Error("gh pr create failed: HTTP 403")), "the open of the test PR failed: gh pr create failed: HTTP 403"],
    ])("gives no test tools, and the step and the error in the prompt, when %s fails", async (_step, fail, error) => {
      const lines: string[] = [];
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, null);
      fail(github);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain(`The runner could not find or open the test PR of the release checks, so you have no test tools: ${error}`);
      expect(append(calls[0]!.options)).toContain("Record needs-user for each check that needs a write, with this step and this error in the result.");
      expect(fake.watches.create).not.toHaveBeenCalled();
      expect(lines).toContain(`test PR: ${error}`);
    });

    it("gives the step of the Linear issue and its error when Linear refuses the issue, and starts no watch", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      linear.createIssue.mockRejectedValue(new Error("Linear: no workflow state In Review"));
      await runner.claim();
      await runner.idle();
      expect(append(calls[0]!.options)).toContain("so you have no test tools: the Linear issue of the test PR failed: Linear: no workflow state In Review");
      expect(fake.watches.create).not.toHaveBeenCalled();
    });

    // The store syncs Linear about each 60 s: a retry before the sync does not see the issue that the runner made. The id
    // of the issue comes from the team, the branch and the PR, so Linear gives the same issue, not a second one.
    it("gives the Linear issue of the test PR the same id at a retry, after the start of the watch failed", async () => {
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      fake.issues.list.mockResolvedValue([]);
      fake.watches.list.mockResolvedValue([]);
      fake.watches.create.mockRejectedValueOnce(new Error("HTTP 503"));
      await runner.claim();
      await runner.idle();
      expect(append(calls[0]!.options)).toContain("the start of the test watch failed: HTTP 503");
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(linear.createIssue).toHaveBeenCalledTimes(2);
      const [first, second] = linear.createIssue.mock.calls.map(([input]) => input.id);
      expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(second).toBe(first);
      expect(first).toBe(stableIssueId("test-pr:WT:watchtower/release-checks:123"));
      expect(stableIssueId("test-pr:WT:watchtower/release-checks:124")).not.toBe(first);
    });

    // A person closed, archived or deleted the test issue while the PR stays open. Linear gives back the issue with the
    // id also when it is closed or archived, and refuses the id of a deleted one. The runner tries the id of the next
    // try number, and the watch starts on the new issue. The archived issue has an open status: only its archived flag
    // makes the runner skip it.
    it.each([
      [
        "closed",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.getIssue.mockImplementation(async (key: string) => ({ ...issue({ key }), status: key === "WT-200" ? "Done" : "In Review", closedAt: key === "WT-200" ? "2026-11-01T00:00:00.000Z" : null })),
        "test PR: the Linear issue WT-200 is Done, so the runner makes another issue",
      ],
      [
        "archived",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.getIssue.mockImplementation(async (key: string) => ({ ...issue({ key }), status: "In Review", closedAt: null, archived: key === "WT-200" })),
        "test PR: the Linear issue WT-200 is archived, so the runner makes another issue",
      ],
      [
        "deleted",
        (linear: ReturnType<typeof setup>["linear"]) =>
          linear.createIssue.mockRejectedValueOnce(new LinearDeletedIdError('Linear could not create the issue "Release checks: the test PR": WT-199 has this id and is deleted.')),
        `test PR: the Linear issue with the id ${stableIssueId("test-pr:WT:watchtower/release-checks:123")} is deleted, so the runner makes another issue`,
      ],
    ])("makes the Linear issue of the test PR again with another id when the issue with the id is %s, and starts the watch on the new issue", async (_state, gone, line) => {
      const lines: string[] = [];
      const { fake, runner, calls, github, linear } = setup({ queue: [checkRun()], env, script: passAll, repos, releaseCheckWrites: true, log: (l) => lines.push(l) });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      fake.issues.list.mockResolvedValue([]);
      fake.watches.list.mockResolvedValue([]);
      gone(linear);
      await runner.claim();
      await runner.idle();
      const ids = linear.createIssue.mock.calls.map(([input]) => input.id);
      expect(ids).toEqual([stableIssueId("test-pr:WT:watchtower/release-checks:123"), stableIssueId("test-pr:WT:watchtower/release-checks:123:1")]);
      const made = linear.created.get(ids[1]!)!;
      expect(fake.watches.create).toHaveBeenCalledTimes(1);
      expect(fake.watches.create).toHaveBeenCalledWith(expect.objectContaining({ issue: made, branch: BRANCH }), { team: "WT" });
      expect(lines).toContain(line);
      expect(lines).toContain(`test PR: the runner made the Linear issue ${made}`);
      expect(append(calls[0]!.options)).toContain("A write goes only to the test PR #123 and its watch.");
    });

    // ADR 0036: each check run reads release_check_writes of the store at its turn. The same check run is claimed three
    // times, so that each has the checks of withChecks.
    it("gives the next check run the test tools after release_check_writes of the store turns on, and none after it turns off", async () => {
      const store = await storeSettings({ releaseCheckWrites: false });
      const { fake, runner, calls, github } = setup({ queue: [checkRun()], env, script: passAll, repos, settings: store.settings });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      await store.write({ releaseCheckWrites: true });
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      await store.write({ releaseCheckWrites: false });
      fake.runs.claim.mockResolvedValueOnce(checkRun());
      await runner.claim();
      await runner.idle();
      expect(calls.map((c) => c.options.allowedTools)).toEqual([
        ["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])],
        ["Read", "Glob", "Grep", ...mcp([...BASE, ...TEST_TOOL_NAMES, "drain_stop"])],
        ["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])],
      ]);
      expect(append(calls[1]!.options)).toContain("A write goes only to the test PR #123 and its watch.");
    });

    it("gives no other run the test tools, and opens no test PR for it", async () => {
      const { runner, calls, github } = setup({ env, repos, releaseCheckWrites: true });
      await runner.claim();
      await runner.idle();
      for (const name of mcp(TEST_TOOL_NAMES)) expect(calls[0]!.options.allowedTools).not.toContain(name);
      expect(append(calls[0]!.options)).not.toContain("test PR");
      expect(github.findOpenPr).not.toHaveBeenCalledWith(expect.objectContaining({ branch: BRANCH }));
      expect(github.commitFile).not.toHaveBeenCalled();
    });

    it("gives no test tools, with one log line and the reason in the prompt, when the runner cannot read the target repo", async () => {
      const lines: string[] = [];
      const { fake, runner, calls, github } = setup({
        queue: [checkRun()],
        env,
        script: passAll,
        repos: fixedRepos(null),
        releaseCheckWrites: true,
        log: (l) => lines.push(l),
      });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toEqual(["Read", "Glob", "Grep", ...mcp([...BASE, "drain_stop"])]);
      expect(append(calls[0]!.options)).toContain("so you have no test tools: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO");
      expect(github.pushHead).not.toHaveBeenCalled();
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([
        "release_check_writes: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools until a later read works",
      ]);
    });

    // ADR 0036: a new release_check_writes of the store logs again, with no restart.
    it("logs the line of the test tools when release_check_writes of the store turns on and the runner cannot read the target repo", async () => {
      const lines: string[] = [];
      const store = await storeSettings({ releaseCheckWrites: false });
      setup({ env, repos: fixedRepos(null), settings: store.settings, log: (l) => lines.push(l) });
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([]);
      await store.write({ releaseCheckWrites: true });
      expect(lines.filter((l) => l.startsWith("release_check_writes"))).toEqual([
        "release_check_writes: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so no check run gets the test tools until a later read works",
      ]);
    });

    it("gives the test tools of a check run the target of a read of a pass, not the target at the start of the runner", async () => {
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        await call("test_start_run", { pr: 123, kind: "handoff" });
        yield result();
      };
      const renamed = fixedRepos("acme/old");
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos: renamed, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      renamed.set("buzdyk/watchtower");
      await renamed.pass("test").read();
      await runner.claim();
      await runner.idle();
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "handoff" });
    });

    it("posts a review thread with the github of the runner, starts an answer run, and ends done while that run goes on", async () => {
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        await call("test_post", { pr: 123, body: "Rename this.", path: "src/a.ts", line: 3 });
        await call("test_start_run", { pr: 123, kind: "answer" });
        await call("record_check_result", { checkId: "c1", result: "passed", body: "The answer run started." });
        yield result();
      };
      const { fake, runner, github, runUpdates } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.prHead).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL });
      expect(github.reviewComment).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, commitId: MAIN_SHA, path: "src/a.ts", line: 3, body: "Rename this." });
      expect(fake.runs.create).toHaveBeenCalledWith({ watchId: "wt", kind: "answer" });
      expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "cr1", result: "passed", body: "The answer run started." });
      expect(runUpdates().at(-1)).toEqual(["cr1", { status: "done", runner: RUNNER_ID, commits: [] }]);
      expect(runUpdates().filter(([id]) => id !== "cr1")).toEqual([]);
    });

    it("refuses a write to another PR than the open PR of the branch", async () => {
      let refused: unknown;
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        refused = await call("test_post", { pr: 9, body: "A comment." });
        yield result();
      };
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.commentPr).not.toHaveBeenCalled();
      expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("PR #9 is not the test PR. The test tools write only to the test PR #123 and its watch.") }] });
    });

    it("masks a secret in the body of a test_post", async () => {
      const script: Script = async function* ({ call }) {
        yield init("sdk-1");
        await call("test_post", { pr: 123, body: "token gh-secret-123" });
        yield result();
      };
      const { fake, runner, github } = setup({ queue: [checkRun()], env, script, repos, releaseCheckWrites: true });
      withChecks(fake);
      withTestPr(github, TEST_URL);
      watched(fake, TEST_URL);
      await runner.claim();
      await runner.idle();
      expect(github.commentPr).toHaveBeenCalledWith({ cwd: "/repo", url: TEST_URL, body: "token [redacted]" });
    });
  });

  describe("by the team of the runner (ADR 0033)", () => {
    const CHECK = "mcp__watchtower__record_check";
    const ASK_LINE = "When a check can be done only after the change is on main and live, call record_ask";

    it("sends the team on the lease, the claim and the runner report, with the repo, the contract version, the host and the code", async () => {
      const identity = { host: "ns-devbox", code: { commit: null, digest: "d".repeat(64) } };
      const { fake, runner } = setup({ env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), identity });
      const stop = new AbortController();
      const serving = runner.serve(stop.signal);
      await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled());
      stop.abort();
      await serving;
      await runner.stop();
      await runner.release();
      expect(fake.runner.lease).toHaveBeenCalledWith(TEST_LEASE, expect.objectContaining({ team: "NS" }));
      expect(fake.runs.claim).toHaveBeenCalledWith(expect.objectContaining({ team: "NS" }));
      expect(fake.wakeups.pending).toHaveBeenCalledWith({ team: "NS" });
      expect(fake.runner.report).toHaveBeenCalledWith(
        { claimStop: null, usageLimit: null, repo: "buzdyk/hapsland", contract: CONTRACT_VERSION, slots: { maxRuns: 5, active: 0, forced: 0, chats: 0 }, openPrs: { count: 0, limit: 4 }, targetRepo: { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null }, linear: { key: "NS", problem: null, checkedAt: expect.any(String) }, ...identity, runner: TEST_LEASE.runner },
        { team: "NS" },
      );
      expect(fake.runner.release).toHaveBeenCalledWith({ runner: TEST_LEASE.runner }, expect.objectContaining({ team: "NS" }));
    });

    it("sends the new name of the repo in the runner report after a refresh gave it (WT-900)", async () => {
      const r = fixedRepos("buzdyk/watchtower");
      const { fake, runner } = setup({ env, repos: r });
      // Claims until a claim sends no report: the slots and the state of the claim do not change after that, so only
      // the new name can make the next report.
      let stable = -1;
      for (let i = 0; i < 5 && fake.runner.report.mock.calls.length !== stable; i++) {
        stable = fake.runner.report.mock.calls.length;
        await runner.claim();
        await runner.idle();
      }
      expect(fake.runner.report.mock.calls.length).toBe(stable);
      r.set("vibegarage/watchtower");
      await r.pass("test").read();
      await runner.claim();
      await runner.idle();
      const reports = fake.runner.report.mock.calls.slice(stable).map(([report]) => report);
      expect(reports).toEqual([expect.objectContaining({ repo: "vibegarage/watchtower" })]);
      expect(fake.runner.report.mock.calls[0]![0].repo).toBe("buzdyk/watchtower");
    });

    it("gives record_extraction the teams of GET /runners and its own team, and only its own team when the list fails", async () => {
      const descriptions: string[] = [];
      const script: Script = async function* ({ tools }) {
        descriptions.push(tools.tools.find((t) => t.name === "record_extraction")!.description);
        yield init("sdk-1");
        yield result();
      };
      const listed = setup({ env, team: "NS", script });
      // A team token gets only the team key of the other teams.
      listed.fake.runner.list.mockResolvedValue([
        { team: "AB" },
        { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null },
        { team: "WT" },
      ]);
      await listed.runner.claim();
      await listed.runner.idle();
      expect(descriptions.at(-1)).toContain("the Linear team (AB, NS, WT).");
      const lines: string[] = [];
      const failed = setup({ env, team: "NS", script, log: (l) => lines.push(l) });
      failed.fake.runner.list.mockRejectedValue(new Error("HTTP 503"));
      await failed.runner.claim();
      await failed.runner.idle();
      expect(descriptions.at(-1)).toContain("the Linear team (NS).");
      expect(lines).toContain("run run1: the runner cannot list the runners, so record_extraction takes only NS: Error: HTTP 503");
    });

    it("gives record_check and its line in the runner of WT", async () => {
      const lines: string[] = [];
      const { runner, calls } = setup({ env, repos: fixedRepos("buzdyk/watchtower"), log: (l) => lines.push(l) });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toContain(CHECK);
      expect(append(calls[0]!.options)).toContain("call record_check with a short title");
      expect(append(calls[0]!.options)).not.toContain(ASK_LINE);
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([]);
    });

    it("gives no record_check, and the line of record_ask, in the runner of another team, also in the Watch Tower repo", async () => {
      const { runner, calls } = setup({ env, team: "NS", repos: fixedRepos("buzdyk/watchtower") });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).not.toContain(CHECK);
      expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__record_ask");
      expect(append(calls[0]!.options)).toContain(ASK_LINE);
      expect(append(calls[0]!.options)).not.toContain("call record_check");
    });

    it("gives record_check in the runner of WT also when it cannot read its repo, with one line and the reason", async () => {
      const lines: string[] = [];
      const repos = fixedRepos(null, "the origin is not a GitHub URL");
      const { runner, calls } = setup({ env, repos, log: (l) => lines.push(l) });
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).toContain(CHECK);
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([
        "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO (the origin is not a GitHub URL), " +
          "so until a later read works the runner report has no repo, and the poll drops no check of another repo",
      ]);
    });

    it("says only the report in the line of a runner of another team, which polls no check", () => {
      const lines: string[] = [];
      setup({ env, team: "NS", repos: fixedRepos(null), log: (l) => lines.push(l) });
      expect(lines.filter((l) => l.startsWith("repo:"))).toEqual([
        "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO, so until a later read works the runner report has no repo",
      ]);
    });

    it("gives a check run no test tools in the runner of another team", async () => {
      const { fake, runner, calls } = setup({ queue: [checkRun()], env, team: "NS", repos: fixedRepos("buzdyk/watchtower"), releaseCheckWrites: true });
      withChecks(fake);
      await runner.claim();
      await runner.idle();
      expect(calls[0]!.options.allowedTools).not.toContain("mcp__watchtower__test_post");
    });
  });
});

// search_web: a scoping run and a chat search the web through a search session; no other run has it (ADR 0030).
describe("search_web", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const FENCE = '<untrusted-web-data search="s1">\nfindings\n</untrusted-web-data>';
  const fakeSearch = () => ({
    ask: vi.fn(async (_run: { id: string; watchId: string | null; chatId: string | null }, _question: string, _signal?: AbortSignal, _usage?: (modelUsage: QueryUsage, sessionId: string) => void) => FENCE),
  });
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;
  const signal = { signal: new AbortController().signal };
  const gateReason = async (options: Options, tool_name: string) => {
    const gate = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const out = (await gate({ hook_event_name: "PreToolUse", tool_name, tool_input: {} } as never, "t1", signal)) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return out.hookSpecificOutput;
  };
  let answer: unknown;
  const searchOnce: Script = async function* ({ call }) {
    yield init("sdk-1", [{ name: "linear", status: "connected" }]);
    answer = await call("search_web", { question: "What is the rate limit of the Linear API?" });
    yield result();
  };

  it("a scoping run that holds the draft has search_web, the search lines, and gets the fence", async () => {
    const webSearch = fakeSearch();
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    await runner.claim();
    await runner.idle();
    const { options, prompt } = calls[0]!;
    expect(options.allowedTools).toEqual(expect.arrayContaining(["mcp__watchtower__search_web", "mcp__watchtower__save_draft"]));
    expect(webSearch.ask).toHaveBeenCalledWith({ id: "run1", watchId: "w1", chatId: null }, "What is the rate limit of the Linear API?", expect.any(AbortSignal), expect.any(Function));
    expect(answer).toEqual({ content: [{ type: "text", text: FENCE }] });
    expect(append(options)).toContain("Call search_web with a question");
    expect(append(options)).toContain("cite the URL of its source");
    expect(prompt).toContain("cite the URLs of its sources in the spec");
    expect(await gateReason(options, "WebSearch")).toMatchObject({ permissionDecision: "deny" });
  });

  it("posts the usage of the search session with the source search, in the queue of the turn", async () => {
    const webSearch = fakeSearch();
    webSearch.ask.mockImplementationOnce(async (_run, _question, _signal, usage) => {
      usage?.({ "claude-haiku-5-5": modelUsage() }, "sdk-search");
      return FENCE;
    });
    const posted = deferred();
    const { fake, runner } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    fake.runs.addUsage.mockImplementationOnce(async () => {
      await posted.promise;
      return { inputTokens: 100, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400, costUsd: 0.5, queries: 1 };
    });
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.addUsage).toHaveBeenCalled());
    await settled();
    // The flush before the status of the run waits for the search usage post. A scoping run ends as waiting.
    expect(fake.runs.update).not.toHaveBeenCalledWith("run1", expect.objectContaining({ status: expect.any(String) }));
    posted.resolve();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenLastCalledWith("run1", expect.objectContaining({ status: "waiting" }));
    expect(fake.runs.addUsage.mock.calls.map(([runId, body]) => [runId, body.sessionId, body.source, Object.keys(body.models)])).toEqual([["run1", "sdk-search", "search", ["claude-haiku-5-5"]]]);
  });

  it("a scoping run without the draft tools has search_web too", async () => {
    const webSearch = fakeSearch();
    const { fake, runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()], webSearch, script: searchOnce });
    fake.drafts.get.mockResolvedValue(draft({ runId: "another-run" }));
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).not.toContain("mcp__watchtower__save_draft");
    expect(options.allowedTools).toContain("mcp__watchtower__search_web");
    expect(webSearch.ask).toHaveBeenCalledTimes(1);
  });

  it("a chat has search_web and the search lines, and disallows WebSearch and WebFetch", async () => {
    const webSearch = fakeSearch();
    const chat = run({ issue: null, kind: "chat", prompt: "What changed in the SDK?" });
    const { runner, calls } = setup({ queue: [chat], webSearch, script: searchOnce });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).toContain("mcp__watchtower__search_web");
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(append(options)).toContain("Call search_web with a question");
    expect(webSearch.ask).toHaveBeenCalledWith({ id: "run1", watchId: null, chatId: "c1" }, "What is the rate limit of the Linear API?", expect.any(AbortSignal), expect.any(Function));
  });

  it("a dev run with Bash has no search_web and no search lines, and the gate denies WebSearch and WebFetch", async () => {
    const webSearch = fakeSearch();
    const { runner, calls } = setup({ queue: [run()], webSearch });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.tools).toContain("Bash");
    expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
    expect(options.allowedTools).not.toContain("WebSearch");
    expect(append(options)).not.toContain("search_web");
    for (const name of ["WebSearch", "WebFetch"]) {
      expect(await gateReason(options, name)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("search_web"),
      });
    }
    expect(webSearch.ask).not.toHaveBeenCalled();
  });

  for (const kind of ["handoff", "answer", "merge"] as const) {
    it(`a ${kind} run has no search_web, and the gate denies WebSearch and WebFetch`, async () => {
      const { fake, runner, calls } = setup({ queue: [run({ kind })], found: issue({ status: "In Review" }), webSearch: fakeSearch() });
      fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl }));
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
      for (const name of ["WebSearch", "WebFetch"]) expect(await gateReason(options, name)).toMatchObject({ permissionDecision: "deny" });
    });
  }

  it("a check run has no search_web, disallows WebSearch and WebFetch, and the gate denies them", async () => {
    const checkRun = run({ id: "cr1", watchId: "wc1", issue: null, kind: "check", prompt: "" });
    const { fake, runner, calls } = setup({ queue: [checkRun], webSearch: fakeSearch() });
    fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "cr1" })]);
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect(options.allowedTools).not.toContain("mcp__watchtower__search_web");
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    for (const name of ["WebSearch", "WebFetch"]) expect(await gateReason(options, name)).toMatchObject({ permissionDecision: "deny" });
  });
});

// The runner gives the rule of no load to each run with Bash, by the tools of the run (WT-922).
describe("the rule of no load in a turn", () => {
  const RULE = "Do not prove or reproduce a flaky test by load";
  const append = (options: Options) => (options.systemPrompt as { append: string }).append;

  it("gives the rule to a dev run, which has Bash", async () => {
    const { runner, calls } = setup({ queue: [run({ kind: "dev" })], found: issue({ status: "In Progress" }) });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).toContain("Bash");
    expect(append(calls[0]!.options)).toContain(RULE);
  });

  it("gives no rule to a scoping run, which has no Bash", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run()] });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.tools).not.toContain("Bash");
    expect(append(calls[0]!.options)).not.toContain(RULE);
  });
});
