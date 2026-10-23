import type { Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { LinearIssue } from "../src/linear.ts";
import { createRunner } from "../src/runner.ts";
import {
  deferred,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  question,
  result,
  run,
  session,
  wakeup,
  type Script,
} from "./fakes.ts";

const done: Script = async function* () {
  yield init("sdk-1");
  yield result();
};

function setup({
  script = done,
  found = issue(),
  queue = [run()],
  maxRuns,
  env,
}: { script?: Script; found?: LinearIssue; queue?: Run[]; maxRuns?: number; env?: NodeJS.ProcessEnv } = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(script);
  const linear = fakeLinear(found);
  const worktrees = fakeWorktrees();
  const github = fakeGitHub();
  const runner = createRunner({
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees,
    maxRuns,
    env,
    log: () => {},
  });
  const runUpdates = () => fake.runs.update.mock.calls;
  return { fake, runner, calls: q.calls, linear, worktrees, github, runUpdates };
}

describe("claim", () => {
  it("works a Todo issue as an implementation run in its worktree", async () => {
    const { fake, runner, calls, linear, worktrees, runUpdates } = setup();
    await runner.claim();
    await runner.idle();
    expect(linear.getIssue).toHaveBeenCalledWith("WT-12");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      branch: "greg/wt-12-store-the-runs",
    });
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Progress");
    expect(fake.sessions.create).toHaveBeenCalledWith({
      issue: "WT-12",
      kind: "implementation",
      worktree: "/repo/.worktrees/wt-12",
    });
    expect(calls[0]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(calls[0]!.prompt).toContain("WT-12 Store the runs");
    expect(calls[0]!.prompt).toContain("Keep each run in SQLite.");
    expect(runUpdates()).toEqual([
      ["run1", { sessionId: "s1", worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs" }],
      ["run1", { status: "done" }],
    ]);
  });

  it("works a Scoping issue as a scoping run and keeps its status", async () => {
    const { fake, runner, linear } = setup({ found: issue({ status: "Scoping" }) });
    await runner.claim();
    await runner.idle();
    expect(fake.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ kind: "scoping" }));
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("uses the kind of the run before the status", async () => {
    const { fake, runner, linear } = setup({
      queue: [run({ kind: "implementation" })],
      found: issue({ status: "In Progress" }),
    });
    await runner.claim();
    await runner.idle();
    expect(fake.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ kind: "implementation" }));
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it.each(["In Progress", "In Review", "Done", "Backlog"])(
    "fails a run without a kind on an issue in %s",
    async (status) => {
      const { fake, runner, worktrees, runUpdates } = setup({ found: issue({ status }) });
      await runner.claim();
      await runner.idle();
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
      expect(fake.sessions.create).not.toHaveBeenCalled();
      expect(runUpdates()).toEqual([
        ["run1", { status: "failed", error: expect.stringContaining(`WT-12 has status ${status}`) }],
      ]);
    },
  );

  it("fails the run when Linear fails", async () => {
    const { fake, runner, linear, runUpdates } = setup();
    linear.getIssue.mockRejectedValueOnce(new Error("Linear could not get WT-12: Entity not found"));
    await runner.claim();
    await runner.idle();
    expect(fake.sessions.create).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: "Linear could not get WT-12: Entity not found" }],
    ]);
  });

  it("fails the run when the worktree cannot be made", async () => {
    const { fake, runner, linear, worktrees, runUpdates } = setup();
    worktrees.ensureWorktree.mockRejectedValueOnce(new Error("make worktree NAME=wt-12 failed: no slot"));
    await runner.claim();
    await runner.idle();
    expect(fake.sessions.create).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
    expect(runUpdates()).toEqual([
      ["run1", { status: "failed", error: "make worktree NAME=wt-12 failed: no slot" }],
    ]);
  });

  it("fails the run with the error of a failed session", async () => {
    const { runner, runUpdates } = setup({
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_max_turns" });
      },
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "error_max_turns" }]);
  });

  it("keeps the run running while the session waits, and ends it after a restart", async () => {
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
    const first = setup({ script: asks, queue: [run({ mode: "interactive" })] });
    await first.runner.claim();
    await first.runner.idle();
    expect(first.runUpdates()).toHaveLength(1);
    expect(first.runUpdates()[0]![1]).toMatchObject({ sessionId: "s1" });

    const second = setup({ queue: [] });
    second.fake.runs.list.mockResolvedValueOnce([
      run({ id: "other", sessionId: "s9" }),
      run({ sessionId: "s1", mode: "interactive" }),
    ]);
    second.fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await second.runner.poll();
    await second.runner.idle();
    expect(second.runUpdates()).toEqual([["run1", { status: "done" }]]);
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
    expect(fake.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("serve claims runs until it stops", async () => {
    const { fake, runner } = setup();
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done" }));
    stop.abort();
    await serving;
  });
});

describe("implementation sessions", () => {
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
    expect(options.allowedTools).not.toContain("mcp__watchtower__hand_back");
    expect(options.permissionMode).toBe("bypassPermissions");
    expect(options.allowDangerouslySkipPermissions).toBe(true);
    expect(options.env).toEqual({ PATH: "/bin", HOME: "/home/greg" });
    const gate = options.hooks!.PreToolUse![0]!;
    expect(gate.matcher).toBeUndefined();
    const decision = await gate.hooks[0]!(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push" } } as never,
      "t1",
      { signal: new AbortController().signal },
    );
    expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  });

  it("get the implementation prompt with the steps", async () => {
    const { runner, calls } = setup({ queue: [run({ mode: "interactive" })] });
    await runner.claim();
    await runner.idle();
    const prompt = calls[0]!.prompt;
    expect(prompt).toContain("Issue: WT-12 Store the runs");
    expect(prompt).toContain("Keep each run in SQLite.");
    expect(prompt).toContain("call hand_back");
    expect(prompt).toContain("Do not push.");
    expect(prompt).toContain("Call open_pr");
  });

  it("in an autonomous run, get record_decision in place of ask_question and hand_back", async () => {
    const { runner, calls } = setup();
    await runner.claim();
    await runner.idle();
    const { prompt, options } = calls[0]!;
    expect(prompt).toContain("do not stop to ask. Call record_decision");
    expect(prompt).not.toContain("hand_back");
    expect(prompt).not.toContain("ask_question");
    const append = (options.systemPrompt as { append: string }).append;
    expect(append).toContain("record_decision");
    expect(append).not.toContain("ask_question");
    expect(options.allowedTools).toContain("mcp__watchtower__record_decision");
    expect(options.allowedTools).not.toContain("mcp__watchtower__ask_question");
    expect(options.allowedTools).not.toContain("mcp__watchtower__hand_back");
  });

  it("in an interactive run, keep ask_question and hand_back without record_decision", async () => {
    const { runner, calls } = setup({ queue: [run({ mode: "interactive" })] });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    expect((options.systemPrompt as { append: string }).append).toContain("call ask_question");
    expect(options.allowedTools).toEqual(
      expect.arrayContaining(["mcp__watchtower__ask_question", "mcp__watchtower__hand_back"]),
    );
    expect(options.allowedTools).not.toContain("mcp__watchtower__record_decision");
  });

  it("record a decision in an autonomous run and put it in the PR body", async () => {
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
          sessionId: "evil",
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
      expect.objectContaining({ sessionId: "s1", issue: "WT-12", pick: "a", reason: "Keep it local." }),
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
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done" }]);
  });

  it("end done after hand_back, with the run done", async () => {
    let hookOutput: unknown;
    const { fake, runner, linear, runUpdates } = setup({
      queue: [run({ mode: "interactive" })],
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
    expect(fake.sessions.update).toHaveBeenLastCalledWith("s1", { status: "done" });
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done" }]);
  });

  it("open_pr sets the PR URL on the run of the session", async () => {
    const { runner, github, runUpdates } = setup({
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
  });

  it("get the issue tools again after a restart, from the run of the session", async () => {
    const { fake, runner, calls } = setup({ queue: [] });
    fake.sessions.get.mockResolvedValueOnce(
      session({ kind: "implementation", status: "waiting", sdkSessionId: "sdk-1", worktree: "/wt" }),
    );
    fake.runs.list.mockResolvedValueOnce([
      run({ sessionId: "s1", branch: "greg/wt-12", worktree: "/wt", mode: "interactive" }),
    ]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls[0]!.options.allowedTools).toContain("mcp__watchtower__hand_back");
    expect(fake.runs.list).toHaveBeenCalledTimes(1);
  });
});

describe("scoping sessions", () => {
  it("keep the read-only tools and the default permissions, without secrets in the env", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), env: { LINEAR_TOKEN: "x", PATH: "/bin" } });
    await runner.claim();
    await runner.idle();
    const options = calls[0]!.options;
    expect(options.tools).toBeUndefined();
    expect(options.permissionMode).toBeUndefined();
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.allowedTools).not.toContain("Bash");
    expect(options.allowedTools).not.toContain("mcp__watchtower__open_pr");
    expect(options.env).toEqual({ PATH: "/bin" });
  });

  it("get record_decision and the no-questions prompt in an autonomous run", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }) });
    await runner.claim();
    await runner.idle();
    const { prompt, options } = calls[0]!;
    expect(prompt).toContain("do not stop to ask. Call record_decision");
    expect(options.allowedTools).toContain("mcp__watchtower__record_decision");
    expect(options.allowedTools).not.toContain("mcp__watchtower__ask_question");
  });

  it("keep ask_question and the plain prompt in an interactive run", async () => {
    const { runner, calls } = setup({ found: issue({ status: "Scoping" }), queue: [run({ mode: "interactive" })] });
    await runner.claim();
    await runner.idle();
    const { prompt, options } = calls[0]!;
    expect(prompt).not.toContain("record_decision");
    expect(options.allowedTools).toContain("mcp__watchtower__ask_question");
  });
});
