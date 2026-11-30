import { ApiRequestError } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { textHash } from "../../src/publish.ts";
import { askInput, calling, draft, init, issue, result, run, RUNNER_ID, wakeup } from "../fakes.ts";
import { setup, spec } from "../runs-harness.ts";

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
        await call("ask_question", askInput("Which store?", "SQLite", "Postgres"));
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
      script: calling(["save_draft", { ref: "WT-12", action: "update", title: "Store the runs", markdown: spec }]),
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
