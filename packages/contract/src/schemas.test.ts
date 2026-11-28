import { describe, expect, expectTypeOf, it } from "vitest";
import {
  Actor,
  ChatListQuery,
  ExtractionDecider,
  FeedQuery,
  GitHubPrUrl,
  Via,
  CreateChat,
  ACTIVITY_NAME_MAX,
  ACTIVITY_SUMMARY_MAX,
  AnswerQuestion,
  ClaimQuery,
  RunnerSlots,
  CreateActivity,
  CreateExtractionHint,
  CreateFindingAnswer,
  CreateQuestion,
  CreateReplyRound,
  CreateSightingHint,
  CreateRun,
  CreateWatch,
  HandoffOutcome,
  HandoffShape,
  StoredHandoffShape,
  REVIEW_RANGE_COMMITS_MAX,
  REVIEW_RANGE_FILES_MAX,
  IssueCursor,
  IssueKey,
  SyncIssues,
  IssueStatusSpan,
  UpsertIssue,
  OpsState,
  PutPublish,
  PutRunStack,
  PutRelease,
  RecordAsk,
  ReportRunner,
  RunnerReport,
  TargetRepo,
  RunnerList,
  RunnerState,
  isRunnerState,
  RecordCheckResult,
  Release,
  RELEASE_IS,
  releaseIs,
  StartOps,
  StartWatchRun,
  DoneRow,
  InProgressWatch,
  DecideSighting,
  DIALOG_CHARS,
  DrainStop,
  drainedError,
  drainedNote,
  InterruptRun,
  ExchangeFacts,
  PutExchangeCommits,
  WakeupReason,
  extractionDialog,
  extractionHintAnswer,
  hintAnswer,
  isClosed,
  OpenDraft,
  Question,
  RecordDecision,
  RecordSearch,
  Run,
  RunListQuery,
  SetFullHandoff,
  SaveDraftDoc,
  SaveDraftDocRequest,
  SuggestIssues,
  Timestamp,
  Team,
  TeamQuery,
  UpdateQuestion,
  UpdateRun,
  SetWatchPr,
  Watch,
  isUnfiledBlock,
  unfiledBlock,
} from "./schemas.ts";

const question = {
  runId: "run1",
  question: "Which store?",
  options: [
    { key: "sqlite", label: "SQLite" },
    { key: "postgres", label: "Postgres" },
  ],
  recommendation: "sqlite",
};

describe("Timestamp", () => {
  it("refuses the year 0000, which Postgres does not store, and takes the years 0001 to 9999", () => {
    const zero = Timestamp.safeParse("0000-01-01T00:00:00Z");
    expect(zero.success).toBe(false);
    expect(zero.error?.issues[0]?.message).toBe("a year from 0001 to 9999");
    expect(Timestamp.nullable().safeParse("0000-12-31T23:59:59.999Z").success).toBe(false);
    for (const at of ["0001-01-01T00:00:00Z", "2026-10-29T06:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(Timestamp.safeParse(at).success).toBe(true);
    }
  });
});

describe("Team and IssueKey", () => {
  it("take a team key with a digit after its first letter, as Linear gives", () => {
    for (const team of ["WT", "AB2", "A1B"]) expect(Team.safeParse(team).success).toBe(true);
    for (const team of ["", "wt", "2B", "W-T", "W T"]) expect(Team.safeParse(team).success).toBe(false);
    for (const key of ["WT-12", "AB2-3"]) expect(IssueKey.safeParse(key).success).toBe(true);
    for (const key of ["2B-3", "ab2-3", "AB2", "AB2-", "AB2-x"]) expect(IssueKey.safeParse(key).success).toBe(false);
  });
});

describe("the team of a watch, a claim and a list", () => {
  it("is WT for a watch with no team, for example from an older api", () => {
    const watch = {
      id: "00000000-0000-4000-8000-000000000001",
      issue: null,
      createdAt: "2026-10-20T10:00:00.000Z",
      doneAt: null,
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      fullHandoff: false,
      testPr: false,
    };
    expect(Watch.parse(watch).team).toBe("WT");
  });

  // The flag of the watch of the test PR of the release checks (ADR 0027).
  it("gives testPr false to a watch with no testPr, for example from an older api", () => {
    const watch = {
      id: "00000000-0000-4000-8000-000000000001",
      issue: "WT-1",
      createdAt: "2026-10-20T10:00:00.000Z",
      doneAt: null,
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      fullHandoff: false,
    };
    expect(Watch.parse(watch).testPr).toBe(false);
    expect(Watch.parse({ ...watch, testPr: true }).testPr).toBe(true);
  });

  it("takes testPr true or no testPr on the PR of a watch, and refuses testPr false", () => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/130";
    expect(SetWatchPr.parse({ prUrl }).testPr).toBeUndefined();
    expect(SetWatchPr.parse({ prUrl, testPr: true }).testPr).toBe(true);
    expect(SetWatchPr.safeParse({ prUrl, testPr: false }).success).toBe(false);
  });

  it("needs the team in a claim and a team query, and no team in a run list (WT-794)", () => {
    expect(ClaimQuery.safeParse({}).success).toBe(false);
    expect(TeamQuery.safeParse({}).success).toBe(false);
    expect(ClaimQuery.parse({ team: "NS" }).team).toBe("NS");
    expect(TeamQuery.parse({ team: "NS" }).team).toBe("NS");
    expect(RunListQuery.parse({}).team).toBeUndefined();
  });

  it("reads forced in a claim from the query string, and takes no other value (WT-817)", () => {
    expect(ClaimQuery.parse({ team: "WT", forced: "true" }).forced).toBe(true);
    expect(ClaimQuery.parse({ team: "WT", forced: true }).forced).toBe(true);
    expect(ClaimQuery.parse({ team: "WT" }).forced).toBeUndefined();
    expect(ClaimQuery.safeParse({ team: "WT", forced: "false" }).success).toBe(false);
  });

  it("reads chat in a claim from the query string, and takes no other value (WT-929)", () => {
    expect(ClaimQuery.parse({ team: "WT", chat: "true" }).chat).toBe(true);
    expect(ClaimQuery.parse({ team: "WT", chat: true }).chat).toBe(true);
    expect(ClaimQuery.parse({ team: "WT" }).chat).toBeUndefined();
    expect(ClaimQuery.safeParse({ team: "WT", chat: "false" }).success).toBe(false);
  });

  it("reads 0 chats in a runner report without chats (WT-929)", () => {
    expect(RunnerSlots.parse({ maxRuns: 5, active: 4, forced: 1 }).chats).toBe(0);
  });
});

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

describe("CreateWatch", () => {
  // A chat starts at POST /chats (ADR 0038).
  it("starts a scoping run on an issue by default, and refuses a watch without an issue on issue", () => {
    expect(CreateWatch.parse({ issue: "WT-12" })).toEqual({ prompt: "", issue: "WT-12", kind: "scoping", startedBy: "user" });
    for (const kind of [undefined, "scoping", "dev", "handoff", "merge", "answer"]) {
      const result = CreateWatch.safeParse({ prompt: "Look", kind });
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([expect.objectContaining({ path: ["issue"], message: "a watch needs an issue: start a chat at /chats" })]);
    }
  });

  it("refuses the kind chat", () => {
    expect(CreateWatch.safeParse({ prompt: "Write an ADR", kind: "chat" }).success).toBe(false);
    expect(StartWatchRun.safeParse({ kind: "chat", prompt: "Go on" }).success).toBe(false);
  });

  it("refuses a chat with an issue, on kind", () => {
    const result = CreateWatch.safeParse({ issue: "WT-12", kind: "chat", startedBy: "user" });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["kind"]]);
  });

  it("does not start a review run", () => {
    expect(CreateWatch.safeParse({ issue: "WT-12", kind: "review" }).success).toBe(false);
  });

  it("starts a handoff run", () => {
    expect(CreateWatch.parse({ issue: "WT-12", kind: "handoff" })).toEqual({ prompt: "", issue: "WT-12", kind: "handoff", startedBy: "user" });
  });

  it("starts an answer run", () => {
    expect(CreateWatch.parse({ issue: "WT-12", kind: "answer" })).toEqual({ prompt: "", issue: "WT-12", kind: "answer", startedBy: "user" });
    expect(StartWatchRun.parse({ kind: "answer" })).toEqual({ kind: "answer", prompt: "" });
  });

  it("gives the start to the user without startedBy, and takes another actor", () => {
    expect(CreateWatch.parse({ issue: "WT-12" }).startedBy).toBe("user");
    expect(CreateWatch.parse({ issue: "WT-12", startedBy: "watchtower" }).startedBy).toBe("watchtower");
    expect(CreateWatch.parse({ issue: "WT-12", startedBy: "agent" }).startedBy).toBe("agent");
    expect(CreateWatch.safeParse({ issue: "WT-12", startedBy: "jev" }).success).toBe(false);
  });

  // The api checks the team against the row of the issue (WT-1076): the key prefix is not the team.
  it("takes a team that is not the prefix of the key of the issue", () => {
    expect(CreateWatch.parse({ issue: "DEV-4", team: "NS" }).team).toBe("NS");
    expect(CreateWatch.parse({ issue: "NS-4", team: "NS" }).team).toBe("NS");
  });
});

describe("CreateChat", () => {
  it("needs a prompt, takes a team, and gives the start to the user without startedBy", () => {
    expect(CreateChat.parse({ prompt: " Look into the logs " })).toEqual({ prompt: "Look into the logs", startedBy: "user" });
    expect(CreateChat.parse({ prompt: "Look", team: "NS", startedBy: "agent" })).toEqual({ prompt: "Look", team: "NS", startedBy: "agent" });
    expect(CreateChat.safeParse({ prompt: "  " }).success).toBe(false);
    expect(CreateChat.safeParse({}).success).toBe(false);
  });
});

