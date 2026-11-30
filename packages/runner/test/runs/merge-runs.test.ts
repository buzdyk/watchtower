import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import {
  calling,
  deferred,
  fakeCheckout,
  init,
  issue,
  MAIN_SHA,
  PR_OPENED_AT,
  result,
  run,
  RUNNER_ID,
  settled,
  wakeup,
  watchWithRuns,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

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
      script: calling(["push_branch", {}]),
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
