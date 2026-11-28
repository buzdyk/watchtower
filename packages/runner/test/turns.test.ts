import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, type Client, RUN_IS_STOPPED, STOPPED_BY_USER } from "@watchtower/contract";
import type { createAgentTurn, TurnEnd, TurnOptions } from "../src/agent-turn.ts";
import type { GitHubPort } from "../src/github.ts";
import { LEASE_LAPSED } from "../src/lease.ts";
import type { LinearPort } from "../src/linear.ts";
import { createProcessPort, type ProcessPort, RUN_ID_ENV } from "../src/processes.ts";
import { createSlots } from "../src/slots.ts";
import { createTurns } from "../src/turns.ts";
import { deferred, fakeGitHub, fakeLinear, fakeProcesses, run, settled } from "./fakes.ts";

function turnsOf({
  heartbeat = async () => {},
  processes = fakeProcesses(),
}: { heartbeat?: () => Promise<void>; processes?: ProcessPort } = {}) {
  const client = {
    runs: {
      heartbeat: vi.fn(heartbeat),
      update: vi.fn(async () => {}),
      interrupt: vi.fn(async () => null),
      exchangeCommits: vi.fn(async () => null),
    },
    drafts: { open: vi.fn(async () => {}) },
  };
  const agentTurn = {
    turn: vi.fn(async () => ({ outcome: "done" as const, error: null })),
    dropDocuments: vi.fn(),
  };
  const halt = vi.fn(async () => ({ killed: [1], left: [], children: [] }));
  const lines: string[] = [];
  const github = fakeGitHub();
  const turns = createTurns({
    client: client as unknown as Client,
    linear: fakeLinear() as unknown as LinearPort,
    github: github as unknown as GitHubPort,
    root: "/repo",
    runner: "runner-1",
    handoffAfterDev: () => "manual",
    heartbeatMs: 1,
    slots: createSlots({ maxRuns: 2, wake: () => {} }),
    agentTurn: agentTurn as unknown as ReturnType<typeof createAgentTurn>,
    holdUsage: () => {},
    halt,
    processes,
    log: (line) => lines.push(line),
  });
  return { turns, client, agentTurn, github, halt, processes, lines };
}