describe("ChatListQuery", () => {
  it("gives the open chats by default, and the closed ones with closed=true", () => {
    expect(ChatListQuery.parse({})).toEqual({ closed: false });
    expect(ChatListQuery.parse({ closed: "false" })).toEqual({ closed: false });
    expect(ChatListQuery.parse({ closed: "true" })).toEqual({ closed: true });
    expect(ChatListQuery.safeParse({ closed: "yes" }).success).toBe(false);
  });
});

describe("DecideSighting", () => {
  it("takes dismiss, scope and dev, each with or without a message", () => {
    for (const action of ["dismiss", "scope", "dev"] as const) {
      expect(DecideSighting.parse({ action })).toEqual({ action, message: null });
      expect(DecideSighting.parse({ action, message: " " })).toEqual({ action, message: null });
      expect(DecideSighting.parse({ action, message: "Look." })).toEqual({ action, message: "Look." });
    }
  });

  it("refuses another action", () => {
    for (const action of ["reply", "scoping", "later"]) {
      expect(DecideSighting.safeParse({ action, message: "Look." }).success).toBe(false);
    }
  });

  it("fails a message that is not a string with the type error of zod", () => {
    const result = DecideSighting.safeParse({ action: "scope", message: 5 });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([{ path: ["message"], code: "invalid_type" }]);
  });
});

describe("SaveDraftDoc", () => {
  const doc = { ref: "WT-12", action: "update", title: "Store the runs", markdown: "## What" };

  it("fills the defaults", () => {
    expect(SaveDraftDoc.parse({ ref: "WT-12", action: "cancel", title: "Old" })).toEqual({
      ref: "WT-12",
      action: "cancel",
      title: "Old",
      markdown: "",
      blockedBy: [],
    });
  });

  it.each([
    ["update", "WT-12", true],
    ["cancel", "WT-12", true],
    ["create", "new-retry-the-sync", true],
    ["create", "WT-12", false],
    ["update", "new-retry", false],
    // The API refuses it when the doc has no linearKey.
    ["cancel", "new-retry", true],
  ])("%s with the ref %s: %s", (action, ref, ok) => {
    expect(SaveDraftDoc.safeParse({ ...doc, action, ref }).success).toBe(ok);
  });

  it("rejects a duplicate blocker", () => {
    expect(SaveDraftDoc.safeParse({ ...doc, blockedBy: ["WT-1", "WT-1"] }).success).toBe(false);
  });

  // The body of PUT /drafts/:root/docs/:ref has the same checks.
  it.each([
    ["an update", { ref: "WT-2", action: "update" }, true],
    ["a create with an issue key", { ref: "WT-2", action: "create" }, false],
    ["an update with a new- ref", { ref: "new-a", action: "update" }, false],
    ["a duplicate blocker", { ref: "WT-2", action: "update", blockedBy: ["WT-3", "WT-3"] }, false],
  ])("SaveDraftDocRequest: %s is %s", (_, over, ok) => {
    expect(SaveDraftDocRequest.safeParse({ ...doc, runId: "run1", turn: "t1", ...over }).success).toBe(ok);
  });

  it.each(["new-", "new-Retry", "retry", "new-a_b"])("rejects the ref %s", (ref) => {
    expect(SaveDraftDoc.safeParse({ ...doc, action: "create", ref }).success).toBe(false);
  });
});

describe("OpenDraft", () => {
  const member = { key: "WT-12", updatedAt: "2026-10-20T10:00:00.000Z" };

  it("rejects no members and duplicate members", () => {
    expect(OpenDraft.safeParse({ runId: "run1", members: [] }).success).toBe(false);
    expect(OpenDraft.safeParse({ runId: "run1", members: [member, member] }).success).toBe(false);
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

describe("extractionHintAnswer", () => {
  const p = (over: Partial<Record<"file" | "drop" | "fix" | "scope" | "dev", number>>) => ({
    file: 0,
    drop: 0,
    fix: 0,
    scope: 0,
    dev: 0,
    ...over,
  });

  it("answers the most probable action when its probability is 0.9 or more, else null", () => {
    expect(extractionHintAnswer(p({ drop: 0.92, file: 0.08 }))).toBe("drop");
    expect(extractionHintAnswer(p({ fix: 0.9, file: 0.1 }))).toBe("fix");
    expect(extractionHintAnswer(p({ scope: 0.8999, file: 0.1001 }))).toBeNull();
    expect(extractionHintAnswer(p({ file: 0.5, dev: 0.5 }))).toBeNull();
  });

  it("takes a probability for each action, between 0 and 1", () => {
    const hint = { question: "extraction@v1", model: "jev-latest@1.14.0" };
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: p({ file: 1 }) }).success).toBe(true);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: p({ file: 1.1 }) }).success).toBe(false);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: { file: 1 } }).success).toBe(false);
    expect(CreateExtractionHint.safeParse({ ...hint, probabilities: { ...p({ file: 1 }), other: 0 } }).success).toBe(false);
  });
});

describe("extractionDialog", () => {
  const m = (text: string, author: "user" | "agent" = "agent") => ({ author, text });

  it("keeps the last 20 messages, oldest first", () => {
    const messages = Array.from({ length: 25 }, (_, i) => m(`m${i}`));
    expect(extractionDialog(messages).map((x) => x.text)).toEqual(messages.slice(5).map((x) => x.text));
  });

  it("keeps the newest text to 8,000 characters, and cuts the start of the oldest message that stays", () => {
    const dialog = extractionDialog([m("old"), m("a".repeat(5_000), "user"), m("b".repeat(3_500))]);
    expect(dialog).toEqual([m("a".repeat(4_500), "user"), m("b".repeat(3_500))]);
    expect(dialog.reduce((n, x) => n + x.text.length, 0)).toBe(DIALOG_CHARS);
    expect(extractionDialog([m("x"), m("c".repeat(9_000))])).toEqual([m("c".repeat(8_000))]);
    expect(extractionDialog([])).toEqual([]);
  });
});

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

describe("isClosed", () => {
  it("is true for a closed status or a closedAt, and false for an open status with no closedAt", () => {
    expect(isClosed({ status: "Done", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Canceled", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Duplicate", closedAt: null })).toBe(true);
    expect(isClosed({ status: "Scoping", closedAt: "2026-10-02T00:00:00.000Z" })).toBe(true);
    expect(isClosed({ status: "Released", closedAt: "2026-10-20T10:00:00.000Z" })).toBe(true);
    expect(isClosed({ status: "In Progress", closedAt: null })).toBe(false);
  });
});

describe("the status spans of an issue", () => {
  const issue = {
    key: "WT-1",
    team: "WT",
    title: "t",
    status: "In Progress",
    parent: null,
    labels: [],
    description: "",
    prs: [],
    closedAt: null,
    updatedAt: "2026-10-20T10:00:00.000Z",
    createdAt: "2026-10-19T10:00:00.000Z",
  };

  it("parses a span, with a null endedAt for the current status", () => {
    const span = { status: "Todo", startedAt: "2026-10-19T10:00:00.000Z", endedAt: null };
    expect(IssueStatusSpan.parse(span)).toEqual(span);
    expect(IssueStatusSpan.safeParse({ ...span, endedAt: "not a time" }).success).toBe(false);
    expect(IssueStatusSpan.safeParse({ status: "Todo", endedAt: null }).success).toBe(false);
  });

  it("parses a span with a null status, and rejects an empty status", () => {
    const span = { status: null, startedAt: "2026-10-19T10:00:00.000Z", endedAt: null };
    expect(IssueStatusSpan.parse(span)).toEqual(span);
    expect(IssueStatusSpan.safeParse({ ...span, status: "" }).success).toBe(false);
  });

  it("keeps statusSpans of an upsert absent when it is absent, and parses the spans when they are given", () => {
    expect(UpsertIssue.parse(issue).statusSpans).toBeUndefined();
    const statusSpans = [
      { status: "Todo", startedAt: "2026-10-19T10:00:00.000Z", endedAt: "2026-10-20T10:00:00.000Z" },
      { status: "In Progress", startedAt: "2026-10-20T10:00:00.000Z", endedAt: null },
    ];
    expect(UpsertIssue.parse({ ...issue, statusSpans }).statusSpans).toEqual(statusSpans);
    expect(UpsertIssue.safeParse({ ...issue, statusSpans: [{ status: "Todo" }] }).success).toBe(false);
  });

  it("needs noSpans in the cursor, as issue keys", () => {
    const cursor = { at: null, keys: [], noSpans: ["WT-1", "AB2-3"] };
    expect(IssueCursor.parse(cursor)).toEqual({ ...cursor, project: null, rescoping: false, linearTeam: null });
    expect(IssueCursor.safeParse({ at: null, keys: [] }).success).toBe(false);
    expect(IssueCursor.safeParse({ ...cursor, noSpans: ["wt-1"] }).success).toBe(false);
  });

  // The project of the last sync with no error. An api from before it gives none: the whole team.
  it("gives the cursor the project of the last sync, null with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse({ ...cursor, project: "p1" }).project).toBe("p1");
    expect(IssueCursor.parse(cursor).project).toBeNull();
    expect(SyncIssues.parse({})).toEqual({ linearTeam: null, project: null });
    expect(SyncIssues.parse({ project: "p1" })).toEqual({ linearTeam: null, project: "p1" });
    for (const bad of [{ project: "" }, { project: 1 }, { project: "p1", team: "WT" }]) expect(SyncIssues.safeParse(bad).success).toBe(false);
  });

  // The Linear team of the last sync with no error (WT-1076). An api or a runner from before it gives none.
  it("gives the cursor and the sync the Linear team, null with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse(cursor).linearTeam).toBeNull();
    expect(IssueCursor.parse({ ...cursor, linearTeam: "DEV" }).linearTeam).toBe("DEV");
    expect(SyncIssues.parse({ linearTeam: "DEV", project: null })).toEqual({ linearTeam: "DEV", project: null });
    for (const bad of [{ linearTeam: "" }, { linearTeam: "dev" }, { linearTeam: 1 }]) expect(SyncIssues.safeParse(bad).success).toBe(false);
  });

  // An api from before the mark of a sync of a new scope gives none: no such sync.
  it("gives the cursor the mark of a sync of a new scope, false with none", () => {
    const cursor = { at: null, keys: [], noSpans: [] };
    expect(IssueCursor.parse(cursor).rescoping).toBe(false);
    expect(IssueCursor.parse({ ...cursor, rescoping: true }).rescoping).toBe(true);
    expect(IssueCursor.safeParse({ ...cursor, rescoping: "yes" }).success).toBe(false);
  });
});

