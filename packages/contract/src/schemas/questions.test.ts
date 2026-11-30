import { describe, expect, expectTypeOf, it } from "vitest";
import { AnswerQuestion, CreateQuestion, EscalateQuestion, Question, QuestionsQuery, RecordDecision, UpdateQuestion } from "./questions.ts";

const question = {
  runId: "run1",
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

  it("rejects a question with a null run", () => {
    expect(CreateQuestion.safeParse({ ...question, runId: null }).success).toBe(false);
  });

  it("rejects a question without the run field", () => {
    const { runId: _, ...withoutRun } = question;
    expect(CreateQuestion.safeParse(withoutRun).success).toBe(false);
  });

  it("rejects a recommendation that is not an option", () => {
    expect(CreateQuestion.safeParse({ ...question, recommendation: "mysql" }).success).toBe(false);
  });

  it("rejects duplicate option keys", () => {
    const options = [question.options[0], question.options[0]];
    expect(CreateQuestion.safeParse({ ...question, options }).success).toBe(false);
  });

  it("has the owner overseer by default", () => {
    expect(CreateQuestion.parse(question)).toMatchObject({ owner: "overseer" });
    expect(CreateQuestion.parse(question)).not.toHaveProperty("ownerReason");
  });

  // A reason goes with the owner user, and only with it.
  it.each([
    [{ owner: "user", ownerReason: "needs a GitHub token" }, true],
    [{ owner: "user" }, false],
    [{ owner: "user", ownerReason: " " }, false],
    [{ owner: "overseer", ownerReason: "needs a GitHub token" }, false],
    [{ ownerReason: "needs a GitHub token" }, false],
    [{ owner: "team" }, false],
  ])("checks the owner %j", (owner, ok) => {
    expect(CreateQuestion.safeParse({ ...question, ...owner }).success).toBe(ok);
  });

  // The API takes the issue of the watch of the run. An old client can still send one.
  it("drops an issue input", () => {
    const parsed = CreateQuestion.parse({ ...question, issue: "wt12" });
    expect(parsed).not.toHaveProperty("issue");
  });
});

describe("RecordDecision", () => {
  const { recommendation: _, ...asked } = question;
  const decision = { ...asked, pick: "sqlite", reason: "One file is enough." };

  it("drops an issue input", () => {
    const parsed = RecordDecision.parse({ ...decision, issue: "WT-12" });
    expect(parsed).not.toHaveProperty("issue");
  });
});

describe("Question", () => {
  const stored = {
    ...question,
    issue: "WT-12",
    watchId: "w1",
    chatId: null,
    id: "q1",
    options: question.options.map((o) => ({ ...o, description: null })),
    context: "",
    status: "open",
    team: "WT",
    waits: true,
    answer: null,
    adr: null,
    createdAt: "2026-10-20T10:00:00.000Z",
  };

  // The team of the watch or the chat of the run: the switcher counts the open questions of each team from one list.
  it("has a team", () => {
    expect(Question.safeParse({ ...stored, team: "NS" }).success).toBe(true);
    expect(Question.safeParse({ ...stored, team: "ns" }).success).toBe(false);
    const { team: _t, ...old } = stored;
    expect(Question.safeParse(old).success).toBe(false);
  });

  // A Question with no waits does not parse: the client does not guess the value.
  it("has waits", () => {
    expect(Question.safeParse({ ...stored, waits: false }).success).toBe(true);
    const { waits: _w, ...old } = stored;
    expect(Question.safeParse(old).success).toBe(false);
  });

  // Each question has a run: its answer goes to the messages of the watch of the run.
  it("has a run", () => {
    expect(Question.safeParse(stored).success).toBe(true);
    expect(Question.safeParse({ ...stored, runId: null }).success).toBe(false);
    expectTypeOf<Question["runId"]>().toEqualTypeOf<string>();
  });

  // The response of an api from before the owner reads as a question of the overseer.
  it("has the owner overseer and no reason by default", () => {
    expect(Question.parse(stored)).toMatchObject({ owner: "overseer", ownerReason: null });
    expect(Question.parse({ ...stored, owner: "user", ownerReason: "a team setting" })).toMatchObject({ owner: "user" });
    expect(Question.safeParse({ ...stored, owner: "team" }).success).toBe(false);
  });

  it("has an issue or null", () => {
    expect(Question.safeParse({ ...stored, issue: null }).success).toBe(true);
    expect(Question.safeParse({ ...stored, issue: "wt12" }).success).toBe(false);
    expectTypeOf<Question["issue"]>().toEqualTypeOf<string | null>();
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

describe("EscalateQuestion", () => {
  it.each([
    [{ reason: "the options are evenly balanced" }, true],
    [{ reason: "" }, false],
    [{ reason: "  " }, false],
    [{ reason: "x".repeat(501) }, false],
    [{}, false],
  ])("checks %j", (input, ok) => {
    expect(EscalateQuestion.safeParse(input).success).toBe(ok);
  });
});

describe("QuestionsQuery", () => {
  it.each([
    [{ owner: "user" }, true],
    [{ owner: "overseer", waits: "true" }, true],
    [{ owner: "team" }, false],
  ])("checks %j", (query, ok) => {
    expect(QuestionsQuery.safeParse(query).success).toBe(ok);
  });
});

describe("UpdateQuestion", () => {
  it("accepts an http or https URL, and null", () => {
    for (const adr of [
      "https://github.com/buzdyk/watchtower/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md",
      "https://github.com/buzdyk/watchtower/pull/12",
      "http://example.com/adr",
      null,
    ]) {
      expect(UpdateQuestion.safeParse({ adr }).success).toBe(true);
    }
  });

  it("rejects an ADR number, a path and a URL that is not http or https", () => {
    for (const adr of ["0005", "docs/adrs/0005-x.md", "javascript:alert(1)", "ftp://example.com/adr", ""]) {
      expect(UpdateQuestion.safeParse({ adr }).success).toBe(false);
    }
  });

  it("names the problem of a bad ADR", () => {
    const res = UpdateQuestion.safeParse({ adr: "javascript:alert(1)" });
    expect(res.error?.issues.map((i) => i.message)).toEqual(["an http or https URL"]);
  });

  it("needs the adr field", () => {
    expect(UpdateQuestion.safeParse({}).success).toBe(false);
  });
});
