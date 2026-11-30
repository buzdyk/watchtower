import { describe, expect, it } from "vitest";
import { isRunnerState, ReportRunner, RunnerList, RunnerReport, RunnerState, TargetRepo } from "./runner.ts";

describe("runner report", () => {
  const base = { claimStop: null, usageLimit: null };
  const commit = "c".repeat(40);
  const digest = "d".repeat(64);

  it("takes a host and a code, and gives null for an older runner that sends neither", () => {
    expect(ReportRunner.parse(base)).toMatchObject({ host: null, code: null });
    for (const code of [{ commit, digest }, { commit, digest: null }, { commit: null, digest }, { commit: null, digest: null }, null]) {
      expect(ReportRunner.parse({ ...base, host: "devbox", code })).toMatchObject({ host: "devbox", code });
    }
  });

  it("gives targetRepo null for an older runner that sends none, in the report and in the stored report (WT-1059)", () => {
    expect(ReportRunner.parse(base).targetRepo).toBeNull();
    expect(RunnerReport.parse({ ...base, reportedAt: "2026-11-28T09:00:00.000Z" }).targetRepo).toBeNull();
    const targetRepo = { mode: "partial", missing: ["down"], error: null, worktreeFailure: null };
    // A targetRepo with no unmatchedPaths, from a runner before WT-1071, gets null.
    expect(ReportRunner.parse({ ...base, targetRepo }).targetRepo).toEqual({ ...targetRepo, unmatchedPaths: null });
  });

  it("TargetRepo takes each mode and a worktree failure, and rejects a long error or another target (WT-1059)", () => {
    const state = { mode: "stack", missing: [], error: null, worktreeFailure: null };
    for (const mode of ["stack", "no-stack", "partial", "unreadable"]) expect(TargetRepo.safeParse({ ...state, mode }).success, mode).toBe(true);
    const worktreeFailure = { at: "2026-11-28T09:00:00.000Z", runId: "r1", name: "wt-1", branch: "b", path: "/r/.worktrees/wt-1", error: "e" };
    expect(TargetRepo.parse({ ...state, worktreeFailure }).worktreeFailure).toEqual(worktreeFailure);
    for (const bad of [
      { mode: "other" },
      { missing: ["install"] },
      { error: "e".repeat(2001) },
      { worktreeFailure: { ...worktreeFailure, error: "e".repeat(2001) } },
      { worktreeFailure: { ...worktreeFailure, runId: "" } },
    ]) {
      expect(TargetRepo.safeParse({ ...state, ...bad }).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("rejects an empty or long host, and a code that is not hex of its length", () => {
    for (const over of [
      { host: "" },
      { host: "h".repeat(201) },
      { code: { commit: commit.slice(1), digest: null } },
      { code: { commit: "C".repeat(40), digest: null } },
      { code: { commit: null, digest: digest.slice(1) } },
      { code: { commit } },
    ]) {
      expect(ReportRunner.safeParse({ ...base, ...over }).success, JSON.stringify(over)).toBe(false);
    }
  });

  it("gives runner null for a report with no runner, and rejects a runner that is not a UUID (WT-893)", () => {
    expect(ReportRunner.parse(base).runner).toBeNull();
    const runner = "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01";
    expect(ReportRunner.parse({ ...base, runner }).runner).toBe(runner);
    expect(ReportRunner.parse({ ...base, runner: null }).runner).toBeNull();
    for (const bad of ["x", "", 1]) expect(ReportRunner.safeParse({ ...base, runner: bad }).success, String(bad)).toBe(false);
  });

  it("keeps no runner in the stored report (WT-893)", () => {
    expect(RunnerReport.parse({ ...base, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", reportedAt: "2026-10-26T09:00:00.000Z" })).not.toHaveProperty("runner");
  });

  it("reads a runner state with no heartbeatAt, from an older api, as heartbeatAt null, and takes null or a time", () => {
    const state = { team: "WT", report: null, lease: null, drain: null };
    expect(RunnerState.parse(state).heartbeatAt).toBeNull();
    expect(RunnerState.parse({ ...state, heartbeatAt: null }).heartbeatAt).toBeNull();
    expect(RunnerState.parse({ ...state, heartbeatAt: "2026-11-14T10:00:00.000Z" }).heartbeatAt).toBe("2026-11-14T10:00:00.000Z");
  });

  it("parses a list of GET /runners with a team key and a whole state, and refuses a state that is not valid", () => {
    const ns = { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null };
    expect(RunnerList.safeParse([{ ...ns, report: { bogus: 1 } }]).success).toBe(false);
    const list = RunnerList.parse([{ team: "AB" }, ns]);
    expect(list).toEqual([{ team: "AB" }, ns]);
    expect(list.map(isRunnerState)).toEqual([false, true]);
  });
});
