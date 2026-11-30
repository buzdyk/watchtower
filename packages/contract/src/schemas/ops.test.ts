import { describe, expect, it } from "vitest";
import { CreateRun, CreateWatch, StartWatchRun } from "./runs.ts";
import { UpdateRun } from "./chats.ts";
import { OpsState, StartOps } from "./ops.ts";

describe("ops", () => {
  it("takes only an action of the list and a team in StartOps, and needs the team (WT-794)", () => {
    for (const action of ["runner", "pull", "up"]) expect(StartOps.parse({ action, team: "WT" })).toEqual({ action, team: "WT" });
    expect(StartOps.parse({ action: "runner", team: "NS" })).toEqual({ action: "runner", team: "NS" });
    for (const body of [{}, { action: "up" }, { action: "down", team: "WT" }, { action: "up", team: "WT", command: "make down" }, { action: "up", team: "ns" }]) {
      expect(StartOps.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("does not start an ops run through CreateRun, StartWatchRun or CreateWatch", () => {
    expect(CreateRun.safeParse({ watchId: "w1", kind: "ops" }).success).toBe(false);
    expect(StartWatchRun.safeParse({ kind: "ops" }).success).toBe(false);
    // With an issue, the refine on kind passes for each kind but chat: only the enum stops ops.
    expect(CreateWatch.safeParse({ issue: "WT-1", kind: "ops" }).success).toBe(false);
  });

  it("needs each action in the last ops runs of OpsState", () => {
    expect(OpsState.safeParse({ supervisor: null, last: { runner: null, pull: null, up: null, release: null } }).success).toBe(true);
    expect(OpsState.safeParse({ supervisor: null, last: { runner: null, pull: null, up: null } }).success).toBe(false);
  });
});

describe("ops follow-up", () => {
  it("takes up or runner as the follow-up, and no other action", () => {
    for (const opsFollowUp of ["up", "runner", null]) expect(UpdateRun.safeParse({ opsFollowUp }).success, String(opsFollowUp)).toBe(true);
    for (const opsFollowUp of ["release", "pull"]) expect(UpdateRun.safeParse({ opsFollowUp }).success, opsFollowUp).toBe(false);
  });
});
