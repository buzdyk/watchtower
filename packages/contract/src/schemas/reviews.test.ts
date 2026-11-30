import { describe, expect, it } from "vitest";
import { CreateFindingAnswer } from "./reviews.ts";

describe("CreateFindingAnswer", () => {
  const base = { body: "Done", authorRunId: "run1" };

  it("needs fixedIn and pinningTest for a fix", () => {
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "fix" }).success).toBe(false);
    expect(
      CreateFindingAnswer.safeParse({
        ...base,
        triage: "fix",
        fixedIn: "abc1234",
        pinningTest: "api/test/questions.test.ts",
      }).success,
    ).toBe(true);
  });

  it("needs linkedIssue for a filed finding", () => {
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "file" }).success).toBe(false);
    expect(
      CreateFindingAnswer.safeParse({ ...base, triage: "file", linkedIssue: "WT-30" }).success,
    ).toBe(true);
  });

  // A finding that the run filed as an extraction has no Linear issue yet (WT-141).
  it("takes an extraction ID instead of linkedIssue for a filed finding", () => {
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "file", extractionId: "ex1" }).success).toBe(true);
    expect(
      CreateFindingAnswer.safeParse({ ...base, triage: "file", linkedIssue: "WT-30", extractionId: "ex1" }).success,
    ).toBe(false);
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "file", extractionId: "" }).success).toBe(false);
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "answer", extractionId: "ex1" }).success).toBe(false);
  });

  it("accepts a plain answer", () => {
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "answer" }).success).toBe(true);
  });
});
