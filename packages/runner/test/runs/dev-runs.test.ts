import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, DRAIN_MS, drainedError, Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { LinearLastingError } from "../../src/linear.ts";
import { POST_TIMEOUT_MS } from "../../src/post.ts";
import { drainRequest } from "../../src/prompts.ts";
import {
  assistant,
  askInput,
  calling,
  check as checkOf,
  fakeClient,
  init,
  issue,
  linearComment,
  message,
  question,
  result,
  run,
  RUNNER_ID,
  wakeup,
  watchWithRuns,
  type Script,
  shortPostWaits,
} from "../fakes.ts";
import { NO_PR, FAILED, SAVE_PLAN, OPEN_PR, setup } from "../runs-harness.ts";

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

    // Each row: the tool calls of the agent after the request, and the end of the run. A hand back ends the run, also
    // after the request (WT-847: the usual end), and also with drain_stop in the same turn: the run is not drained.
    const HAND_BACK: [string, Record<string, unknown>] = ["hand_back", { gap: "No store chosen." }];
    it.each<[string, [string, Record<string, unknown>][], Record<string, unknown>]>([
      ["ends the run as usual when the agent ends the turn another way after the request", [OPEN_PR], { status: "done" }],
      ["ends the run as after a hand back when the agent hands back after the request", [HAND_BACK], { status: "done", handBack: { reason: null, gap: "No store chosen." } }],
      ["ends the run as after a hand back, not drained, when the agent calls hand_back and drain_stop in one turn", [HAND_BACK, ["drain_stop", { note: NOTE }]], { status: "done", handBack: { reason: null, gap: "No store chosen." } }],
      ["sets the run waiting after a question that comes after the request", [["ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres")]], { status: "waiting" }],
    ])("%s", async (_name, made, end) => {
      const shared = fakeClient();
      const { runner, fake, linear, runUpdates } = setup({
        shared,
        script: async function* ({ options, call }) {
          yield init("sdk-1");
          shared.drain.record = drainRecord();
          await runner.poll();
          expect(await contextOf(options, toolResult())).toEqual([drainRequest("dev")]);
          for (const [name, args] of made) await call(name, args);
          yield result(made[0] === OPEN_PR ? {} : { subtype: "error_during_execution" });
        },
      });
      await runner.claim();
      await runner.idle();
      expect(fake.runs.interrupt).not.toHaveBeenCalled();
      expect(fake.runs.addMessage).not.toHaveBeenCalledWith("run1", { text: expect.stringContaining("drain"), note: true }, expect.anything());
      if (end.handBack) expect(linear.setStatus).toHaveBeenLastCalledWith("WT-12", "Scoping");
      expect(runUpdates().at(-1)).toEqual(["run1", { ...end, runner: RUNNER_ID, commits: null }]);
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
  });

  it("hand_back comments once and moves the issue to Scoping", async () => {
    const { runner, linear } = setup({
      queue: [run()],
      script: calling(["hand_back", { gap: "No store chosen." }]),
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
      script: calling(["hand_back", { gap: "No store chosen." }]),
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
      script: calling(OPEN_PR),
    });
    await runner.claim();
    await runner.idle();
    expect(github.push).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs" });
    expect(runUpdates()).toContainEqual(["run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }]);
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: null });
  });

  it("open_pr keeps the URL and time of the watch when gh gives its PR with a new URL after a move of the repo", async () => {
    const { fake, runner, github, runUpdates } = setup({
      script: calling(OPEN_PR),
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
      script: calling(OPEN_PR),
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ prUrl: "https://github.com/buzdyk/watchtower/pull/7" }));
    await runner.claim();
    await runner.idle();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: "https://github.com/buzdyk/watchtower/pull/7" });
  });

  it("open_pr gives the watch its PR in place of a URL with no PR number", async () => {
    const { fake, runner, runUpdates } = setup({
      script: calling(OPEN_PR),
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
      script: calling(),
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.get).toHaveBeenCalledWith("run1");
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus.mock.calls).toEqual([["WT-12", "In Progress"]]);
  });

  it("fail a dev run that opened no PR, also when the watch has a PR from an earlier run", async () => {
    const { fake, runner, runUpdates } = setup({
      script: calling(),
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

  // Each row: the git state of the branch, and the error of the run.
  it.each<[string, (github: ReturnType<typeof setup>["github"]) => void, unknown]>([
    ["when its branch has commits ahead of its base", (github) => github.ahead.mockResolvedValue(2), NO_PR],
    [
      "when its worktree has uncommitted changes",
      (github) => {
        github.ahead.mockResolvedValue(0);
        github.uncommitted.mockResolvedValue(["src/a.ts"]);
      },
      NO_PR,
    ],
    ["when the runner cannot read its branch", (github) => github.ahead.mockRejectedValue(new Error("git rev-list failed")), expect.stringContaining("could not read the branch of the run: git rev-list failed")],
    ["when git gives no count of the commits ahead", (github) => github.ahead.mockResolvedValue(NaN), expect.stringContaining("could not read the branch of the run: git gave no count")],
  ])("fail a dev run that saved a document and opened no PR %s", async (_name, arrange, error) => {
    const { runner, github, linear, runUpdates } = setup({ script: calling(SAVE_PLAN) });
    arrange(github);
    await runner.claim();
    await runner.idle();
    // A branch with uncommitted changes fails before the read of the commits ahead.
    for (const [input] of github.ahead.mock.calls) expect(input).toEqual({ cwd: "/repo/.worktrees/wt-12", base: "main" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("read no git state of a dev run that ends with no PR and no document", async () => {
    const { runner, github, runUpdates } = setup({
      script: calling(),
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
          await call("ask_question", askInput("Plan or PR?", "Plan", "PR"));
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
      script: calling(SAVE_PLAN, OPEN_PR),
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
      script: calling(),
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
      script: calling(SAVE_PLAN),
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
      script: calling(SAVE_PLAN),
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
      script: calling(OPEN_PR),
    });
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "git push failed: rejected", runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
  });

  it("end done when open_pr fails and a later open_pr call opens the PR", async () => {
    const { runner, github, runUpdates } = setup({
      script: calling(OPEN_PR, OPEN_PR),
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
      script: calling(OPEN_PR, OPEN_PR),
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
      script: calling(OPEN_PR, ["hand_back", { gap: "No store chosen." }]),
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
      script: calling(OPEN_PR, OPEN_PR),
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
      script: calling(OPEN_PR),
    });
    fake.runs.get.mockResolvedValue(stored({ prUrl: "https://github.com/buzdyk/watchtower/pull/1" }));
    fake.watches.setPr.mockRejectedValueOnce(new Error("HTTP 503"));
    await runner.claim();
    await runner.idle();
    const error = "The PR https://github.com/buzdyk/watchtower/pull/9 is open. HTTP 503";
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
  });

  // A chat turn on a stored dev run: the user writes the message m1, and turn() resumes the run with it.
  function chatOn(over: Partial<Run>, opts: Parameters<typeof setup>[0] = {}, text = "Go on.") {
    const s = setup({ queue: [], ...opts });
    s.fake.runs.get.mockResolvedValue(s.stored({ kind: "dev", branch: "greg/wt-12", worktree: "/wt", ...over }));
    s.fake.watches.messages.mockResolvedValue([message({ id: "m1", text })]);
    s.fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    const turn = async () => {
      await s.runner.poll();
      await s.runner.idle();
    };
    return { ...s, turn };
  }

  it.each([
    ["fail a chat turn on a done run with a PR when its open_pr push fails", { status: "done" as const, prUrl: "https://github.com/buzdyk/watchtower/pull/9" }],
    ["fail the run on a chat turn whose open_pr fails", { status: "failed" as const }],
  ])("%s", async (_name, over) => {
    const { github, runUpdates, turn } = chatOn(over, { script: calling(OPEN_PR) }, "Open the PR.");
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    await turn();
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
      script: calling(),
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
      script: calling(),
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
    const { fake, runUpdates, calls, turn } = chatOn({ status: "done" }, { script: calling() }, "Why did you hand it back?");
    await turn();
    // Only the read of the kind of the run in the poll, and the read of the run to resume. No read of its PR.
    expect(fake.runs.get).toHaveBeenCalledTimes(2);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(calls[0]!.options.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  });

  // The agent has no GitHub token (ADR 0012), so the runner fetches origin before each resume of a dev run.
  it("fetch origin in the worktree before the turn of a resumed dev run", async () => {
    const { fake, github, calls, turn } = chatOn({ status: "done" }, { script: calling() }, "Merge origin/main, then go on.");
    await turn();
    expect(github.fetch.mock.calls).toEqual([[{ cwd: "/wt", signal: expect.any(AbortSignal) }]]);
    // The fetch ends before the turn starts: the ack of the wakeup is at the start of the turn.
    expect(github.fetch.mock.invocationCallOrder[0]).toBeLessThan(fake.wakeups.ack.mock.invocationCallOrder[0]!);
    expect(calls).toHaveLength(1);
  });

  it("start the turn of a resumed dev run when the fetch of origin fails, and log the error", async () => {
    const log = vi.fn();
    const { github, calls, turn } = chatOn({ status: "done" }, { log, script: calling() });
    github.fetch.mockRejectedValueOnce(new Error("git fetch failed: fatal: unable to access"));
    await turn();
    expect(calls).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      "run run1: git fetch origin failed: git fetch failed: fatal: unable to access. The turn starts on the refs that it has.",
    );
  });

  it("not fetch origin for a resumed dev run when the runner stops before the fetch", async () => {
    const { fake, runner, github, stored, turn } = chatOn({ status: "done" }, { script: calling() });
    let stopping: Promise<void> | undefined;
    fake.runs.update.mockImplementation(async (_id: string, input: unknown) => {
      const patch = input as Partial<Run>;
      if (patch.status === "running" && !stopping) stopping = runner.stop();
      return stored({ kind: "dev", worktree: "/wt", ...patch });
    });
    await turn();
    await stopping;
    expect(stopping).toBeDefined();
    expect(github.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a chat", { kind: "chat" as const, issue: null, worktree: null }],
    ["a scoping run", { kind: "scoping" as const, worktree: null }],
  ])("not fetch origin before the turn of %s", async (_name, over) => {
    const { fake, github, calls, turn } = chatOn({ status: "done", ...over }, { script: calling() });
    // A chat run reads the messages of its chat, another run the messages of its watch.
    fake.chats.messages.mockResolvedValue([message({ id: "m1", text: "Go on." })]);
    await turn();
    expect(calls).toHaveLength(1);
    expect(github.fetch).not.toHaveBeenCalled();
  });

  it("leave a failed run failed, with its earlier error, after a chat turn that opens no PR", async () => {
    const { runUpdates, turn } = chatOn(FAILED, { script: calling() }, "Why did it fail?");
    await turn();
    expect(runUpdates()[0]).toEqual([
      "run1",
      { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: FAILED },
    ]);
    expect(runUpdates().at(-1)).toEqual(["run1", { ...FAILED, runner: RUNNER_ID, commits: null }]);
  });

  it("leave a failed run failed, with its earlier error, after a chat turn that fails, and tell the user in the messages and the log", async () => {
    const logs: string[] = [];
    const script: Script = async function* () {
      yield init("sdk-1");
      throw new Error("overloaded lin_api_secret.");
    };
    const { fake, runUpdates, turn } = chatOn(FAILED, { env: { LINEAR_TOKEN: "lin_api_secret" }, log: (line) => logs.push(line), script }, "Why did it fail?");
    await turn();
    expect(runUpdates().at(-1)).toEqual(["run1", { ...FAILED, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledTimes(1);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded [redacted].", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(logs).toEqual(["turn of run run1: Error: overloaded [redacted]. The run stays failed with its earlier error."]);
  });

  it("leave a failed run failed, with its earlier error, after the restart turn of its chat turn fails, and tell the user", async () => {
    const logs: string[] = [];
    const script: Script = async function* () {
      yield init("sdk-1");
      throw new Error("overloaded");
    };
    const { fake, runUpdates, turn } = chatOn({ status: "interrupted", chatBefore: FAILED }, { log: (line) => logs.push(line), script });
    fake.wakeups.pending.mockReset().mockResolvedValueOnce([wakeup({ reason: "runner-restarted", refId: "run1" })]);
    await turn();
    expect(runUpdates().at(-1)).toEqual(["run1", { ...FAILED, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(logs).toEqual(["turn of run run1: Error: overloaded. The run stays failed with its earlier error."]);
  });

  // The agent replied before the error, so the note does not say that it could not reply.
  it("leave a failed run failed after a chat turn that replies and then fails, and say that the turn failed", async () => {
    const script: Script = async function* () {
      yield init("sdk-1");
      yield assistant([{ type: "text", text: "Because X." }]);
      throw new Error("overloaded lin_api_secret.");
    };
    const { fake, runUpdates, turn } = chatOn(FAILED, { env: { LINEAR_TOKEN: "lin_api_secret" }, script }, "Why did it fail?");
    await turn();
    expect(runUpdates().at(-1)).toEqual(["run1", { ...FAILED, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: "Because X.", subagent: null }, { timeoutMs: POST_TIMEOUT_MS }],
      ["run1", { text: "The turn of the agent failed: Error: overloaded [redacted].", note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
  });

  it("leave a failed run waiting after a chat turn that asks", async () => {
    const options = [
      { key: "a", label: "Yes" },
      { key: "b", label: "No" },
    ];
    const { fake, runUpdates, turn } = chatOn(FAILED, { script: calling(["ask_question", { question: "Push again?", options, recommendation: "a" }]) }, "Why did it fail?");
    await turn();
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1" }));
    // The runner sets the run waiting after the turn of the question.
    expect(runUpdates()).toEqual([
      ["run1", { status: "running", error: null, wakeupId: "w1", wakeupIds: ["w1"], runner: expect.any(String), chatBefore: FAILED }],
      ["run1", { cwd: "/wt" }],
      ["run1", { status: "waiting", runner: RUNNER_ID, commits: null }],
    ]);
    expect(fake.runs.addMessage).not.toHaveBeenCalledWith("run1", expect.objectContaining({ text: expect.stringMatching(/could not reply/) }));
  });

  it("end a failed run done after a chat turn that opens the PR", async () => {
    const { runUpdates, turn } = chatOn(FAILED, { script: calling(OPEN_PR) }, "Open the PR.");
    await turn();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  it("end a failed run done after a chat turn that saves a document, and the save gives no error", async () => {
    let res: unknown;
    const script: Script = async function* ({ call }) {
      yield init("sdk-1");
      res = await call(...SAVE_PLAN);
      yield result();
    };
    const { github, runUpdates, turn } = chatOn(FAILED, { script }, "Write the plan.");
    github.ahead.mockResolvedValue(0);
    await turn();
    expect(res).toEqual(expect.not.objectContaining({ isError: true }));
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
  });

  // Each row: the run before the turn, the commits ahead of its base, the end state of the run, the moves of the issue.
  type Chat = ReturnType<typeof chatOn>;
  const PR7 = "https://github.com/o/r/pull/7";
  const OVERLOADED = { status: "failed" as const, error: "The turn of the agent failed: overloaded." };
  it.each<[string, Partial<Run>, number, Record<string, unknown>, string[][], ((s: Chat) => void)?, ((s: Chat) => void)?]>([
    // No PR, so no handoff run.
    ["end a failed run done after a chat turn that saves a document, and move the issue to In Review (ADR 0028)", FAILED, 0, { status: "done" }, [["WT-12", "In Review"]]],
    [
      "leave a failed run failed after a chat turn that saves a document when its branch has commits ahead of its base",
      FAILED,
      2,
      FAILED,
      [],
      undefined,
      // The user sees in the messages that the run stays failed, and why.
      (s) => expect(s.fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: expect.stringContaining(NO_PR), note: true }, { timeoutMs: POST_TIMEOUT_MS }),
    ],
    [
      "leave a failed run failed, with its earlier error, after a chat turn that saves a document when the run has a PR",
      { status: "failed", error: "push failed", prUrl: PR7 },
      3,
      { status: "failed", error: "push failed" },
      [],
    ],
    ["leave a done dev run done, with its issue status, after a chat turn that saves a document", { status: "done" }, 0, { status: "done" }, []],
    [
      "count the commits of a failed dev run with a document against the base of the run when origin has it",
      { ...FAILED, base: "greg/wt-11" },
      0,
      { status: "done" },
      [["WT-12", "In Review"]],
      (s) => s.github.remoteBranches.mockResolvedValue(["main", "greg/wt-11"]),
      (s) => expect(s.github.ahead).toHaveBeenCalledWith(expect.objectContaining({ base: "greg/wt-11" })),
    ],
    [
      "leave a failed run failed, with its earlier error, after a chat turn whose save the api does not record",
      OVERLOADED,
      0,
      OVERLOADED,
      [],
      (s) => s.fake.runs.putDocument.mockRejectedValueOnce(new ApiRequestError(503, null)),
    ],
  ])("%s", async (_name, over, ahead, end, moves, before, after) => {
    const s = chatOn(over, { script: calling(SAVE_PLAN) }, "Write the plan.");
    s.github.ahead.mockResolvedValue(ahead);
    before?.(s);
    await s.turn();
    expect(s.linear.saveDocument).toHaveBeenCalledTimes(1);
    expect(s.runUpdates().at(-1)).toEqual(["run1", { ...end, runner: RUNNER_ID, commits: null }]);
    expect(s.linear.setStatus.mock.calls).toEqual(moves);
    expect(s.fake.runs.create).not.toHaveBeenCalled();
    after?.(s);
  });

  // Once: only the read after the save fails. A later read that succeeds must not end the run with a PR done.
  it.each([
    ["leave a failed run failed after a chat turn that saves a document when the run has a PR and the read of the PR fails once", { status: "failed" as const, error: "push failed", prUrl: PR7 }, true],
    ["fail a failed run after a chat turn that saves a document when the runner cannot read the PR of the run", FAILED, false],
  ])("%s", async (_name, over, once) => {
    let fake!: Chat["fake"];
    const script: Script = async function* ({ call }) {
      yield init("sdk-1");
      await call(...SAVE_PLAN);
      if (once) fake.runs.get.mockRejectedValueOnce(new Error("api down"));
      else fake.runs.get.mockRejectedValue(new Error("api down"));
      yield result();
    };
    const s = chatOn(over, { script }, "Write the plan.");
    fake = s.fake;
    s.github.ahead.mockResolvedValue(0);
    await s.turn();
    const error = "The agent ended, and the runner could not read the PR of the run: api down";
    expect(s.runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([["run1", { text: `The agent could not reply: ${error}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }]]);
    expect(s.linear.setStatus).not.toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("fail the run with the error of a chat turn that saves a document and then fails, and tell the user in the messages", async () => {
    const script: Script = async function* ({ call }) {
      yield init("sdk-1");
      await call(...SAVE_PLAN);
      throw new Error("overloaded");
    };
    const { fake, github, linear, runUpdates, turn } = chatOn(FAILED, { script }, "Write the plan.");
    github.ahead.mockResolvedValue(0);
    await turn();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "Error: overloaded", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage).toHaveBeenCalledWith("run1", { text: "The agent could not reply: Error: overloaded.", note: true }, { timeoutMs: POST_TIMEOUT_MS });
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("leave a failed run failed, with its earlier error, after a chat turn whose save Linear refuses", async () => {
    let res: unknown;
    const script: Script = async function* ({ call }) {
      yield init("sdk-1");
      res = await call("save_issue_document", { title: "T", content: "C", id: "doc9" });
      yield result();
    };
    const { linear, runUpdates, turn } = chatOn(OVERLOADED, { script }, "Update the plan.");
    linear.saveDocument.mockRejectedValueOnce(new Error("The document doc9 is not a document of WT-12."));
    await turn();
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not a document of WT-12") }] });
    expect(runUpdates().at(-1)).toEqual(["run1", { ...OVERLOADED, runner: RUNNER_ID, commits: null }]);
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["fail a failed run on a chat turn whose open_pr fails, and tell the user in the messages", [OPEN_PR]],
    ["post the open_pr error once in the messages after a chat turn on a failed run that saves a document and whose open_pr fails", [SAVE_PLAN, OPEN_PR]],
  ])("%s", async (_name, made) => {
    const logs: string[] = [];
    const { fake, github, linear, runUpdates, turn } = chatOn(FAILED, { log: (line) => logs.push(line), script: calling(...made) }, "Open the PR.");
    github.ahead.mockResolvedValue(0);
    await turn();
    const error = "The branch has no commits ahead of origin/main. Commit the change, then call open_pr again.";
    expect(linear.saveDocument).toHaveBeenCalledTimes(made.length - 1);
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error, runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.addMessage.mock.calls).toEqual([
      ["run1", { text: `The agent could not reply: ${error.replace(/\.$/, "")}.`, note: true }, { timeoutMs: POST_TIMEOUT_MS }],
    ]);
    expect(logs).toEqual([`turn of run run1: ${error.replace(/\.$/, "")}. The run stays failed.`]);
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
