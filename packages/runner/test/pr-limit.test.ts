import { describe, expect, it } from "vitest";
import { type InProgressWatch, RELEASE_TEST_BRANCH } from "@watchtower/contract";
import { openPrWatches } from "../src/pr-limit.ts";
import { run, watchWithRuns } from "./fakes.ts";

const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;

function watch(id: string, over: Partial<InProgressWatch> = {}): InProgressWatch {
  const { runs: _runs, suggestions: _s, searches: _x, answerWaits: _a, latestRunUnstarted: _l, draftWaitRunId: _d, usage: _u, ...w } = watchWithRuns({ id, issue: `WT-${id}`, prUrl: PR(Number(id)) });
  return { ...w, issueTitle: null, runCount: 1, doneRuns: 1, latestRun: null, branch: null, openQuestions: 0, unfiledExtractions: 0, ...over };
}

const count = (watches: InProgressWatch[], { closed = new Set<string>() } = {}) =>
  openPrWatches(watches, { team: "WT", closed: (id, url) => closed.has(`${id} ${url}`) }).size;

describe("openPrWatches", () => {
  it("counts each open watch of the team with a PR that did not merge", () => {
    expect(count([watch("1"), watch("2")])).toBe(2);
  });

  it("does not count a merged PR, a done watch, a watch with no PR, or a watch of another team", () => {
    expect(
      count([
        watch("1", { prMergedAt: "2026-11-15T01:00:00.000Z" }),
        watch("2", { doneAt: "2026-11-15T01:00:00.000Z" }),
        watch("3", { prUrl: null }),
        watch("4", { team: "NS" }),
        watch("5"),
      ]),
    ).toBe(1);
  });

  it("does not count a PR that the merged check saw closed, unless the watch has a new PR", () => {
    const closed = new Set([`1 ${PR(1)}`, `2 ${PR(99)}`]);
    expect(count([watch("1"), watch("2")], { closed })).toBe(1);
  });

  it("does not count a watch with no issue", () => {
    expect(count([watch("7"), watch("8", { issue: null })])).toBe(1);
  });

  // The test PR of the release checks never merges. Its watch has an issue and testPr (ADR 0027).
  it("does not count the watch of the test PR of the release checks", () => {
    const test = watch("8", { testPr: true, branch: RELEASE_TEST_BRANCH, latestRun: run({ kind: "handoff", status: "failed", branch: RELEASE_TEST_BRANCH }) });
    const other = watch("9", { branch: "greg/wt-9-x", latestRun: run({ kind: "handoff", status: "done", branch: "greg/wt-9-x" }) });
    expect(count([watch("7"), test, other])).toBe(2);
  });

  // A watch that got the test PR after its start has no run on the branch of the test PR, and a dev run on the test
  // issue runs on its own branch: the flag of the watch, not a branch, leaves them out.
  it("does not count a watch with testPr and no run on the branch of the test PR, also with a dev run that runs", () => {
    for (const status of ["queued", "failed"] as const) {
      expect(count([watch("8", { testPr: true, latestRun: run({ kind: "handoff", status, branch: null }) })])).toBe(0);
    }
    expect(count([watch("8", { testPr: true, branch: "greg/wt-8-x", latestRun: run({ kind: "dev", status: "running", branch: "greg/wt-8-x" }) })])).toBe(0);
    expect(count([watch("8", { testPr: true, prUrl: null, latestRun: run({ kind: "dev", status: "running" }) })])).toBe(0);
  });

  // The branch rule is gone: a watch with no testPr counts, also on the branch of the test PR.
  it("counts a watch with no testPr whose run is on the branch of the test PR", () => {
    expect(count([watch("8", { branch: RELEASE_TEST_BRANCH, latestRun: run({ kind: "handoff", status: "done", branch: RELEASE_TEST_BRANCH }) })])).toBe(1);
  });

  // The poll resumes an interrupted dev run. A failed resume ends the count of the runner, so the read must count it.
  it("counts a watch with no PR whose newest run is an interrupted dev run", () => {
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "dev", status: "interrupted" }) })])).toBe(1);
  });

  // A dev run that runs opens a PR at its end: it counts as an open PR before its PR exists.
  it("counts a watch with a dev run that runs and no PR, once with a PR, and not with a dev run that ended", () => {
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "dev", status: "running" }) })])).toBe(1);
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "dev", status: "waiting" }) })])).toBe(1);
    expect(count([watch("1", { latestRun: run({ kind: "dev", status: "running" }) })])).toBe(1);
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "dev", status: "done" }) })])).toBe(0);
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "dev", status: "queued" }) })])).toBe(0);
    expect(count([watch("1", { prUrl: null, latestRun: run({ kind: "scoping", status: "running" }) })])).toBe(0);
  });
});