describe("createTurns", () => {
  it("holds a run active while its work runs, one task for each run", async () => {
    const { turns } = turnsOf();
    const gate = deferred();
    const other = deferred();
    const task = turns.exclusive("run1", async () => (await gate.promise, "done"));
    const second = turns.exclusive("run2", async () => (await other.promise, "failed"));
    expect(turns.isActive("run1")).toBe(true);
    expect(turns.activeTask("run1")).toBe(task);
    expect(turns.activeTask("run2")).toBe(second);
    const both = turns.tasks();
    expect(both).toHaveLength(2);
    expect(both[0]).toBe(task);
    expect(both[1]).toBe(second);
    gate.resolve();
    await expect(task).resolves.toBe("done");
    expect(turns.isActive("run1")).toBe(false);
    const left = turns.tasks();
    expect(left).toHaveLength(1);
    expect(left[0]).toBe(second);
    other.resolve();
    await expect(second).resolves.toBe("failed");
    expect(turns.tasks()).toEqual([]);
  });

  it("starts a claimed run: it writes the worktree, runs the turn and ends the run with its status", async () => {
    const { turns, client, agentTurn } = turnsOf();
    const claimed = run({ id: "run1", kind: "chat", issue: null });
    const input = { kind: "chat" as const, prompt: "hi", cwd: "/repo", branch: null, worktree: null };
    await expect(turns.startRun(claimed, input, () => {})).resolves.toBe("done");
    expect(client.runs.update).toHaveBeenCalledWith("run1", { worktree: null, branch: null, cwd: "/repo" });
    expect(agentTurn.turn).toHaveBeenCalledWith(expect.objectContaining({ id: "run1", kind: "chat" }), "hi", "/repo", expect.any(Object));
    expect(client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: [] });
    expect(agentTurn.dropDocuments).toHaveBeenCalledWith("run1");
    expect(turns.isActive("run1")).toBe(false);
  });

  // The commits of the exchange that the end of the turn closes: a list, [] for none, or null when they are
  // not known. The end and the interrupt always send the key.
  describe("the commits of the exchange", () => {
    const HEAD = "a".repeat(40);
    const commit = { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 };
    const inWorktree = (exchangeHead: string | null) => run({ id: "run1", kind: "dev", worktree: "/wt", exchangeHead });

    it("sends the commits that git reads, and [] when the worktree has none", async () => {
      const t = turnsOf();
      t.github.exchangeCommits.mockResolvedValueOnce([commit]).mockResolvedValueOnce([]);
      await t.turns.run(inWorktree(HEAD), "go", "/wt");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: [commit] });
      await t.turns.run(inWorktree(HEAD), "go", "/wt");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: [] });
    });

    it("sends commits [] for a run with no worktree, and null for a worktree with no HEAD of the exchange", async () => {
      const t = turnsOf();
      await t.turns.run(run({ id: "run1", kind: "chat", issue: null, worktree: null }), "go", "/repo");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: [] });
      await t.turns.run(inWorktree(null), "go", "/wt");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: null });
      expect(t.github.exchangeCommits).not.toHaveBeenCalled();
    });

    it("logs one line and sends commits null when git fails at the end of the turn", async () => {
      const t = turnsOf();
      t.github.exchangeCommits.mockRejectedValue(new Error("git log failed: bad revision"));
      await t.turns.run(inWorktree(HEAD), "go", "/wt");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", commits: null });
      expect(t.lines).toEqual(["run run1: the commits of the exchange: git log failed: bad revision"]);
    });

    it("an interrupt that the limit counts sends the commits, and a usage-limit interrupt sends null", async () => {
      const t = turnsOf();
      t.github.exchangeCommits.mockResolvedValue([commit]);
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: "boom" } as never);
      await t.turns.run(inWorktree(HEAD), "go", "/wt");
      expect(t.client.runs.interrupt).toHaveBeenLastCalledWith("run1", "boom", { runner: "runner-1", commits: [commit] });
      const usageLimit = { resumeAt: Date.parse("2026-11-27T12:00:00Z"), limit: null };
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: "limit", usageLimit } as never);
      await t.turns.run(inWorktree(HEAD), "go", "/wt");
      expect(t.client.runs.interrupt).toHaveBeenLastCalledWith("run1", "limit", {
        resumeAt: "2026-11-27T12:00:00.000Z",
        runner: "runner-1",
        commits: null,
      });
    });

    it("sends the commits with PUT after a stop that the turn finds: stoppedByUser, or 409 RUN_IS_STOPPED on its end, interrupt or put back", async () => {
      const stopped = () => Promise.reject(new ApiRequestError(409, { error: RUN_IS_STOPPED }));
      type End = [(t: ReturnType<typeof turnsOf>) => void, TurnOptions?];
      const ends: End[] = [
        [(t) => t.agentTurn.turn.mockResolvedValueOnce({ outcome: "failed", error: STOPPED_BY_USER, stoppedByUser: true } as never)],
        [(t) => t.client.runs.update.mockImplementationOnce(stopped)],
        [
          (t) => {
            t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: "boom" } as never);
            t.client.runs.interrupt.mockImplementationOnce(stopped);
          },
        ],
        // A stop before the turn started: the put back of the waiting run gets the 409.
        [
          (t) => {
            t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: null, stoppedBeforeStart: true } as never);
            t.client.runs.update.mockImplementationOnce(stopped);
          },
          { before: { status: "waiting", error: null } },
        ],
      ];
      for (const [end, options] of ends) {
        const t = turnsOf();
        t.github.exchangeCommits.mockResolvedValue([commit]);
        end(t);
        await expect(t.turns.run(inWorktree(HEAD), "go", "/wt", options)).resolves.toBe("failed");
        expect(t.client.runs.exchangeCommits).toHaveBeenCalledExactlyOnceWith("run1", { runner: "runner-1", commits: [commit] });
        expect(t.lines).toEqual([]);
      }
    });

    it("a stop with commits that are not known sends no PUT", async () => {
      const t = turnsOf();
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "failed", error: STOPPED_BY_USER, stoppedByUser: true } as never);
      await t.turns.run(inWorktree(null), "go", "/wt");
      expect(t.client.runs.exchangeCommits).not.toHaveBeenCalled();
    });
  });

  // The wait for the activity posts timed out (TurnEnd.activityPartial). A put back sends no activityPartial.
  describe("the partial activity of the turn", () => {
    const partial = run({ id: "run1", kind: "chat", issue: null, worktree: null });

    it("sends activityPartial on the end and on the interrupt", async () => {
      const t = turnsOf();
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "done", error: null, activityPartial: true } as never);
      await t.turns.run(partial, "go", "/repo");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1", activityPartial: true, commits: [] });
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: "boom", activityPartial: true } as never);
      await t.turns.run(partial, "go", "/repo");
      expect(t.client.runs.interrupt).toHaveBeenLastCalledWith("run1", "boom", { runner: "runner-1", commits: [], activityPartial: true });
    });

    it("sends no activityPartial with the put back of the end or of the interrupt", async () => {
      const t = turnsOf();
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "waiting", error: null, putBack: true, activityPartial: true } as never);
      await t.turns.run(partial, "go", "/repo");
      expect(t.client.runs.update).toHaveBeenLastCalledWith("run1", { status: "waiting", runner: "runner-1", putBack: true, commits: [] });
      t.agentTurn.turn.mockResolvedValueOnce({ outcome: "interrupted", error: "boom", putBack: true, activityPartial: true } as never);
      await t.turns.run(partial, "go", "/repo");
      expect(t.client.runs.interrupt).toHaveBeenLastCalledWith("run1", "boom", { runner: "runner-1", commits: [], putBack: true });
    });
  });

  it("halts the run when a heartbeat gets RUN_IS_STOPPED", async () => {
    const { turns, halt, lines } = turnsOf({
      heartbeat: async () => {
        throw new ApiRequestError(409, { error: RUN_IS_STOPPED });
      },
    });
    const stopBeats = turns.beat("run1");
    await vi.waitFor(() => expect(halt).toHaveBeenCalledWith("run1"));
    stopBeats();
    await settled();
    expect(lines).toContain("stop run run1: the user stopped the run. The runner killed 1 processes of the run.");
  });

  describe("the sweep at the end of a turn", () => {
    // The calls in their order: each sweep, each status write and each interrupt.
    function swept(end: TurnEnd) {
      const processes = fakeProcesses();
      const t = turnsOf({ processes });
      const order: string[] = [];
      processes.killRun.mockImplementation(async (runId) => (order.push(`killRun ${runId}`), { killed: [], left: [], children: [] }));
      t.client.runs.update.mockImplementation(async () => void order.push("update"));
      t.client.runs.interrupt.mockImplementation(async () => (order.push("interrupt"), null));
      t.agentTurn.turn.mockImplementation(async () => end as never);
      return { ...t, processes, order };
    }
    const working = () => run({ id: "run1", kind: "chat", issue: null });

    it.each([
      ["done", { outcome: "done", error: null }, "update"],
      ["failed", { outcome: "failed", error: "boom" }, "update"],
      ["waiting", { outcome: "waiting", error: null }, "update"],
      ["interrupted by a drain", { outcome: "interrupted", error: null, drained: "note" }, "interrupt"],
      ["interrupted by a runner stop", { outcome: "interrupted", error: "The runner stopped before the turn ended." }, "interrupt"],
      ["interrupted at a usage limit", { outcome: "interrupted", error: "limit", usageLimit: { resumeAt: Date.now() + 60_000, limit: null } }, "interrupt"],
    ] as const)("kills the processes of the run before the status write when the turn ends %s", async (_name, end, write) => {
      const { turns, order } = swept(end as TurnEnd);
      await turns.run(working(), "go", "/repo");
      expect(order).toEqual(["killRun run1", write]);
    });

    it("sweeps once when the user stopped the run: the kills of halt can still go on, and the sweep writes no status", async () => {
      const { turns, processes, order } = swept({ outcome: "failed", error: STOPPED_BY_USER, stoppedByUser: true });
      await expect(turns.run(working(), "go", "/repo")).resolves.toBe("failed");
      expect(processes.killRun).toHaveBeenCalledOnce();
      expect(order).toEqual(["killRun run1"]);
    });

    it("does not sweep when the lease lapsed during the turn: another runner can hold the run", async () => {
      const { turns, processes, order } = swept({ outcome: "interrupted", error: LEASE_LAPSED, leaseLapsed: true });
      await turns.run(working(), "go", "/repo");
      expect(processes.killRun).not.toHaveBeenCalled();
      expect(order).toEqual(["interrupt"]);
    });

    // The end of the turn drops the error of the lapse after ask_question or drain_stop: only the flag says so.
    it.each([
      ["waiting after ask_question", { outcome: "waiting", error: null, leaseLapsed: true }, "update"],
      ["interrupted by drain_stop", { outcome: "interrupted", error: null, drained: "note", leaseLapsed: true }, "interrupt"],
    ] as const)("does not sweep when the lease lapsed during a turn that ends %s", async (_name, end, write) => {
      const { turns, processes, order } = swept(end as TurnEnd);
      await turns.run(working(), "go", "/repo");
      expect(processes.killRun).not.toHaveBeenCalled();
      expect(order).toEqual([write]);
    });

    it("logs one line with the killed pids when none are left", async () => {
      const { turns, processes, lines } = swept({ outcome: "done", error: null });
      processes.killRun.mockResolvedValue({ killed: [11, 12], left: [], children: [] });
      await turns.run(working(), "go", "/repo");
      expect(lines).toEqual(["run run1: the end of the turn killed 2 leftover processes of the run: 11, 12."]);
    });

    // The Claude Code process of the turn can still be in its exit at the sweep. The sweep kills it, and it does not
    // count in the line.
    it("logs no line when the only killed process is the Claude Code process of the turn", async () => {
      const { turns, processes, lines } = swept({ outcome: "done", error: null });
      processes.killRun.mockResolvedValue({ killed: [10], left: [], children: [10] });
      await turns.run(working(), "go", "/repo");
      expect(processes.killRun).toHaveBeenCalledWith("run1");
      expect(lines).toEqual([]);
    });

    it("logs only the other pids when the sweep kills the Claude Code process of the turn and other processes", async () => {
      const { turns, processes, lines } = swept({ outcome: "done", error: null });
      processes.killRun.mockResolvedValue({ killed: [10, 11, 12], left: [], children: [10] });
      await turns.run(working(), "go", "/repo");
      expect(lines).toEqual(["run run1: the end of the turn killed 2 leftover processes of the run: 11, 12."]);
    });

    it("does not count the Claude Code process of the turn in the pids that are left", async () => {
      const { turns, processes, lines } = swept({ outcome: "done", error: null });
      processes.killRun.mockResolvedValueOnce({ killed: [10, 11], left: [10], children: [10] });
      await turns.run(working(), "go", "/repo");
      expect(lines).toEqual(["run run1: the end of the turn killed 1 leftover processes of the run: 11."]);

      processes.killRun.mockResolvedValueOnce({ killed: [10, 11], left: [10, 11], children: [10] });
      await turns.run(working(), "go", "/repo");
      expect(lines.at(-1)).toBe(
        "run run1: processes of the run are left after the end of the turn: 11. The next end of a turn or a stop tries again.",
      );
    });

    it("logs no line when the sweep finds no process", async () => {
      const { turns, processes, lines } = swept({ outcome: "done", error: null });
      await turns.run(working(), "go", "/repo");
      expect(processes.killRun).toHaveBeenCalledWith("run1");
      expect(lines).toEqual([]);
    });

    it("logs the left pids, and the run gets its status", async () => {
      const { turns, processes, client, lines } = swept({ outcome: "waiting", error: null });
      processes.killRun.mockResolvedValue({ killed: [11, 12], left: [12], children: [] });
      await expect(turns.run(working(), "go", "/repo")).resolves.toBe("waiting");
      expect(lines).toEqual([
        "run run1: processes of the run are left after the end of the turn: 12. The next end of a turn or a stop tries again.",
      ]);
      expect(client.runs.update).toHaveBeenCalledWith("run1", { status: "waiting", runner: "runner-1", commits: [] });
    });

    it("logs the error of a sweep that throws, and the run gets its status", async () => {
      const { turns, processes, client, lines } = swept({ outcome: "done", error: null });
      processes.killRun.mockRejectedValue(new Error("EACCES /proc"));
      await expect(turns.run(working(), "go", "/repo")).resolves.toBe("done");
      expect(lines).toEqual(["run run1: the sweep of the processes of the run at the end of the turn: EACCES /proc"]);
      expect(client.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: "runner-1", commits: [] });
    });

    it("kills only the processes of its own run", async () => {
      const { turns, processes } = swept({ outcome: "done", error: null });
      await turns.run(working(), "go", "/repo");
      expect(processes.killRun.mock.calls).toEqual([["run1"]]);
    });
  });

  describe.runIf(process.platform === "linux")("the sweep on the real /proc", () => {
    const exec = promisify(execFile);
    const port = createProcessPort();
    const runs: string[] = [];
    afterEach(async () => {
      for (const runId of runs.splice(0)) await port.killRun(runId);
    });

    // Waits until the scan finds the count of processes of the run, with a sleep between two scans: no busy loop.
    async function until(runId: string, count: number): Promise<number[]> {
      const scan = createProcessPort({ rounds: 1 });
      for (let i = 0; i < 100; i++) {
        const { left } = await scan.killRun(runId);
        if (left.length === count) return left;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`no ${count} processes of ${runId}`);
    }

    it.each(["done", "waiting"] as const)(
      "kills the setsid and nohup processes of a turn that ends %s, and no process of another run",
      async (outcome) => {
        const runId = randomUUID();
        const other = randomUUID();
        runs.push(runId, other);
        const kept = spawn("sleep", ["600"], { env: { ...process.env, [RUN_ID_ENV]: other }, stdio: "ignore" });
        await until(other, 1);
        const { turns, agentTurn, client, lines } = turnsOf({ processes: port });
        let started: number[] = [];
        agentTurn.turn.mockImplementation(async () => {
          // sh exits at once: each sleep leaves the tree of the turn, as the processes of an agent do.
          await exec("sh", ["-c", "setsid sleep 600 >/dev/null 2>&1 & nohup sleep 600 >/dev/null 2>&1 &"], {
            env: { ...process.env, [RUN_ID_ENV]: runId },
          });
          started = await until(runId, 2);
          return { outcome, error: null } as never;
        });
        let atWrite: number[] | null = null;
        client.runs.update.mockImplementation(async () => {
          atWrite = (await createProcessPort({ rounds: 1 }).killRun(runId)).left;
        });

        await expect(turns.run(run({ id: runId, kind: "chat", issue: null }), "go", "/repo")).resolves.toBe(outcome);

        expect(atWrite).toEqual([]);
        expect(lines).toEqual([
          expect.stringMatching(new RegExp(`^run ${runId}: the end of the turn killed 2 leftover processes of the run: `)),
        ]);
        expect(lines[0]).toContain(String(started[0]));
        expect(lines[0]).toContain(String(started[1]));
        expect(await until(other, 1)).toEqual([kept.pid]);
      },
    );
  });
});
