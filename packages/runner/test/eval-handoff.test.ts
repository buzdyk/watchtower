import { readFileSync } from "node:fs";
import { join } from "node:path";
import { globRegex, HandoffProof, HandoffReview } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_MERGE_HOLD_PATHS } from "../src/config.ts";
import handoff from "../src/jev-handoff.json" with { type: "json" };

const Case = z.object({
  id: z.string(),
  pr: z.number(),
  merge: z.string().regex(/^[0-9a-f]{40}$/),
  issue: z.string(),
  label: z.object({ proof: HandoffProof, review: HandoffReview }),
  why: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  files: z.array(z.object({ path: z.string(), added: z.number().nullable(), removed: z.number().nullable() })).min(1),
});

const cases = readFileSync(join(import.meta.dirname, "..", handoff.cases), "utf8")
  .trim()
  .split("\n")
  .map((line) => Case.parse(JSON.parse(line)));

describe("the cases of the handoff question", () => {
  it("has about 20 merged PRs, each once, with each value of each axis", () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(new Set(cases.map((c) => c.pr)).size).toBe(cases.length);
    for (const proof of HandoffProof.options) expect(cases.filter((c) => c.label.proof === proof).length, proof).toBeGreaterThan(0);
    for (const review of HandoffReview.options) expect(cases.filter((c) => c.label.review === review).length, review).toBeGreaterThan(0);
  });

  it("labels full review on each PR that touches a merge hold path, as the runner picks", () => {
    const globs = DEFAULT_MERGE_HOLD_PATHS.map(globRegex);
    const held = cases.filter((c) => c.files.some((f) => globs.some((g) => g.test(f.path))));
    expect(held.length).toBeGreaterThan(0);
    for (const c of held) expect(c.label.review, c.id).toBe("full");
  });

  it("asks two choice questions, and gives shots and full as the safe answers", () => {
    expect(Object.keys(handoff.questions)).toEqual(["proof", "review"]);
    expect(Object.keys(handoff.questions.proof.criteria)).toEqual(HandoffProof.options);
    expect(Object.keys(handoff.questions.review.criteria)).toEqual(HandoffReview.options);
    expect(handoff.safe).toEqual(["shots", "full"]);
  });
});
