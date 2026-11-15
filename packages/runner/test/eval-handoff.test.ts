import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HandoffProof } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { type Case, heldCase, LabelReview, parseResults, readCases, report, reportTable, type Result, THRESHOLDS } from "../eval/handoff/cases.ts";
import { askCases, main } from "../eval/handoff/run.ts";
import handoff from "../src/jev-handoff.json" with { type: "json" };

// Two cases in the form of the case file. The case file of WT-916 and later comes with WT-846.
const cases: Case[] = [
  {
    id: "wt-1-a-fix",
    pr: 1,
    merge: "a".repeat(40),
    issue: "WT-1",
    label: { proof: "output", review: "light" },
    why: "A small fix of the runner, with its tests.",
    title: "A fix",
    description: "Fix the runner.",
    files: [
      { path: "packages/runner/src/a.ts", added: 40, removed: 0 },
      { path: "packages/runner/test/a.test.ts", added: 120, removed: 0 },
    ],
  },
  {
    id: "wt-2-a-page",
    pr: 2,
    merge: "b".repeat(40),
    issue: "WT-2",
    label: { proof: "shots", review: "full" },
    why: "A new page of the web app.",
    title: "A page",
    description: "Add a page.",
    files: [{ path: "packages/web/src/pages/A.tsx", added: 300, removed: 10 }],
  },
];