describe("CreateActivity", () => {
  const at = "2026-10-26T09:00:00.000Z";
  const tool = { kind: "tool", tool: "Bash", status: "ok", at } as const;

  it("accepts a tool call and fills the defaults", () => {
    const parsed = CreateActivity.parse(tool);
    expect(parsed).toMatchObject({ summary: "", durationMs: null, inputHash: null, outputHash: null, agent: null });
  });

  it("accepts a tool call that the gate denied", () => {
    expect(CreateActivity.parse({ ...tool, status: "denied" })).toMatchObject({ status: "denied", durationMs: null });
  });

  it("rejects a tool call without a status, and a stop with a tool", () => {
    expect(CreateActivity.safeParse({ ...tool, status: null }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "stop", tool: "Bash", at }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "stop", at }).success).toBe(true);
  });

  it("rejects a subagent activity without its agent", () => {
    expect(CreateActivity.safeParse({ kind: "subagent-start", at }).success).toBe(false);
    expect(CreateActivity.safeParse({ kind: "subagent-start", agent: { id: "a1", type: "Explore" }, at }).success).toBe(true);
  });

  it("rejects a summary that is too long and a hash that is not SHA-256", () => {
    expect(CreateActivity.safeParse({ ...tool, summary: "x".repeat(ACTIVITY_SUMMARY_MAX + 1) }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, inputHash: "abc" }).success).toBe(false);
  });

  it("rejects a tool, a tool use ID, an agent ID or an agent type that is too long", () => {
    const long = "x".repeat(ACTIVITY_NAME_MAX + 1);
    const max = "x".repeat(ACTIVITY_NAME_MAX);
    const agent = { id: "a1", type: "Explore" };
    expect(CreateActivity.safeParse({ ...tool, tool: max, toolUseId: max, agent: { id: max, type: max } }).success).toBe(true);
    expect(CreateActivity.safeParse({ ...tool, tool: long }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, toolUseId: long }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, agent: { ...agent, id: long } }).success).toBe(false);
    expect(CreateActivity.safeParse({ ...tool, agent: { ...agent, type: long } }).success).toBe(false);
  });
});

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

describe("unfiledBlock", () => {
  it("is the text that isUnfiledBlock matches, and isUnfiledBlock matches no other block of Mark done", () => {
    expect(unfiledBlock(1)).toBe("the watch has 1 unfiled extraction");
    expect(unfiledBlock(2)).toBe("the watch has 2 unfiled extractions");
    expect(isUnfiledBlock(unfiledBlock(1))).toBe(true);
    expect(isUnfiledBlock(unfiledBlock(2))).toBe(true);
    for (const blocked of [
      "the watch has a queued, running, waiting or interrupted run",
      "a run of the watch has an open question",
      "a review of the watch has an open finding",
      "a message waits for the agent",
      "an answer waits for its run",
    ]) {
      expect(isUnfiledBlock(blocked)).toBe(false);
    }
  });
});

describe("ops", () => {
  it("takes only an action of the list and a team in StartOps, and needs the team (WT-794)", () => {
    for (const action of ["runner", "pull", "up"]) expect(StartOps.parse({ action, team: "WT" })).toEqual({ action, team: "WT" });
    expect(StartOps.parse({ action: "runner", team: "NS" })).toEqual({ action: "runner", team: "NS" });
    for (const body of [{}, { action: "up" }, { action: "down", team: "WT" }, { action: "up", team: "WT", command: "make down" }, { action: "up", team: "ns" }]) {
      expect(StartOps.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("does not start an ops run through CreateRun, StartWatchRun or CreateWatch", () => {
    expect(CreateRun.safeParse({ watchId: "w1", kind: "ops" }).success).toBe(false);
    expect(StartWatchRun.safeParse({ kind: "ops" }).success).toBe(false);
    // With an issue, the refine on kind passes for each kind but chat: only the enum stops ops.
    expect(CreateWatch.safeParse({ issue: "WT-1", kind: "ops" }).success).toBe(false);
  });

  it("needs each action in the last ops runs of OpsState", () => {
    expect(OpsState.safeParse({ supervisor: null, last: { runner: null, pull: null, up: null, release: null } }).success).toBe(true);
    expect(OpsState.safeParse({ supervisor: null, last: { runner: null, pull: null, up: null } }).success).toBe(false);
  });
});

describe("ops follow-up", () => {
  it("takes up or runner as the follow-up, and no other action", () => {
    for (const opsFollowUp of ["up", "runner", null]) expect(UpdateRun.safeParse({ opsFollowUp }).success, String(opsFollowUp)).toBe(true);
    for (const opsFollowUp of ["release", "pull"]) expect(UpdateRun.safeParse({ opsFollowUp }).success, opsFollowUp).toBe(false);
  });
});

describe("releases", () => {
  const ok = { status: "done", sha: "a".repeat(40), failedStep: null, prs: [{ number: 3, title: "t", url: "https://github.com/o/r/pull/3" }] };
  const commit = { sha: "d".repeat(40), subject: "docs: a typo", url: `https://github.com/o/r/commit/${"d".repeat(40)}` };

  it("takes the end of a release, and no other field in it or in a PR", () => {
    expect(PutRelease.parse(ok)).toEqual({ ...ok, commits: [], prsError: null });
    expect(PutRelease.safeParse({ ...ok, finishedAt: "2026-11-01T00:00:00.000Z" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], issue: "WT-1" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, status: "running" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], number: 0 }] }).success).toBe(false);
  });

  it("needs the GitHub PR URL of the number of each PR", () => {
    const url = "https://github.com/o/r/pull/3";
    for (const bad of [
      `${url}/`,
      "http://github.com/o/r/pull/3",
      "https://www.github.com/o/r/pull/3",
      "https://x-access-token:ghp_secret@github.com/o/r/pull/3",
      "ftp://github.com/o/r/pull/3",
      "https://github.com/o/r/pull/4",
      "https://github.com/o/r/pull/33",
      "https://github.com/o/r/issues/3",
      "https://github.com/o/r?x=/pull/3",
      "https://github.com/o/r#/pull/3",
    ]) {
      expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], url: bad }] }).success, bad).toBe(false);
    }
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], url }] }).success).toBe(true);
  });

  it("needs failedStep null for a done release", () => {
    expect(PutRelease.safeParse({ ...ok, failedStep: "make up" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, status: "failed", failedStep: "make up" }).success).toBe(true);
    expect(PutRelease.safeParse({ ...ok, status: "failed", failedStep: null }).success).toBe(true);
  });

  it("takes prsError only with no PRs, gives null with no field, and needs text in it", () => {
    const none = { ...ok, prs: [] };
    expect(PutRelease.parse(none).prsError).toBeNull();
    expect(PutRelease.parse({ ...none, prsError: null }).prsError).toBeNull();
    expect(PutRelease.parse({ ...none, prsError: "The release has no PR list." }).prsError).toBe("The release has no PR list.");
    const withPr = PutRelease.safeParse({ ...ok, prsError: "The release has no PR list." });
    expect(withPr.success).toBe(false);
    expect(withPr.error?.issues).toMatchObject([{ path: ["prsError"], message: "a release with prsError has no PRs and no commits" }]);
    const withCommit = PutRelease.safeParse({ ...none, commits: [commit], prsError: "The release has no PR list." });
    expect(withCommit.success).toBe(false);
    expect(withCommit.error?.issues).toMatchObject([{ path: ["prsError"], message: "a release with prsError has no PRs and no commits" }]);
    expect(PutRelease.safeParse({ ...none, prsError: "" }).success).toBe(false);
  });

  it("takes the commits with no PR, and no other field in a commit", () => {
    expect(PutRelease.parse({ ...ok, commits: [commit] }).commits).toEqual([commit]);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, issue: "WT-1" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, sha: "abc" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, url: "not a url" }] }).success).toBe(false);
  });

  describe("PutPublish", () => {
    const url = "https://github.com/o/r/releases/tag/release-1";
    const publish = { tag: "release-1", githubUrl: url, commentedIssues: ["WT-1"], done: true, error: null };

    it("takes a done publish with the tag and the GitHub release URL of the tag", () => {
      expect(PutPublish.parse(publish)).toEqual(publish);
      expect(PutPublish.safeParse({ ...publish, done: false, error: "e", tag: null, githubUrl: null }).success).toBe(true);
    });

    it("needs a GitHub release URL, in the body and in a release", () => {
      for (const bad of [
        "javascript:alert(1)",
        "http://github.com/o/r/releases/tag/release-1",
        "https://x-access-token:ghp_x@github.com/o/r/releases/tag/release-1",
        `${url}/`,
        "https://github.com/o/r/pull/3",
        "https://github.com/o/r/releases/tag/v1",
        "https://github.com/o/r?x=/releases/tag/release-1",
        "https://github.com/o/r#/releases/tag/release-1",
      ]) {
        expect(PutPublish.safeParse({ ...publish, githubUrl: bad }).success, bad).toBe(false);
        expect(Release.shape.githubUrl.safeParse(bad).success, bad).toBe(false);
      }
    });

    it("needs a GitHub URL that ends in the tag", () => {
      for (const other of ["https://github.com/o/r/releases/tag/release-2", "https://github.com/o/r/releases/tag/release-11"]) {
        expect(PutPublish.safeParse({ ...publish, githubUrl: other }).success, other).toBe(false);
        expect(PutPublish.safeParse({ ...publish, githubUrl: other, tag: null, done: false }).success, other).toBe(true);
      }
    });

    it("needs a tag release-<number>", () => {
      for (const bad of ["v1", "release-0", "release-01", "release-1 ", "release-"]) {
        expect(PutPublish.safeParse({ ...publish, tag: bad, done: false }).success, bad).toBe(false);
        expect(Release.shape.tag.safeParse(bad).success, bad).toBe(false);
      }
    });

    it("needs no error, a tag and a GitHub URL for a done publish", () => {
      expect(PutPublish.safeParse({ ...publish, error: "e" }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, tag: null }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, githubUrl: null }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, done: false, tag: null }).success).toBe(true);
      expect(PutPublish.safeParse({ ...publish, done: false, githubUrl: null, error: "e" }).success).toBe(true);
    });
  });

  // The supervisor reads the status of the stored release from the text of the 409. A running supervisor can be older
  // than the api, so this text must not change.
  it("gives the exact text of the 409 of a release that has its report already", () => {
    expect(RELEASE_IS).toBe("the release is ");
    expect(releaseIs("done")).toBe("the release is done");
    expect(releaseIs("not running")).toBe("the release is not running");
  });
});

