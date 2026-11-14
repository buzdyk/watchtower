import { join } from "node:path";
import { DEFAULT_TEAM_SETTINGS, globRegex, HandoffProof } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { heldCase, LabelReview, readCases, report, reportTable, type Result } from "../eval/handoff/cases.ts";
import { askCases } from "../eval/handoff/run.ts";
import handoff from "../src/jev-handoff.json" with { type: "json" };

const cases = readCases(join(import.meta.dirname, "..", handoff.cases));

describe("the cases of the handoff question", () => {
  it("has about 20 merged PRs, each once, with each value of each axis", () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(new Set(cases.map((c) => c.pr)).size).toBe(cases.length);
    for (const proof of HandoffProof.options) expect(cases.filter((c) => c.label.proof === proof).length, proof).toBeGreaterThan(0);
    for (const review of LabelReview.options) expect(cases.filter((c) => c.label.review === review).length, review).toBeGreaterThan(0);
  });

  it("labels full review on each PR that touches a full review path, as the runner picks", () => {
    const globs = DEFAULT_TEAM_SETTINGS.fullReviewPaths.map(globRegex);
    const held = cases.filter((c) => c.files.some((f) => globs.some((g) => g.test(f.path))));
    expect(held.length).toBeGreaterThan(0);
    for (const c of held) expect(c.label.review, c.id).toBe("full");
  });

  it("gives a full review label that rule 4 does not force a reason with no hold path and no ADR", () => {
    const own = cases.filter((c) => c.label.review === "full" && !heldCase(c));
    expect(own.length).toBeGreaterThan(0);
    for (const c of own) expect(c.why, c.id).not.toMatch(/hold path|docs\/adrs|\bADRs?\b/i);
    for (const c of cases) expect(c.why, c.id).not.toMatch(/merge hold path/i);
  });

  it("asks two choice questions, and gives shots and full as the safe answers", () => {
    expect(Object.keys(handoff.questions)).toEqual(["proof", "review"]);
    expect(Object.keys(handoff.questions.proof.criteria)).toEqual(HandoffProof.options);
    expect(Object.keys(handoff.questions.review.criteria)).toEqual(LabelReview.options);
    expect(handoff.safe).toEqual(["shots", "full"]);
  });

  it("gives, for each threshold of each axis, the count of cases with the cheap value and the misses, over the cases with an answer", () => {
    const result = (id: string, proof: HandoffProof, review: LabelReview, pOutput: number | null, pLight: number | null, held = false): Result => ({
      id,
      label: { proof, review },
      held,
      pOutput,
      pLight,
    });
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
      proof: [
        { threshold: 0.7, cheap: 2, right: 1, misses: ["b"] },
        { threshold: 0.9, cheap: 1, right: 1, misses: [] },
      ],
      review: [
        { threshold: 0.7, cheap: 3, right: 1, misses: ["b"], held: ["c"] },
        { threshold: 0.9, cheap: 2, right: 1, misses: [], held: ["c"] },
      ],
    });
    const table = reportTable(r);
    expect(table).toContain("| 0.7 | 2 | 1 | b |");
    expect(table).toContain("| 0.9 | 2 | 1 | none | c |");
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
      expect(jev.handoff.mock.calls.map(([input]) => input)).toEqual(two.map((c) => ({ title: c.title, description: c.description, files: c.files })));
      expect(results).toEqual([
        { id: two[0]!.id, label: two[0]!.label, held: heldCase(two[0]!), pOutput: 0.9, pLight: 0.2 },
        { id: two[1]!.id, label: two[1]!.label, held: heldCase(two[1]!), pOutput: null, pLight: null },
      ]);
    } finally {
      stderr.mockRestore();
    }
  });
});
