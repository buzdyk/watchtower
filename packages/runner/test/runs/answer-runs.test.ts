import { Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import {
  calling,
  init,
  issue,
  MAIN_SHA,
  PR_OPENED_AT,
  message,
  result,
  run,
  RUNNER_ID,
  wakeup,
  watchWithRuns,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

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

  it("put the message of the user after /answer-pr", async () => {
    const { fake, runner, calls } = setup({ queue: [answerRun({ prompt: "Skip the nits." })], found: inReview });
    withPr(fake);
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.prompt).toMatch(/^\/wt:answer-pr 9\n[\s\S]*Skip the nits\.$/);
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
      script: calling(["save_replies", { headSha, replies: [reply] }], ["save_replies", { headSha, replies: [reply] }]),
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
      script: calling(["save_replies", { headSha, replies: [reply] }]),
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
      script: calling(["save_replies", { headSha, replies: [reply] }]),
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
      script: calling(),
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
