import { describe, expect, it } from "vitest";
import {
  AnswerQuestion,
  CreateFindingAnswer,
  CreateQuestion,
  CreateSightingHint,
  CreateWatch,
  DecideSighting,
  hintAnswer,
} from "./schemas.ts";

const question = {
  sessionId: "s1",
  issue: "WT-12",
  question: "Which store?",
  options: [
    { key: "sqlite", label: "SQLite" },
    { key: "postgres", label: "Postgres" },
  ],
  recommendation: "sqlite",
};

describe("CreateQuestion", () => {
  it("accepts a question and fills the defaults", () => {
    const parsed = CreateQuestion.parse(question);
    expect(parsed.context).toBe("");
    expect(parsed.options[0]?.description).toBeNull();
  });

  it("accepts a question with a null session", () => {
    expect(CreateQuestion.parse({ ...question, sessionId: null }).sessionId).toBeNull();
  });

  it("rejects a question without the session field", () => {
    const { sessionId: _, ...withoutSession } = question;
    expect(CreateQuestion.safeParse(withoutSession).success).toBe(false);
  });

  it("rejects a recommendation that is not an option", () => {
    expect(CreateQuestion.safeParse({ ...question, recommendation: "mysql" }).success).toBe(false);
  });

  it("rejects duplicate option keys", () => {
    const options = [question.options[0], question.options[0]];
    expect(CreateQuestion.safeParse({ ...question, options }).success).toBe(false);
  });

  it("rejects an issue that is not a Linear key", () => {
    expect(CreateQuestion.safeParse({ ...question, issue: "wt12" }).success).toBe(false);
  });
});

describe("AnswerQuestion", () => {
  it("accepts an option or a text", () => {
    expect(AnswerQuestion.safeParse({ optionKey: "sqlite" }).success).toBe(true);
    expect(AnswerQuestion.safeParse({ text: "Use SQLite for now" }).success).toBe(true);
  });

  it("rejects an empty answer", () => {
    expect(AnswerQuestion.safeParse({}).success).toBe(false);
    expect(AnswerQuestion.safeParse({ text: "  " }).success).toBe(false);
  });
});

describe("CreateFindingAnswer", () => {
  const base = { body: "Done", authorSessionId: "s1" };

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

  it("accepts a plain answer", () => {
    expect(CreateFindingAnswer.safeParse({ ...base, triage: "answer" }).success).toBe(true);
  });
});

describe("CreateWatch", () => {
  it("starts a scoping run by default", () => {
    expect(CreateWatch.parse({ prompt: "Look into the runner logs" })).toEqual({
      prompt: "Look into the runner logs",
      issue: null,
      kind: "scoping",
    });
    expect(CreateWatch.parse({ issue: "WT-12" })).toEqual({ prompt: "", issue: "WT-12", kind: "scoping" });
  });

  it("needs a prompt or an issue key, and puts the error on the prompt", () => {
    const result = CreateWatch.safeParse({ prompt: "  ", issue: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["prompt"]]);
  });
});

describe("DecideSighting", () => {
  it("takes the three actions, with or without a message", () => {
    expect(DecideSighting.parse({ action: "dismiss" })).toEqual({ action: "dismiss", message: null });
    expect(DecideSighting.parse({ action: "scoping", message: "Look." })).toEqual({ action: "scoping", message: "Look." });
    expect(DecideSighting.parse({ action: "implementation", message: " " })).toEqual({ action: "implementation", message: null });
    expect(DecideSighting.safeParse({ action: "later" }).success).toBe(false);
  });
});

describe("hintAnswer", () => {
  it("answers dev only when pDev is 0.9 or more", () => {
    expect(hintAnswer(0.94)).toBe("dev");
    expect(hintAnswer(0.9)).toBe("dev");
    expect(hintAnswer(0.8999)).toBe("scoping");
    expect(hintAnswer(0)).toBe("scoping");
  });

  it("takes a pDev between 0 and 1 only", () => {
    const hint = { forUpdatedAt: "2026-10-24T10:00:00.000Z", model: "jev-latest@1.14.0" };
    expect(CreateSightingHint.safeParse({ ...hint, pDev: 0.5 }).success).toBe(true);
    expect(CreateSightingHint.safeParse({ ...hint, pDev: 1.1 }).success).toBe(false);
    expect(CreateSightingHint.safeParse({ ...hint, pDev: -0.1 }).success).toBe(false);
  });
});
