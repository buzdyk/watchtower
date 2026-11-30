import { describe, expect, it } from "vitest";
import { SuggestIssues } from "./suggestions.ts";

describe("SuggestIssues", () => {
  const item = (issue: string) => ({ issue, summary: "It unblocks the proofs in runs." });

  it("accepts from 1 to 50 items", () => {
    expect(SuggestIssues.safeParse({ items: [item("WT-1")] }).success).toBe(true);
    const fifty = Array.from({ length: 50 }, (_, i) => item(`WT-${i + 1}`));
    expect(SuggestIssues.safeParse({ items: fifty }).success).toBe(true);
  });

  it("rejects no item, more than 50 items and a key that is not valid", () => {
    expect(SuggestIssues.safeParse({ items: [] }).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, i) => item(`WT-${i + 1}`));
    expect(SuggestIssues.safeParse({ items: many }).success).toBe(false);
    expect(SuggestIssues.safeParse({ items: [item("wt-1")] }).success).toBe(false);
  });

  it("rejects an empty summary and a summary of more than 500 characters", () => {
    expect(SuggestIssues.safeParse({ items: [{ issue: "WT-1", summary: "" }] }).success).toBe(false);
    expect(SuggestIssues.safeParse({ items: [{ issue: "WT-1", summary: "x".repeat(501) }] }).success).toBe(false);
  });
});