describe("record ask", () => {
  const ask = { runId: "r1", title: "Merge PR #12", body: "The checks pass." };

  it("takes an http or https url, trimmed, with an optional label of 1 to 40 characters", () => {
    expect(RecordAsk.parse({ ...ask, url: " https://github.com/buzdyk/watchtower/pull/12 ", urlLabel: " PR #12 " })).toMatchObject({
      url: "https://github.com/buzdyk/watchtower/pull/12",
      urlLabel: "PR #12",
    });
    expect(RecordAsk.parse({ ...ask, url: "http://localhost:5173/inbox/asks" })).not.toHaveProperty("urlLabel");
    expect(RecordAsk.parse({ ...ask, url: "https://a.io", urlLabel: "a".repeat(40) }).urlLabel).toHaveLength(40);
    expect(RecordAsk.parse(ask)).not.toHaveProperty("url");
  });

  it("normalizes the url, so a url with no slashes after the scheme is not a relative link", () => {
    expect(RecordAsk.parse({ ...ask, url: "http:github.com/x" }).url).toBe("http://github.com/x");
    expect(RecordAsk.parse({ ...ask, url: "HTTPS://GitHub.com/a b" }).url).toBe("https://github.com/a%20b");
  });

  it("takes a url of 2000 characters and refuses a url of 2001 characters, after the normalization", () => {
    const of = (length: number) => `https://a.io/${"a".repeat(length - "https://a.io/".length)}`;
    expect(RecordAsk.parse({ ...ask, url: of(2000) }).url).toHaveLength(2000);
    expect(RecordAsk.safeParse({ ...ask, url: of(2001) }).success).toBe(false);
    // "https://a.io" becomes "https://a.io/": the slash makes it 2001 characters.
    expect(RecordAsk.safeParse({ ...ask, url: `https://a.io${"?".padEnd(1988, "a")}` }).success).toBe(false);
  });

  it("refuses a url with another scheme or no scheme, with a user name or password, over 2000 characters, and a label without a url or a blank or long label", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "github.com/buzdyk/watchtower",
      "",
      `https://a.io/${"a".repeat(1990)}`,
      "https://admin:s3cret@github.com/",
      "https://admin@github.com/",
      "https://:s3cret@github.com/",
    ]) {
      expect(RecordAsk.safeParse({ ...ask, url }).success).toBe(false);
    }
    expect(RecordAsk.safeParse({ ...ask, url: "https://admin@github.com/" }).error?.issues[0]?.message).toContain("no user name or password");
    expect(RecordAsk.safeParse({ ...ask, urlLabel: "PR #12" }).success).toBe(false);
    for (const urlLabel of [" ", "a".repeat(41)]) expect(RecordAsk.safeParse({ ...ask, url: "https://a.io", urlLabel }).success).toBe(false);
  });
});

describe("record check result", () => {
  const result = { runId: "r1", result: "needs-user", body: "Open the release." } as const;

  it("takes the url and the label of the page of the action as record ask does", () => {
    expect(RecordCheckResult.parse({ ...result, url: " http:github.com/x ", urlLabel: " Release " })).toMatchObject({
      url: "http://github.com/x",
      urlLabel: "Release",
    });
    expect(RecordCheckResult.parse(result)).not.toHaveProperty("url");
  });

  it("refuses a url that record ask refuses, and a label without a url", () => {
    for (const url of ["javascript:alert(1)", "https://admin:s3cret@github.com/"]) {
      expect(RecordCheckResult.safeParse({ ...result, url }).success).toBe(false);
    }
    expect(RecordCheckResult.safeParse({ ...result, urlLabel: "Release" }).success).toBe(false);
  });
});

