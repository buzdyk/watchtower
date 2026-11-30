import { describe, expect, it } from "vitest";
import { ExchangeFacts } from "./exchanges.ts";
import { InterruptRun, PutExchangeCommits, UpdateRun } from "./chats.ts";

// The commits of an exchange have a not-known state, null: [] is no commits.
describe("the commits of an exchange", () => {
  const commit = { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 };
  const facts = { toolCalls: 0, toolErrors: 0, denied: 0, filesEdited: [], subagents: 0, durationMs: 0, trail: [], partial: false };

  it("ExchangeFacts takes a list, [] and null, and refuses no key", () => {
    for (const commits of [[commit], [], null]) expect(ExchangeFacts.parse({ ...facts, commits }).commits).toEqual(commits);
    expect(ExchangeFacts.safeParse(facts).success).toBe(false);
  });

  it("UpdateRun and InterruptRun take commits null or no key", () => {
    for (const status of ["waiting", "done", "failed"] as const) {
      expect(UpdateRun.parse({ status, commits: null }).commits).toBeNull();
      expect(UpdateRun.parse({ status }).commits).toBeUndefined();
    }
    expect(UpdateRun.safeParse({ commits: null }).success).toBe(false);
    expect(InterruptRun.parse({ reason: "Restarted.", commits: null }).commits).toBeNull();
    expect(InterruptRun.parse({ reason: "Restarted." }).commits).toBeUndefined();
  });

  it("UpdateRun takes activityPartial only with waiting, done or failed, and InterruptRun takes it", () => {
    for (const status of ["waiting", "done", "failed"] as const) expect(UpdateRun.parse({ status, activityPartial: true }).activityPartial).toBe(true);
    for (const status of ["running", "queued", undefined] as const) expect(UpdateRun.safeParse({ status, activityPartial: true }).success).toBe(false);
    expect(UpdateRun.safeParse({ status: "done", activityPartial: false }).success).toBe(false);
    expect(InterruptRun.parse({ reason: "Restarted.", activityPartial: true }).activityPartial).toBe(true);
    expect(InterruptRun.parse({ reason: "Restarted." }).activityPartial).toBeUndefined();
  });

  it("PutExchangeCommits takes a runner and a list, and refuses null commits or no runner", () => {
    const runner = "00000000-0000-4000-8000-0000000000a1";
    expect(PutExchangeCommits.parse({ runner, commits: [commit] })).toEqual({ runner, commits: [commit] });
    expect(PutExchangeCommits.parse({ runner, commits: [] })).toEqual({ runner, commits: [] });
    expect(PutExchangeCommits.safeParse({ runner, commits: null }).success).toBe(false);
    expect(PutExchangeCommits.safeParse({ commits: [] }).success).toBe(false);
    expect(PutExchangeCommits.safeParse({ runner: "r1", commits: [] }).success).toBe(false);
  });
});
