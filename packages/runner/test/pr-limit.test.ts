import { describe, expect, it } from "vitest";
import type { InProgressWatch } from "@watchtower/contract";
import { countOpenPrs } from "../src/pr-limit.ts";
import { watchWithRuns } from "./fakes.ts";

const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;

function watch(id: string, over: Partial<InProgressWatch> = {}): InProgressWatch {
  const { runs: _runs, suggestions: _s, searches: _x, answerWaits: _a, latestRunUnstarted: _l, draftWaitRunId: _d, usage: _u, ...w } = watchWithRuns({ id, issue: `WT-${id}`, prUrl: PR(Number(id)) });
  return { ...w, issueTitle: null, runCount: 1, doneRuns: 1, latestRun: null, openQuestions: 0, unfiledExtractions: 0, ...over };
}

const count = (watches: InProgressWatch[], { releaseTestPr = null as number | null, closed = new Set<string>() } = {}) =>
  countOpenPrs(watches, { team: "WT", releaseTestPr, closed: (id, url) => closed.has(`${id} ${url}`) });

describe("countOpenPrs", () => {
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

  // The test PR of the release checks never merges (WT-924, Open). Its watch has no issue.
  it("does not count the test PR of the release checks, or a watch with no issue", () => {
    expect(count([watch("7"), watch("8", { issue: null })], { releaseTestPr: 7 })).toBe(0);
    expect(count([watch("7")], { releaseTestPr: null })).toBe(1);
  });
});
