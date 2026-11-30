import { describe, expect, it } from "vitest";
import { DoneRow, InProgressWatch } from "./progress.ts";

describe("the watch rows", () => {
  const watch = {
    id: "00000000-0000-4000-8000-000000000001",
    issue: null,
    team: "WT",
    createdAt: "2026-10-20T10:00:00.000Z",
    doneAt: "2026-10-20T12:00:00.000Z",
    prUrl: null,
    prOpenedAt: null,
    prMergedAt: null,
    mergeDoneAt: null,
    mergeVerdict: null,
    startedBy: null,
    startedVia: null,
    fullHandoff: false,
    testPr: false,
  };
  const inProgress = {
    ...watch,
    doneAt: null,
    issueTitle: null,
    issueStatus: null,
    runCount: 0,
    doneRuns: 0,
    latestRun: null,
    branch: null,
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
  };

  it("give an In progress row a count of done runs that is not negative", () => {
    expect(InProgressWatch.parse(inProgress).doneRuns).toBe(0);
    expect(InProgressWatch.safeParse({ ...inProgress, doneRuns: -1 }).success).toBe(false);
    const { doneRuns: _, ...without } = inProgress;
    expect(InProgressWatch.safeParse(without).success).toBe(false);
  });

  it("give a done watch row the title facts, the kind of the first run, the op and the counts", () => {
    const facts = { issueTitle: null, issueStatus: null, firstRunKind: "ops", runCount: 1, doneHow: "run" };
    const row = { kind: "watch", watch: { ...watch, ...facts, ops: { action: "release", status: "done", tag: "release-12" } } };
    expect(DoneRow.parse(row)).toEqual(row);
    expect(DoneRow.safeParse({ kind: "watch", watch }).success).toBe(false);
    // doneHow is one of the arms of the watch-done event of the feed.
    expect(DoneRow.safeParse({ ...row, watch: { ...row.watch, doneHow: "reopen" } }).success).toBe(false);
    // The tag of a release has the form release-<number>.
    expect(DoneRow.safeParse({ kind: "watch", watch: { ...watch, ...facts, ops: { action: "release", status: "done", tag: "v1" } } }).success).toBe(false);
  });
});
