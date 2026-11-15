import { describe, expect, it, vi } from "vitest";
import type { Client } from "@watchtower/contract";
import type { GitHubPort } from "../src/github.ts";
import { LinearLastingError, type LinearPort } from "../src/linear.ts";
import { createWakeupActions, filingStatus } from "../src/wakeup-actions.ts";
import { deferred, extraction, fakeGitHub, fakeLinear, wakeup } from "./fakes.ts";

function actionsOf(linear = fakeLinear()) {
  const client = {
    extractions: {
      get: vi.fn(async (id: string) => extraction({ id })),
      link: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    },
    wakeups: { ack: vi.fn(async () => {}) },
  };
  const lines: string[] = [];
  let at = 0;
  const actions = createWakeupActions({
    client: client as unknown as Client,
    linear: linear as unknown as LinearPort,
    github: fakeGitHub() as unknown as GitHubPort,
    queuedGithub: fakeGitHub() as unknown as GitHubPort,
    env: {},
    fileGiveUpMs: 60_000,
    devAfterScoping: () => "manual",
    liveWorktree: async (_r, worktree) => ({ path: worktree, made: false }),
    syncIssues: async () => true,
    stopped: () => false,
    now: () => at,
    log: (line) => lines.push(line),
  });
  return { actions, client, linear, lines, tick: (ms: number) => (at += ms) };
}

describe("createWakeupActions", () => {
  it("gives a filed issue the status of the then of its wakeup", () => {
    expect(filingStatus("scope")).toBe("Scoping");
    expect(filingStatus(null)).toBe("Backlog");
  });

  it("files the extraction of a wakeup once while its filing runs", async () => {
    const gate = deferred();
    const linear = fakeLinear();
    linear.createIssue.mockImplementation(async () => (await gate.promise, "WT-9"));
    const { actions, client } = actionsOf(linear);
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    actions.file(w);
    actions.file(w);
    expect(actions.tasks()).toHaveLength(1);
    gate.resolve();
    await Promise.all(actions.tasks());
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(client.extractions.link).toHaveBeenCalledWith("x1", { issue: "WT-9" });
    expect(client.wakeups.ack).toHaveBeenCalledWith("w1");
    expect(actions.tasks()).toEqual([]);
  });

  it("keeps the time of the first failed filing until the wakeup is not pending", async () => {
    const linear = fakeLinear();
    linear.createIssue.mockRejectedValue(new Error("Linear down"));
    const { actions, client, tick } = actionsOf(linear);
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    actions.file(w);
    await Promise.all(actions.tasks());
    // The first failure is at 0. A prune that lists the wakeup keeps it, so a try after fileGiveUpMs reports.
    actions.prune(new Set(["w1"]));
    tick(60_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).toHaveBeenCalledTimes(1);
  });

  it("starts the give-up window again after the clock steps back past the first failed filing", async () => {
    const linear = fakeLinear();
    linear.createIssue.mockRejectedValue(new Error("Linear down"));
    const { actions, client, tick } = actionsOf(linear);
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    tick(100_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    actions.prune(new Set(["w1"]));
    // The clock steps back to 1_000, before the first failure at 100_000. The window starts again at 1_000.
    tick(-99_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).not.toHaveBeenCalled();
    tick(60_000 - 1);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).not.toHaveBeenCalled();
    tick(1);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).toHaveBeenCalledTimes(1);
  });

  it("ends a filing at once on a lasting error after the clock steps back past the first failed filing", async () => {
    const linear = fakeLinear();
    linear.createIssue.mockRejectedValueOnce(new Error("Linear down"));
    linear.createIssue.mockRejectedValueOnce(new LinearLastingError('Linear team WT has no status "Backlog".'));
    const { actions, client, tick } = actionsOf(linear);
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    tick(100_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).not.toHaveBeenCalled();
    actions.prune(new Set(["w1"]));
    tick(-99_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).toHaveBeenCalledTimes(1);
  });

  it("starts the time of a failed filing again after a prune that does not list the wakeup", async () => {
    const linear = fakeLinear();
    linear.createIssue.mockRejectedValue(new Error("Linear down"));
    const { actions, client, tick } = actionsOf(linear);
    const w = wakeup({ id: "w1", reason: "file-extraction", refId: "x1" });
    actions.file(w);
    await Promise.all(actions.tasks());
    // The wakeup is not pending, so the prune removes the failure at 0. The try after fileGiveUpMs is a new
    // first failure, and does not report.
    actions.prune(new Set());
    tick(60_000);
    actions.file(w);
    await Promise.all(actions.tasks());
    expect(client.extractions.fail).not.toHaveBeenCalled();
  });
});