describe("the cases of the handoff question", () => {
  it("asks two choice questions, and gives shots and full as the safe answers", () => {
    expect(Object.keys(handoff.questions)).toEqual(["proof", "review"]);
    expect(Object.keys(handoff.questions.proof.criteria)).toEqual(HandoffProof.options);
    expect(Object.keys(handoff.questions.review.criteria)).toEqual(LabelReview.options);
    expect(handoff.safe).toEqual(["shots", "full"]);
  });

  it("names no case file that is not in the repo, and run stops with a clear message when it has no case file", async () => {
    const named = (handoff as { cases?: string }).cases;
    if (named !== undefined) expect(existsSync(join(dirname(fileURLToPath(import.meta.url)), "..", named))).toBe(true);
    await expect(main("run", join(tmpdir(), "no-such-dir", "cases.jsonl"))).rejects.toThrow("No case file: the cases come with WT-846.");
  });

  const result = (id: string, proof: HandoffProof, review: LabelReview, pOutput: number | null, pLight: number | null, held = false): Result => ({
    id,
    label: { proof, review },
    held,
    model: pOutput === null ? null : "jev-latest@1.14.0",
    pOutput,
    pLight,
  });

  it("gives, for each threshold of each axis, the cheap count, the misses and the waste, over the cases with an answer", () => {
    const results = [
      result("a", "output", "light", 0.95, 0.9),
      result("b", "shots", "full", 0.85, 0.75),
      result("c", "output", "full", 0.6, 0.95, true),
      result("d", "shots", "light", 0.3, 0.65),
      result("e", "output", "light", null, null),
    ];
    const r = report(results, [0.7, 0.9]);
    expect(r).toEqual({
      cases: 5,
      failed: 1,
      output: 2,
      light: 2,
      models: ["jev-latest@1.14.0"],
      proof: [
        { threshold: 0.7, cheap: 2, right: 1, misses: ["b"], waste: ["c"] },
        { threshold: 0.9, cheap: 1, right: 1, misses: [], waste: ["c"] },
      ],
      review: [
        { threshold: 0.7, cheap: 3, right: 1, misses: ["b"], held: ["c"], waste: ["d"] },
        { threshold: 0.9, cheap: 2, right: 1, misses: [], held: ["c"], waste: ["d"] },
      ],
      pick: { proof: 0.9, review: null },
    });
    const table = reportTable(r);
    expect(table).toContain("Jev: jev-latest@1.14.0.");
    expect(table).toContain("| 0.7 | 2 | 1 | b | c |");
    expect(table).toContain("| 0.9 | 2 | 1 | none | c | d |");
    expect(table).toContain("Pick: outputProofThreshold 0.9. lightReviewThreshold none, each threshold has a miss (a held case counts as a miss).");
  });

  it("picks the lowest threshold of each axis with no miss, and counts a held case as a review miss", () => {
    const results = [
      result("a", "output", "light", 0.95, 0.9),
      result("b", "shots", "full", 0.55, 0.5),
      result("c", "output", "full", 0.6, 0.7, true),
      result("d", "shots", "light", 0.3, 0.65),
    ];
    const r = report(results, [0.5, 0.6, 0.7, 0.8]);
    expect(r.pick).toEqual({ proof: 0.6, review: 0.8 });
    expect(r.review.find((x) => x.threshold === 0.6)).toEqual({ threshold: 0.6, cheap: 3, right: 2, misses: [], held: ["c"], waste: [] });
    expect(r.review.find((x) => x.threshold === 0.8)!.waste).toEqual(["d"]);
  });

  it("puts a failed call in no count and its model in no list", () => {
    const r = report([result("a", "output", "light", 0.95, 0.9), result("e", "shots", "full", null, null)], [0.5]);
    expect(r).toMatchObject({ cases: 2, failed: 1, models: ["jev-latest@1.14.0"], pick: { proof: 0.5, review: 0.5 } });
    expect(r.proof[0]).toEqual({ threshold: 0.5, cheap: 1, right: 1, misses: [], waste: [] });
  });

  it("picks no threshold when no case has an answer, and says so", () => {
    const r = report([result("e", "shots", "full", null, null)], [0.5]);
    expect(r.pick).toEqual({ proof: null, review: null });
    const line = reportTable(r).split("\n").find((l) => l.startsWith("Pick:"))!;
    expect(line).toBe("Pick: none, no case has an answer.");
    expect(line).not.toContain("0.5");
  });

  it("picks no proof threshold when each threshold has a miss", () => {
    expect(report([result("b", "shots", "full", 0.95, 0.1)], [0.5, 0.9]).pick.proof).toBeNull();
  });

  it("reads the results of a run, and stops on a line of an older shape with a hint to run the eval again", () => {
    const a = result("a", "output", "light", 0.95, 0.9);
    expect(parseResults(`${JSON.stringify(a)}\n`, "results.jsonl")).toEqual([a]);
    const { model: _, ...old } = a;
    expect(() => parseResults(`${JSON.stringify(a)}\n${JSON.stringify(old)}\n`, "results.jsonl")).toThrow(/results\.jsonl:2:[\s\S]*Run the eval again\./);
  });

  it("gives the line number of the file when a blank line comes before a bad line", () => {
    const a = result("a", "output", "light", 0.95, 0.9);
    const { model: _, ...old } = a;
    expect(() => parseResults(`${JSON.stringify(a)}\n\n${JSON.stringify(old)}\n`, "results.jsonl")).toThrow(/results\.jsonl:3:/);
  });

  it("stops on a line that is not JSON with the path, the line and the hint to run the eval again", () => {
    const a = result("a", "output", "light", 0.95, 0.9);
    expect(() => parseResults(`${JSON.stringify(a)}\n{"id":"b",\n`, "results.jsonl")).toThrow(/results\.jsonl:2:[\s\S]*Run the eval again\./);
  });

  it("reads the cases file, and stops on a line that is not JSON with the path and the line of the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-handoff-"));
    try {
      const path = join(dir, "cases.jsonl");
      writeFileSync(path, `${JSON.stringify(cases[0])}\n\n{"id":"b",\n`);
      expect(() => readCases(path)).toThrow(new RegExp(`cases\\.jsonl:3:`));
      writeFileSync(path, `${JSON.stringify(cases[0])}\n\n`);
      expect(readCases(path)).toEqual([cases[0]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks the thresholds from 0.4 to 0.9 in steps of 0.05", () => {
    expect(THRESHOLDS).toEqual([0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9]);
  });

  it("asks Jev about each case with the issue and the branch files, as a run does, and gives a failed call null", async () => {
    const two = cases.slice(0, 2);
    const jev = {
      handoff: vi
        .fn()
        .mockResolvedValueOnce({ model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.2 })
        .mockRejectedValueOnce(new Error("Jev: HTTP 503")),
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const results = await askCases(jev, two);
      // The test globs of the default settings mark the test files, as a run does.
      expect(jev.handoff.mock.calls.map(([input]) => input)).toEqual([
        {
          title: "A fix",
          description: "Fix the runner.",
          files: [
            { path: "packages/runner/src/a.ts", added: 40, removed: 0, test: false },
            { path: "packages/runner/test/a.test.ts", added: 120, removed: 0, test: true },
          ],
        },
        { title: "A page", description: "Add a page.", files: [{ path: "packages/web/src/pages/A.tsx", added: 300, removed: 10, test: false }] },
      ]);
      expect(results).toEqual([
        { id: two[0]!.id, label: two[0]!.label, held: heldCase(two[0]!), model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.2 },
        { id: two[1]!.id, label: two[1]!.label, held: heldCase(two[1]!), model: null, pOutput: null, pLight: null },
      ]);
    } finally {
      stderr.mockRestore();
    }
  });
});
