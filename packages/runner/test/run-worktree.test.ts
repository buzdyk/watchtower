import { describe, expect, it, vi } from "vitest";
import type { Client } from "@watchtower/contract";
import { createRunWorktree } from "../src/run-worktree.ts";
import type { StackSweepPort } from "../src/stacks.ts";
import { deferred, fakeContext, fakeWorktrees, run } from "./fakes.ts";

function setup({ fetchOrigin, slot }: { fetchOrigin?: (cwd: string, signal?: AbortSignal) => Promise<void>; slot?: Promise<void> } = {}) {
  const worktrees = fakeWorktrees();
  const lines: string[] = [];
  const fetch = vi.fn(fetchOrigin ?? (async () => {}));
  const client = { runs: { update: vi.fn(async () => {}) } } as unknown as Client;
  const stacks = { slot: () => slot } as unknown as StackSweepPort;
  const port = createRunWorktree(fakeContext({ client, log: (line) => lines.push(line) }), { worktrees, stacks, fetchOrigin: fetch });
  return { ...port, worktrees, fetch, lines };
}

// The stop of a run during the setup of its worktree (WT-709).
describe("createRunWorktree with the signal of the stop of the run", () => {
  it("a stop during the fetch before make worktree: the call rejects with the reason, logs no WARN line, and runs no make", async () => {
    const exited = deferred();
    const { ensureWorktree, worktrees, fetch, lines } = setup({
      fetchOrigin: async (_cwd, signal) => {
        await exited.promise;
        throw signal!.reason;
      },
    });
    const stop = new AbortController();
    const call = ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/repo", stop.signal, undefined));
    stop.abort("stopped by the user");
    exited.resolve();
    await expect(call).rejects.toBe("stopped by the user");
    expect(lines).toEqual([]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("passes the signal and onStep to the fetch and to make worktree, and gives onStep each wait before them", async () => {
    const { ensureWorktree, worktrees, fetch } = setup();
    const stop = new AbortController();
    const onStep = vi.fn();
    await ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal, onStep });
    expect(fetch).toHaveBeenCalledWith("/repo", stop.signal, onStep);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "b", signal: stop.signal, onStep, fetched: true });
    expect(onStep.mock.calls).toEqual([[{ name: "the wait for git fetch", signal: null }], [{ name: "the wait for make worktree", signal: null }]]);
  });

  it("liveWorktree passes the signal and the ID of the run to make worktree of a gone worktree", async () => {
    const { liveWorktree, worktrees } = setup();
    worktrees.present.mockResolvedValue(false);
    const stop = new AbortController();
    const r = run({ issue: "WT-12", branch: "b", worktree: "/repo/.worktrees/wt-12" });
    expect(await liveWorktree(r, "/repo/.worktrees/wt-12", stop.signal)).toEqual({ path: "/repo/.worktrees/wt-12", made: true });
    expect(worktrees.ensureWorktree.mock.calls[0]![0].signal).toBe(stop.signal);
    expect(worktrees.ensureWorktree.mock.calls[0]![0].runId).toBe(r.id);
  });

  it("liveWorktree: a stop while it waits for the slot of the sweep rejects at once, with no make", async () => {
    const slot = deferred();
    const { liveWorktree, worktrees } = setup({ slot: slot.promise });
    worktrees.present.mockResolvedValue(false);
    const stop = new AbortController();
    const call = liveWorktree(run({ issue: "WT-12", branch: "b" }), "/repo/.worktrees/wt-12", stop.signal);
    stop.abort("stopped by the user");
    await expect(call).rejects.toBe("stopped by the user");
    expect(worktrees.present).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });
});
