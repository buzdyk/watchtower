import type { Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { LinearIssue } from "../src/linear.ts";
import { createRunner } from "../src/runner.ts";
import {
  deferred,
  fakeClient,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  result,
  run,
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
}: { script?: Script; found?: LinearIssue; queue?: Run[]; maxRuns?: number } = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const q = fakeQuery(script);
  const linear = fakeLinear(found);
  const worktrees = fakeWorktrees();
  const runner = createRunner({
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    worktrees,
    maxRuns,
    log: () => {},
  });
  const runUpdates = () => fake.runs.update.mock.calls;
  return { fake, runner, calls: q.calls, linear, worktrees, runUpdates };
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
    const first = setup({ script: asks });
    await first.runner.claim();
    await first.runner.idle();
    expect(first.runUpdates()).toHaveLength(1);
    expect(first.runUpdates()[0]![1]).toMatchObject({ sessionId: "s1" });

    const second = setup({ queue: [] });
    second.fake.runs.list.mockResolvedValueOnce([
      run({ id: "other", sessionId: "s9" }),
      run({ sessionId: "s1" }),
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