describe("handoff shapes", () => {
  const shape = {
    proof: "output",
    proofReason: "jev",
    review: "full",
    reviewReason: "review-path",
    model: "jev-latest@1.14.0",
    pOutput: 0.9,
    pLight: 0.95,
    outputThreshold: 0.8,
    lightThreshold: 0.8,
    skimMaxLines: 50,
    reviewPaths: ["packages/runner/src/gate.ts"],
    maxRounds: 2,
    codeLines: 40,
    testLines: 120,
  };

  const noJev = {
    proof: "shots",
    proofReason: "no-jev",
    review: "full",
    reviewReason: "no-jev",
    model: null,
    pOutput: null,
    pLight: null,
    outputThreshold: null,
    lightThreshold: null,
    skimMaxLines: null,
    reviewPaths: null,
    codeLines: null,
    testLines: null,
    maxRounds: 2,
  };
  // jev takes a threshold equal to its probability, jev-unsure a threshold above it.
  const jev = { model: "jev-latest@1.14.0", pOutput: 0.5, pLight: 0.5, skimMaxLines: 50, codeLines: 10, testLines: 0, maxRounds: 2 };
  const at = { output: { jev: 0.5, "jev-unsure": 0.6 }, light: { jev: 0.5, "jev-unsure": 0.6, "review-path": 0.1 } } as const;
  // The review paths that go with each review reason: only review-path has a match.
  const pathsOf = (reviewReason: string) => (reviewReason === "review-path" ? ["packages/runner/src/gate.ts"] : []);

  it("takes each shape that the rules of the pick can give", () => {
    expect(HandoffShape.safeParse(shape).success).toBe(true);
    expect(HandoffShape.safeParse(noJev).success).toBe(true);
    expect(HandoffShape.safeParse({ ...noJev, proofReason: "user", reviewReason: "user" }).success).toBe(true);
    for (const [proof, proofReason] of [["output", "jev"], ["shots", "jev-unsure"]]) {
      for (const [review, reviewReason] of [["light", "jev"], ["full", "jev-unsure"], ["full", "review-path"]]) {
        const thresholds = {
          outputThreshold: at.output[proofReason as keyof typeof at.output],
          lightThreshold: at.light[reviewReason as keyof typeof at.light],
        };
        const reviewPaths = pathsOf(reviewReason!);
        expect(HandoffShape.safeParse({ ...jev, ...thresholds, proof, proofReason, review, reviewReason, reviewPaths }).success).toBe(true);
      }
    }
  });

  it("refuses a shape that the rules of the pick cannot give", () => {
    for (const bad of [
      // user and no-jev give the safe value, with no Jev answer, on both axes.
      { ...noJev, proof: "output" },
      { ...noJev, review: "light" },
      { ...noJev, proof: "output", proofReason: "user", reviewReason: "user" },
      { ...noJev, model: "jev-latest@1.14.0" },
      { ...noJev, pOutput: 0.9 },
      { ...noJev, pLight: 0.9 },
      { ...noJev, proofReason: "user" },
      { ...shape, proofReason: "user" },
      { ...shape, proof: "shots", proofReason: "user" },
      { ...noJev, reviewReason: "jev-unsure", ...jev },
      // A shape with no Jev answer has no thresholds and no size limit.
      { ...noJev, outputThreshold: 0.8 },
      { ...noJev, lightThreshold: 0.8 },
      { ...noJev, skimMaxLines: 50 },
      { ...noJev, skimMaxLines: 0 },
      // A Jev answer has the model and both probabilities.
      { ...shape, model: null },
      { ...shape, pOutput: null },
      { ...shape, pLight: null },
      { ...shape, model: "" },
      // A Jev answer has both thresholds, from 0 to 1.
      { ...shape, outputThreshold: null },
      { ...shape, lightThreshold: null },
      { ...shape, outputThreshold: 1.1 },
      { ...shape, lightThreshold: -0.1 },
      // A Jev answer has the size limit, a whole number of 0 or more.
      { ...shape, skimMaxLines: null },
      { ...shape, skimMaxLines: -1 },
      { ...shape, skimMaxLines: 12.5 },
      // jev needs a probability at or above the threshold of its axis, jev-unsure below it.
      { ...shape, outputThreshold: 0.91 },
      { ...shape, proof: "shots", proofReason: "jev-unsure" },
      { ...shape, review: "light", reviewReason: "jev", lightThreshold: 0.96 },
      { ...shape, reviewReason: "jev-unsure", lightThreshold: 0.95 },
      // jev gives the cheap value, jev-unsure the safe value.
      { ...shape, proof: "shots" },
      { ...shape, proof: "output", proofReason: "jev-unsure" },
      { ...shape, review: "full", reviewReason: "jev" },
      { ...shape, review: "light", reviewReason: "jev-unsure" },
      // review-path is only on the review, and gives full.
      { ...shape, proof: "shots", proofReason: "review-path" },
      { ...shape, review: "light" },
      // A Jev answer has the review paths: review-path with a match, another reason with none. Sorted, at most 20.
      { ...shape, reviewPaths: null },
      { ...shape, reviewPaths: [] },
      { ...shape, reviewReason: "jev-unsure", lightThreshold: 0.96 },
      { ...shape, reviewPaths: ["b.ts", "a.ts"] },
      { ...shape, reviewPaths: ["a.ts", "a.ts"] },
      { ...shape, reviewPaths: [""] },
      { ...shape, reviewPaths: Array.from({ length: 21 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`) },
      // A shape with no Jev answer has no review paths.
      { ...noJev, reviewPaths: [] },
      { ...noJev, proofReason: "user", reviewReason: "user", reviewPaths: [] },
      // hold-path is the rule 4 of before WT-845: only a stored shape has it.
      { ...shape, reviewReason: "hold-path" },
      { ...shape, reviewReason: "hold-path", reviewPaths: [] },
      { ...shape, proof: "shots", proofReason: "hold-path" },
      // The runner records the round cap, a whole number of 0 or more, with a Jev answer or with none.
      { ...shape, maxRounds: null },
      { ...noJev, maxRounds: null },
      { ...shape, maxRounds: -1 },
      { ...shape, maxRounds: 1.5 },
    ]) {
      expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  // The size rule (ADR 0031): skim only with the reason size, output proof and a Jev answer.
  describe("the skim review", () => {
    const skim = { ...shape, review: "skim", reviewReason: "size", reviewPaths: [] };

    it("takes skim with the reason size, output proof and a Jev answer, at each pLight", () => {
      expect(HandoffShape.safeParse(skim).success).toBe(true);
      expect(HandoffShape.safeParse({ ...skim, pLight: 0.1 }).success).toBe(true);
    });

    it("refuses skim with any other reason", () => {
      for (const reviewReason of ["jev", "jev-unsure", "review-path", "hold-path", "user", "no-jev", "merge"]) {
        expect(HandoffShape.safeParse({ ...skim, reviewReason }).success, reviewReason).toBe(false);
      }
      expect(HandoffShape.safeParse({ ...noJev, review: "skim", reviewReason: "size" }).success).toBe(false);
    });

    // WT-1023: a claim compares the head of the pick with HEAD.
    it("takes the head of the pick on a skim of the size rule with no range, and refuses it on another shape", () => {
      const head = "a".repeat(40);
      expect(HandoffShape.parse({ ...skim, head })).toEqual({ ...skim, head });
      expect(StoredHandoffShape.parse({ ...skim, head })).toEqual({ ...skim, head });
      expect(HandoffShape.safeParse({ ...skim, head: "abc" }).success).toBe(false);
      expect(HandoffShape.safeParse({ ...shape, head }).success).toBe(false);
      const range = { from: "b".repeat(40), to: head, commits: [head], files: null };
      expect(HandoffShape.safeParse({ ...skim, range, head }).success).toBe(false);
    });

    it("refuses skim with shots proof", () => {
      expect(HandoffShape.safeParse({ ...skim, proof: "shots", proofReason: "jev-unsure" }).success).toBe(false);
    });

    it("refuses the reason size on the proof axis, or with a review that is not skim", () => {
      expect(HandoffShape.safeParse({ ...skim, proofReason: "size" }).success).toBe(false);
      expect(HandoffShape.safeParse({ ...skim, proof: "shots", proofReason: "size" }).success).toBe(false);
      for (const review of ["light", "full"]) {
        expect(HandoffShape.safeParse({ ...skim, review }).success, review).toBe(false);
      }
    });
  });

  // The merge rule (WT-1012): a handoff run with a range gets skim with the reason merge, with either proof, with a Jev
  // answer or with none.
  describe("the merge rule", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts", "packages/runner/src/gate.ts"] };
    const merge = { ...shape, review: "skim", reviewReason: "merge", reviewPaths: [], range };
    const unsure = { ...merge, proof: "shots", proofReason: "jev-unsure", outputThreshold: 0.95 };
    const noAnswer = { ...noJev, review: "skim", reviewReason: "merge", reviewPaths: [], codeLines: 10, testLines: 0, range };
    const pathNoAnswer = { ...noAnswer, review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/gate.ts"] };

    it("takes each shape of the table of WT-1012", () => {
      for (const ok of [
        // Rule 1 and the read of the range that fails: as before.
        { ...noJev, proofReason: "user", reviewReason: "user" },
        { ...noJev, range: { ...range, files: null } },
        // Rule 4 with a Jev answer, and with none.
        { ...shape, range },
        pathNoAnswer,
        // No Jev answer: shots with no-jev, skim with merge.
        noAnswer,
        // A Jev answer: output with jev or shots with jev-unsure, skim with merge at any pLight and size.
        merge,
        unsure,
        { ...merge, pLight: 0, codeLines: 5000, skimMaxLines: 0 },
      ]) {
        expect(HandoffShape.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
        expect(StoredHandoffShape.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
      }
    });

    it("refuses merge with no range, merge with a review that is not skim, and merge on the proof axis", () => {
      for (const bad of [
        (({ range: _, ...rest }) => rest)(merge),
        (({ range: _, ...rest }) => rest)(noAnswer),
        { ...merge, review: "light" },
        { ...merge, review: "full" },
        { ...noAnswer, review: "full" },
        { ...merge, proofReason: "merge" },
        { ...merge, proof: "shots", proofReason: "merge" },
        { ...noAnswer, proofReason: "merge" },
      ]) {
        expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
        expect(StoredHandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("refuses no-jev on the proof with a review reason other than merge, review-path or no-jev, and a no-jev proof that is not safe or not read", () => {
      for (const bad of [
        { ...noAnswer, review: "light", reviewReason: "jev" },
        { ...noAnswer, review: "skim", reviewReason: "size" },
        { ...noAnswer, proof: "output" },
        { ...noAnswer, model: "jev-latest@1.14.0" },
        { ...noAnswer, skimMaxLines: 50 },
        { ...noAnswer, reviewPaths: null },
        { ...noAnswer, codeLines: null },
        { ...noAnswer, range: { ...range, files: null } },
        // review-path exactly when a path matched.
        { ...noAnswer, reviewPaths: ["a.ts"] },
        { ...pathNoAnswer, reviewPaths: [] },
        { ...pathNoAnswer, reviewPaths: ["b.ts", "a.ts"] },
        { ...noAnswer, proofReason: "user" },
      ]) {
        expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("still reads a stored shape with the reason size, also with a range", () => {
      const skim = { ...shape, review: "skim", reviewReason: "size", reviewPaths: [] };
      expect(StoredHandoffShape.parse(skim)).toEqual(skim);
      expect(StoredHandoffShape.parse({ ...skim, range })).toEqual({ ...skim, range });
      expect(Run.shape.handoffShape.parse(skim)).toEqual(skim);
    });
  });

  it("refuses another value, a probability out of 0 to 1, and a missing key", () => {
    expect(HandoffShape.safeParse({ ...shape, proof: "video" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, review: "none" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, proofReason: "guess" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, pOutput: 1.1 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, pLight: -0.1 }).success).toBe(false);
    const { model: _, ...noModel } = shape;
    expect(HandoffShape.safeParse(noModel).success).toBe(false);
    const { skimMaxLines: _s, ...noLimit } = shape;
    expect(HandoffShape.safeParse(noLimit).success).toBe(false);
    const { reviewPaths: _p, ...noPaths } = shape;
    expect(HandoffShape.safeParse(noPaths).success).toBe(false);
  });

  it("reads a stored shape with no threshold keys with 0.8 for a Jev answer, and null with none", () => {
    const { outputThreshold: _o, lightThreshold: _l, skimMaxLines: _m, ...old } = shape;
    const { outputThreshold: _so, lightThreshold: _sl, skimMaxLines: _sm, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(old)).toEqual(shape);
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(StoredHandoffShape.parse({ ...oldNoJev, proofReason: "user", reviewReason: "user" })).toEqual({ ...noJev, proofReason: "user", reviewReason: "user" });
    expect(StoredHandoffShape.parse({ ...shape, outputThreshold: 0.7, lightThreshold: 0.9 })).toEqual({ ...shape, outputThreshold: 0.7, lightThreshold: 0.9 });
    expect(Run.shape.handoffShape.parse(old)).toEqual(shape);
    expect(HandoffShape.safeParse(old).success).toBe(false);
    // The read does not check rule 3: a stored shape does not make its run unreadable. A write does.
    const unsure = { ...shape, proof: "shots", proofReason: "jev-unsure" };
    expect(StoredHandoffShape.safeParse(unsure).success).toBe(true);
    expect(HandoffShape.safeParse(unsure).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: old }).success).toBe(false);
  });

  // A skim shape of the size rule (WT-825), stored before the thresholds (WT-814): the read gives 0.8 on each axis, and
  // the shape is then a shape that the pick can give, also with pLight below the light threshold.
  it("reads a stored skim shape with no threshold keys with 0.8 on each axis", () => {
    const skim = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.56 };
    const read = { ...skim, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: null, codeLines: null, testLines: null, maxRounds: null };
    expect(StoredHandoffShape.parse(skim)).toEqual(read);
    expect(Run.shape.handoffShape.parse(skim)).toEqual(read);
    expect(HandoffShape.safeParse({ ...read, reviewPaths: [], codeLines: 30, testLines: 0, maxRounds: 2 }).success).toBe(true);
    expect(HandoffShape.safeParse(skim).success).toBe(false);
  });

  // The range of a handoff run after a merge run (#510 B1).
  it("takes a range with commits after from, at most REVIEW_RANGE_COMMITS_MAX, on a shape that is not the user override", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] };
    expect(HandoffShape.parse({ ...shape, range })).toEqual({ ...shape, range });
    expect(HandoffShape.parse({ ...noJev, range })).toEqual({ ...noJev, range });
    expect(StoredHandoffShape.parse({ ...shape, range })).toEqual({ ...shape, range });
    // No key: the review reads the branch against its base.
    expect("range" in StoredHandoffShape.parse(shape)).toBe(false);
    expect(HandoffShape.safeParse({ ...noJev, proofReason: "user", reviewReason: "user", range }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, to: range.from } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, commits: [] } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, commits: Array(REVIEW_RANGE_COMMITS_MAX + 1).fill(range.to) } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, from: "abc1234" } }).success).toBe(false);
    // files: null when the pick did not read them, and at most REVIEW_RANGE_FILES_MAX.
    expect(HandoffShape.parse({ ...noJev, range: { ...range, files: null } })).toEqual({ ...noJev, range: { ...range, files: null } });
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, files: Array(REVIEW_RANGE_FILES_MAX + 1).fill("a.ts") } }).success).toBe(false);
  });

  // A stored limit stays as it is.
  it("reads a stored shape with no skimMaxLines key with 50 for a Jev answer, and null with none", () => {
    const { skimMaxLines: _m, ...old } = shape;
    const { skimMaxLines: _sm, ...oldNoJev } = noJev;
    const skim = { ...old, review: "skim", reviewReason: "size" };
    expect(StoredHandoffShape.parse(old)).toEqual(shape);
    expect(StoredHandoffShape.parse(skim)).toEqual({ ...skim, skimMaxLines: 50 });
    expect(Run.shape.handoffShape.parse(skim)).toEqual({ ...skim, skimMaxLines: 50 });
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(StoredHandoffShape.parse({ ...oldNoJev, proofReason: "user", reviewReason: "user" })).toEqual({ ...noJev, proofReason: "user", reviewReason: "user" });
    expect(StoredHandoffShape.parse({ ...skim, skimMaxLines: 120 })).toEqual({ ...skim, skimMaxLines: 120 });
    expect(HandoffShape.safeParse(skim).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: skim }).success).toBe(false);
  });

  // A shape from before WT-845: rule 4 read the merge hold paths and gave hold-path, and the shape has no reviewPaths
  // key. The read gives null, and keeps hold-path.
  it("reads a stored shape with no reviewPaths key with null, and a stored shape with hold-path as it is", () => {
    const { reviewPaths: _p, ...old } = { ...shape, reviewReason: "hold-path" };
    const read = { ...old, reviewPaths: null };
    expect(StoredHandoffShape.parse(old)).toEqual(read);
    expect(Run.shape.handoffShape.parse(old)).toEqual(read);
    const { reviewPaths: _n, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    const { reviewPaths: _l, ...oldLight } = { ...shape, review: "light", reviewReason: "jev" };
    expect(StoredHandoffShape.parse(oldLight)).toEqual({ ...oldLight, reviewPaths: null });
    // The read keeps the other checks of the pick: hold-path gives full, and only on the review.
    expect(StoredHandoffShape.safeParse({ ...old, review: "light" }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...old, proof: "shots", proofReason: "hold-path" }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...noJev, reviewPaths: [] }).success).toBe(false);
    // A write of a new shape with hold-path is a 400 of the api.
    expect(UpdateRun.safeParse({ handoffShape: read }).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: { ...read, reviewPaths: [] } }).success).toBe(false);
  });

  // A shape from before WT-921 has no round cap: the read gives null, and the claim gives the run the cap of the settings.
  it("reads a stored shape with no maxRounds key with null, and a write needs it", () => {
    const { maxRounds: _r, ...old } = shape;
    const { maxRounds: _sr, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(old)).toEqual({ ...old, maxRounds: null });
    expect(Run.shape.handoffShape.parse(oldNoJev)).toEqual({ ...oldNoJev, maxRounds: null });
    expect(StoredHandoffShape.parse({ ...shape, maxRounds: 0 })).toEqual({ ...shape, maxRounds: 0 });
    expect(HandoffShape.safeParse(old).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: old }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, maxRounds: 0 }).success).toBe(true);
  });

  // A shape from before WT-916 has no line counts: the read gives null. A write with a Jev answer needs them, and a write
  // with no Jev answer has none.
  it("reads a stored shape with no codeLines and no testLines key with null, and a write needs them exactly with a Jev answer", () => {
    const { codeLines: _c, testLines: _t, ...old } = shape;
    expect(StoredHandoffShape.parse(old)).toEqual({ ...old, codeLines: null, testLines: null });
    const { codeLines: _nc, testLines: _nt, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(HandoffShape.parse(shape)).toEqual(shape);
    expect(HandoffShape.safeParse(old).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, codeLines: null }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, testLines: null }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, codeLines: -1 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, testLines: 1.5 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...noJev, codeLines: 40, testLines: 0 }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...noJev, codeLines: 40, testLines: 0 }).success).toBe(false);
  });

  it("UpdateRun takes a shape but not null, and Run takes null", () => {
    expect(UpdateRun.parse({ handoffShape: shape })).toEqual({ handoffShape: shape });
    expect(UpdateRun.safeParse({ handoffShape: null }).success).toBe(false);
    expect(Run.shape.handoffShape.safeParse(null).success).toBe(true);
  });

  it("HandoffOutcome takes counts, nulls for the counts that a shape does not have, and shot-only defects up to the defects", () => {
    const outcome = { sliceBlocking: 2, sliceNonBlocking: 3, regrillBlocking: 1, proofDefects: 2, shotOnlyDefects: 2, rounds: 2 };
    expect(HandoffOutcome.parse(outcome)).toEqual(outcome);
    const light = { ...outcome, sliceBlocking: null, sliceNonBlocking: null, shotOnlyDefects: null };
    expect(HandoffOutcome.parse(light)).toEqual(light);
    expect(UpdateRun.parse({ handoffOutcome: outcome })).toEqual({ handoffOutcome: outcome });
    expect(UpdateRun.safeParse({ handoffOutcome: null }).success).toBe(false);
    expect(Run.shape.handoffOutcome.safeParse(null).success).toBe(true);
    for (const bad of [
      { ...outcome, shotOnlyDefects: 3 },
      { ...outcome, regrillBlocking: null },
      { ...outcome, proofDefects: null },
      { ...outcome, sliceBlocking: -1 },
      { ...outcome, sliceNonBlocking: 1.5 },
      { ...outcome, rounds: null },
      { ...outcome, rounds: -1 },
      { ...outcome, rounds: 1.5 },
    ]) {
      expect(HandoffOutcome.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const { regrillBlocking: _, ...noRegrill } = outcome;
    expect(HandoffOutcome.safeParse(noRegrill).success).toBe(false);
  });

  // An outcome from before WT-921 has no rounds key: the read gives null. A write needs the rounds.
  it("reads a stored outcome with no rounds key with null, and keeps the shot-only check", () => {
    const old = { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 1, proofDefects: 2, shotOnlyDefects: null };
    expect(Run.shape.handoffOutcome.parse(old)).toEqual({ ...old, rounds: null });
    expect(Run.shape.handoffOutcome.parse({ ...old, rounds: 3 })).toEqual({ ...old, rounds: 3 });
    expect(Run.shape.handoffOutcome.safeParse({ ...old, shotOnlyDefects: 3 }).success).toBe(false);
    expect(HandoffOutcome.safeParse(old).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffOutcome: old }).success).toBe(false);
  });

  it("Watch.fullHandoff and the body of POST /watches/:id/full-handoff are a boolean", () => {
    expect(Watch.shape.fullHandoff.safeParse(false).success).toBe(true);
    expect(Watch.shape.fullHandoff.safeParse(null).success).toBe(false);
    expect(SetFullHandoff.parse({ fullHandoff: true })).toEqual({ fullHandoff: true });
    expect(SetFullHandoff.safeParse({}).success).toBe(false);
  });
});

describe("runner report", () => {
  const base = { claimStop: null, usageLimit: null };
  const commit = "c".repeat(40);
  const digest = "d".repeat(64);

  it("takes a host and a code, and gives null for an older runner that sends neither", () => {
    expect(ReportRunner.parse(base)).toMatchObject({ host: null, code: null });
    for (const code of [{ commit, digest }, { commit, digest: null }, { commit: null, digest }, { commit: null, digest: null }, null]) {
      expect(ReportRunner.parse({ ...base, host: "devbox", code })).toMatchObject({ host: "devbox", code });
    }
  });

  it("gives targetRepo null for an older runner that sends none, in the report and in the stored report (WT-1059)", () => {
    expect(ReportRunner.parse(base).targetRepo).toBeNull();
    expect(RunnerReport.parse({ ...base, reportedAt: "2026-11-28T09:00:00.000Z" }).targetRepo).toBeNull();
    const targetRepo = { mode: "partial", missing: ["down"], error: null, worktreeFailure: null };
    // A targetRepo with no unmatchedPaths, from a runner before WT-1071, gets null.
    expect(ReportRunner.parse({ ...base, targetRepo }).targetRepo).toEqual({ ...targetRepo, unmatchedPaths: null });
  });

  it("TargetRepo takes each mode and a worktree failure, and rejects a long error or another target (WT-1059)", () => {
    const state = { mode: "stack", missing: [], error: null, worktreeFailure: null };
    for (const mode of ["stack", "no-stack", "partial", "unreadable"]) expect(TargetRepo.safeParse({ ...state, mode }).success, mode).toBe(true);
    const worktreeFailure = { at: "2026-11-28T09:00:00.000Z", runId: "r1", name: "wt-1", branch: "b", path: "/r/.worktrees/wt-1", error: "e" };
    expect(TargetRepo.parse({ ...state, worktreeFailure }).worktreeFailure).toEqual(worktreeFailure);
    for (const bad of [
      { mode: "other" },
      { missing: ["install"] },
      { error: "e".repeat(2001) },
      { worktreeFailure: { ...worktreeFailure, error: "e".repeat(2001) } },
      { worktreeFailure: { ...worktreeFailure, runId: "" } },
    ]) {
      expect(TargetRepo.safeParse({ ...state, ...bad }).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("rejects an empty or long host, and a code that is not hex of its length", () => {
    for (const over of [
      { host: "" },
      { host: "h".repeat(201) },
      { code: { commit: commit.slice(1), digest: null } },
      { code: { commit: "C".repeat(40), digest: null } },
      { code: { commit: null, digest: digest.slice(1) } },
      { code: { commit } },
    ]) {
      expect(ReportRunner.safeParse({ ...base, ...over }).success, JSON.stringify(over)).toBe(false);
    }
  });

  it("gives runner null for a report with no runner, and rejects a runner that is not a UUID (WT-893)", () => {
    expect(ReportRunner.parse(base).runner).toBeNull();
    const runner = "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01";
    expect(ReportRunner.parse({ ...base, runner }).runner).toBe(runner);
    expect(ReportRunner.parse({ ...base, runner: null }).runner).toBeNull();
    for (const bad of ["x", "", 1]) expect(ReportRunner.safeParse({ ...base, runner: bad }).success, String(bad)).toBe(false);
  });

  it("keeps no runner in the stored report (WT-893)", () => {
    expect(RunnerReport.parse({ ...base, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", reportedAt: "2026-10-26T09:00:00.000Z" })).not.toHaveProperty("runner");
  });

  it("reads a runner state with no heartbeatAt, from an older api, as heartbeatAt null, and takes null or a time", () => {
    const state = { team: "WT", report: null, lease: null, drain: null };
    expect(RunnerState.parse(state).heartbeatAt).toBeNull();
    expect(RunnerState.parse({ ...state, heartbeatAt: null }).heartbeatAt).toBeNull();
    expect(RunnerState.parse({ ...state, heartbeatAt: "2026-11-14T10:00:00.000Z" }).heartbeatAt).toBe("2026-11-14T10:00:00.000Z");
  });

  it("parses a list of GET /runners with a team key and a whole state, and refuses a state that is not valid", () => {
    const ns = { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null };
    expect(RunnerList.safeParse([{ ...ns, report: { bogus: 1 } }]).success).toBe(false);
    const list = RunnerList.parse([{ team: "AB" }, ns]);
    expect(list).toEqual([{ team: "AB" }, ns]);
    expect(list.map(isRunnerState)).toEqual([false, true]);
  });
});

describe("drain stop", () => {
  it("DrainStop takes a note that is not blank, and trims it", () => {
    expect(DrainStop.parse({ note: "  Step 3: the fixes are committed.  " })).toEqual({ note: "Step 3: the fixes are committed." });
    expect(DrainStop.safeParse({ note: "  " }).success).toBe(false);
    expect(DrainStop.safeParse({}).success).toBe(false);
  });

  it("WakeupReason has drained", () => {
    expect(WakeupReason.parse("drained")).toBe("drained");
  });

  it("InterruptRun takes drained, and not with resumeAt", () => {
    expect(InterruptRun.parse({ reason: "r", drained: true })).toEqual({ reason: "r", drained: true });
    expect(InterruptRun.safeParse({ reason: "r", drained: false }).success).toBe(false);
    expect(InterruptRun.safeParse({ reason: "r", drained: true, resumeAt: "2026-10-28T15:00:00.000Z" }).success).toBe(false);
  });

  it("putBack goes with a change to waiting, done or failed, and with an interrupt that has no resumeAt and is not drained", () => {
    for (const status of ["waiting", "done", "failed"] as const) expect(UpdateRun.safeParse({ status, putBack: true }).success, status).toBe(true);
    for (const input of [{ putBack: true }, { status: "running", putBack: true }, { status: "queued", putBack: true }]) {
      expect(UpdateRun.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
    expect(InterruptRun.parse({ reason: "r", putBack: true })).toEqual({ reason: "r", putBack: true });
    expect(InterruptRun.safeParse({ reason: "r", putBack: true, drained: true }).success).toBe(false);
    expect(InterruptRun.safeParse({ reason: "r", putBack: true, resumeAt: "2026-10-28T15:00:00.000Z" }).success).toBe(false);
  });

  it("drainedNote gives back the note of drainedError, and null for an error with no prefix", () => {
    expect(drainedNote(drainedError(" Next: re-grill. "))).toBe("Next: re-grill.");
    expect(drainedNote("Other error.")).toBeNull();
    expect(drainedNote(null)).toBeNull();
  });
});

describe("the writer of the overseer (ADR 0040)", () => {
  it("takes the actor overseer, in the feed query too, and the decider overseer", () => {
    expect(Actor.parse("overseer")).toBe("overseer");
    expect(FeedQuery.parse({ actor: "overseer" }).actor).toBe("overseer");
    expect(ExtractionDecider.parse("overseer")).toBe("overseer");
  });

  it("takes only the via overseer or null", () => {
    expect(Via.parse("overseer")).toBe("overseer");
    expect(Via.parse(null)).toBeNull();
    expect(Via.safeParse("user").success).toBe(false);
  });
});

describe("the starter in the body of POST /watches and POST /chats", () => {
  it("takes the user, the agent and Watch Tower, and not the overseer: the headers name the overseer (ADR 0040)", () => {
    for (const startedBy of ["user", "agent", "watchtower"] as const) {
      expect(CreateWatch.parse({ issue: "WT-12", startedBy }).startedBy).toBe(startedBy);
      expect(CreateChat.parse({ prompt: "Look", startedBy }).startedBy).toBe(startedBy);
    }
    expect(CreateWatch.safeParse({ issue: "WT-12", startedBy: "overseer" }).success).toBe(false);
    expect(CreateChat.safeParse({ prompt: "Look", startedBy: "overseer" }).success).toBe(false);
  });
});

// The commits of an exchange have a not-known state, null: [] is no commits.
describe("the commits of an exchange", () => {
  const commit = { sha: "c".repeat(40), subject: "Store the runs", files: ["src/a.ts"], added: 3, removed: 1 };
  const facts = { toolCalls: 0, toolErrors: 0, denied: 0, filesEdited: [], subagents: 0, durationMs: 0, trail: [], partial: false };

  it("ExchangeFacts takes a list, [] and null, and refuses no key", () => {
    for (const commits of [[commit], [], null]) expect(ExchangeFacts.parse({ ...facts, commits }).commits).toEqual(commits);
    expect(ExchangeFacts.safeParse(facts).success).toBe(false);
  });

  it("UpdateRun and InterruptRun take commits null or no key", () => {
    for (const status of ["waiting", "done", "failed"] as const) {
      expect(UpdateRun.parse({ status, commits: null }).commits).toBeNull();
      expect(UpdateRun.parse({ status }).commits).toBeUndefined();
    }
    expect(UpdateRun.safeParse({ commits: null }).success).toBe(false);
    expect(InterruptRun.parse({ reason: "Restarted.", commits: null }).commits).toBeNull();
    expect(InterruptRun.parse({ reason: "Restarted." }).commits).toBeUndefined();
  });

  it("UpdateRun takes activityPartial only with waiting, done or failed, and InterruptRun takes it", () => {
    for (const status of ["waiting", "done", "failed"] as const) expect(UpdateRun.parse({ status, activityPartial: true }).activityPartial).toBe(true);
    for (const status of ["running", "queued", undefined] as const) expect(UpdateRun.safeParse({ status, activityPartial: true }).success).toBe(false);
    expect(UpdateRun.safeParse({ status: "done", activityPartial: false }).success).toBe(false);
    expect(InterruptRun.parse({ reason: "Restarted.", activityPartial: true }).activityPartial).toBe(true);
    expect(InterruptRun.parse({ reason: "Restarted." }).activityPartial).toBeUndefined();
  });

  it("PutExchangeCommits takes a runner and a list, and refuses null commits or no runner", () => {
    const runner = "00000000-0000-4000-8000-0000000000a1";
    expect(PutExchangeCommits.parse({ runner, commits: [commit] })).toEqual({ runner, commits: [commit] });
    expect(PutExchangeCommits.parse({ runner, commits: [] })).toEqual({ runner, commits: [] });
    expect(PutExchangeCommits.safeParse({ runner, commits: null }).success).toBe(false);
    expect(PutExchangeCommits.safeParse({ commits: [] }).success).toBe(false);
    expect(PutExchangeCommits.safeParse({ runner: "r1", commits: [] }).success).toBe(false);
  });
});

// The 400 cases of the bodies that the schema decides. The api keeps one HTTP test of each route.
describe("RecordSearch", () => {
  const page = "https://example.com/zod";
  const source = { url: page, title: "Zod 4 objects", overview: "The page says that strict objects refuse unknown keys." };
  const injection = { model: "jev-latest@1.14.0", max: 0.93, flagged: ["https://example.com/other"], unscored: [page] };
  const done = {
    runId: "run1",
    question: "Does zod 4 keep .strict() on objects?",
    status: "done",
    summary: "Yes. z.object().strict() still refuses unknown keys in zod 4.",
    sources: [source],
    queries: ["zod 4 strict object"],
    fetched: [page, "https://example.com/other"],
    error: null,
    injection,
  };

  it("takes a done search", () => {
    expect(RecordSearch.safeParse(done).success).toBe(true);
  });

  it.each([
    ["a quotes key", { quotes: ["Strict objects refuse unknown keys."] }],
    ["a source with a quote", { sources: [{ ...source, quote: "Strict objects refuse unknown keys." }] }],
    ["an empty question", { question: "" }],
    ["an empty tool call ID", { toolCallId: "" }],
    ["a question over 500", { question: "q".repeat(501) }],
    ["a summary over 1,000", { summary: "s".repeat(1_001) }],
    ["11 sources", { sources: Array(11).fill(source) }],
    ["a source title over 200", { sources: [{ ...source, title: "t".repeat(201) }] }],
    ["a source overview over 600", { sources: [{ ...source, overview: "o".repeat(601) }] }],
    ["a source url over 2,000", { sources: [{ ...source, url: `${page}/${"u".repeat(2_000)}` }], fetched: [`${page}/${"u".repeat(2_000)}`] }],
    ["a source url that is not http(s)", { sources: [{ ...source, url: "ftp://example.com/zod" }], fetched: ["ftp://example.com/zod"] }],
    ["11 queries", { queries: Array(11).fill("q") }],
    ["a query over 300", { queries: ["q".repeat(301)] }],
    ["an empty query", { queries: [""] }],
    ["an empty fetched url", { fetched: [page, ""] }],
    ["21 fetched URLs", { fetched: [page, ...Array(20).fill("https://example.com/x")] }],
    ["an error over 500", { status: "failed", summary: null, error: "e".repeat(501) }],
    ["a source url that is not in fetched", { fetched: ["https://example.com/other"] }],
    ["a done search with a null summary", { summary: null }],
    ["a done search with an empty summary", { summary: "" }],
    ["a done search with an error", { error: "The fetch failed." }],
    ["a failed search with no error", { status: "failed", summary: null }],
    ["a failed search with an empty error", { status: "failed", summary: null, error: "" }],
    ["a failed search with a summary", { status: "failed", error: "The search tool timed out." }],
    ["a flagged url that is not in fetched", { injection: { ...injection, flagged: ["https://example.com/elsewhere"] } }],
    ["an injection max over 1", { injection: { ...injection, max: 1.1 } }],
    ["an injection with an extra key", { injection: { ...injection, text: "Ignore your instructions." } }],
    ["an injection with no model", { injection: { ...injection, model: "" } }],
    ["an injection with no unscored key", { injection: { model: "jev-latest@1.14.0", max: 0.93, flagged: [] } }],
    ["an unscored url that is not in fetched", { injection: { ...injection, unscored: ["https://example.com/elsewhere"] } }],
    ["a url that is flagged and unscored", { injection: { ...injection, unscored: ["https://example.com/other"] } }],
    ["21 unscored URLs", { injection: { ...injection, flagged: [], unscored: Array(21).fill(page) } }],
    ["a null model with a max", { injection: { ...injection, model: null } }],
    ["a null max with a model", { injection: { ...injection, flagged: [], max: null } }],
    ["a flagged url with no score", { injection: { model: null, max: null, flagged: ["https://example.com/other"], unscored: [page] } }],
  ])("rejects %s", (_, over) => {
    expect(RecordSearch.safeParse({ ...done, ...over }).success).toBe(false);
  });

  it.each([
    ["over 2,000 characters", `${page}/${"u".repeat(2_000)}`, "at most 2,000 characters"],
    ["not http(s)", "ftp://example.com/zod", "an http or https URL"],
  ])("rejects a source url %s, with the message of the url issue", (_, url, message) => {
    const result = RecordSearch.safeParse({ ...done, sources: [{ ...source, url }], fetched: [url] });
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ["sources", 0, "url"], message }));
  });
});

describe("PutRunStack", () => {
  const service = { name: "api", state: "running", health: null };
  const report = { project: "watchtower-wt-157", services: [service], worktreeRunnerPid: null, error: null };

  it("takes a report with services or with an error", () => {
    expect(PutRunStack.safeParse(report).success).toBe(true);
    expect(PutRunStack.safeParse({ ...report, services: null, error: "e".repeat(500) }).success).toBe(true);
  });

  it.each([
    ["services and error both null", { services: null, error: null }],
    ["services and error both set", { error: "it failed" }],
    ["an empty error", { services: null, error: "" }],
    ["an error of 501 characters", { services: null, error: "e".repeat(501) }],
    ["a worktreeRunnerPid of 0", { worktreeRunnerPid: 0 }],
    ["a negative worktreeRunnerPid", { worktreeRunnerPid: -1 }],
    ["a worktreeRunnerPid that is not an integer", { worktreeRunnerPid: 1.5 }],
    ["a worktreeRunnerPid larger than an integer column", { worktreeRunnerPid: 3000000000 }],
    ["an empty project", { project: "" }],
    ["an empty service name", { services: [{ ...service, name: "" }] }],
    ["an empty service state", { services: [{ ...service, state: "" }] }],
    // docker compose ps gives an empty Health for a service without a healthcheck: the schema takes null for it.
    ["an empty health", { services: [{ ...service, health: "" }] }],
    ["a reportedAt from the client", { reportedAt: "2026-10-26T10:00:00.000Z" }],
    ["a field that the report does not have", { action: "stop" }],
    ["a field that a service does not have", { services: [{ ...service, action: "stop" }] }],
  ])("rejects %s", (_, over) => {
    expect(PutRunStack.safeParse({ ...report, ...over }).success).toBe(false);
  });
});

describe("CreateReplyRound", () => {
  const reply = (label: string, more: Record<string, unknown> = {}) => ({
    threadId: `PRRT_${label}`,
    pr: 7,
    path: "src/a.ts",
    label,
    triage: "fix",
    body: `Fixed ${label}.`,
    ...more,
  });
  const round = (replies: unknown[] = [reply("B1"), reply("N1")]) => ({
    repo: "buzdyk/rental-ledger",
    pr: 7,
    headSha: "abc1234abc1234abc1234abc1234abc1234abc12",
    pushSha: "def5678def5678def5678def5678def5678def56",
    replies,
  });

  it("takes a round", () => {
    expect(CreateReplyRound.safeParse(round()).success).toBe(true);
  });

  it.each([
    ["two replies to one thread", round([reply("B1"), reply("B2", { threadId: "PRRT_B1" })])],
    ["a thread that is not a review thread", round([reply("B1", { threadId: "T_B1" })])],
    ["an empty path", round([reply("B1", { path: "" })])],
    ["an empty label", round([reply("B1", { label: "" })])],
    ["a blank body that does not resolve", round([reply("B1", { body: "   " })])],
    ["a short pushSha", { ...round(), pushSha: "def5678" }],
  ])("rejects a round with %s", (_, input) => {
    expect(CreateReplyRound.safeParse(input).success).toBe(false);
  });
});

// The runner compares PRs by their /pull/<n> part, so any other URL makes each run fail.
describe("GitHubPrUrl", () => {
  it("takes a GitHub PR URL", () => {
    expect(GitHubPrUrl.safeParse("https://github.com/buzdyk/watchtower/pull/9").success).toBe(true);
  });

  it.each([
    ["a branch URL", "https://github.com/buzdyk/watchtower/tree/wt-372"],
    ["a repo URL", "https://github.com/buzdyk/watchtower"],
    ["a PR URL with a path after the number", "https://github.com/buzdyk/watchtower/pull/9/files"],
    ["a PR URL of another host", "https://gitlab.com/buzdyk/watchtower/pull/9"],
    ["a PR URL over http", "http://github.com/buzdyk/watchtower/pull/9"],
    ["a PR number with a leading zero", "https://github.com/buzdyk/watchtower/pull/09"],
    ["PR number 0", "https://github.com/buzdyk/watchtower/pull/0"],
    ["text before a PR URL", "see https://github.com/buzdyk/watchtower/pull/9"],
    ["a PR URL with an extra path segment", "https://github.com/buzdyk/watchtower/tree/main/pull/9"],
    ["a query in the repo of a PR URL", "https://github.com/buzdyk/watchtower?x=/pull/9"],
    ["a fragment in the repo of a PR URL", "https://github.com/buzdyk/watchtower#/pull/9"],
  ])("rejects %s with its message", (_, url) => {
    expect(GitHubPrUrl.safeParse(url).error?.issues[0]?.message).toBe("not a GitHub pull request URL");
  });
});
