import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, type Client, RUN_IS_STOPPED } from "@watchtower/contract";
import type { createAgentTurn } from "../src/agent-turn.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import { createSlots } from "../src/slots.ts";
import { createTurns } from "../src/turns.ts";
import { deferred, fakeGitHub, fakeLinear, run, settled } from "./fakes.ts";

function turnsOf({ heartbeat = async () => {} }: { heartbeat?: () => Promise<void> } = {}) {
  const client = {
    runs: { heartbeat: vi.fn(heartbeat), update: vi.fn(async () => {}), interrupt: vi.fn(async () => null) },
    drafts: { open: vi.fn(async () => {}) },
  };
  const agentTurn = {
    turn: vi.fn(async () => ({ outcome: "done" as const, error: null })),
    dropDocuments: vi.fn(),
  };
  const halt = vi.fn(async () => ({ killed: [1], left: [] }));
  const lines: string[] = [];
  const turns = createTurns({
    client: client as unknown as Client,
    linear: fakeLinear() as unknown as LinearPort,
    github: fakeGitHub() as unknown as GitHubPort,
    root: "/repo",
    runner: "runner-1",
    handoffAfterDev: () => "manual",
    heartbeatMs: 1,
    slots: createSlots({ maxRuns: 2, wake: () => {} }),
    agentTurn: agentTurn as unknown as ReturnType<typeof createAgentTurn>,
    holdUsage: () => {},
    halt,
    log: (line) => lines.push(line),
  });
  return { turns, client, agentTurn, halt, lines };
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
    expect(client.runs.update).toHaveBeenLastCalledWith("run1", { status: "done", runner: "runner-1" });
    expect(agentTurn.dropDocuments).toHaveBeenCalledWith("run1");
    expect(turns.isActive("run1")).toBe(false);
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
});
