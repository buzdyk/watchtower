import { ApiRequestError, Finding, Review } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { prTitle } from "../src/issue-tools.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { createToolset, LIST_REVIEWS_CHARS } from "../src/tools.ts";
import { BEFORE_RUN, draft, extraction, fakeClient, fakeGitHub, fakeLinear, linearComment, question, RUN_CREATED_AT, RUNNER_ID, watchWithRuns } from "./fakes.ts";

function setup() {
  const { fake, client } = fakeClient();
  // A handoff run: only it has the reviewer tools.
  const toolset = createToolset({ client, runId: "run1", issue: "WT-12", kind: "handoff" });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  return { fake, toolset, call };
}

const ask = {
  question: "SQLite or Postgres?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  recommendation: "a",
  context: "The store is small.",
};

describe("watchtower tools", () => {
  it("does not expose the fields the runner supplies", () => {
    const { toolset } = setup();
    const shape = (name: string) => Object.keys(toolset.tools.find((t) => t.name === name)!.inputSchema);
    expect(shape("ask_question")).not.toContain("runId");
    expect(shape("ask_question")).not.toContain("issue");
    expect(shape("open_review")).not.toContain("reviewerRunId");
    expect(shape("answer_finding")).not.toContain("authorRunId");
    expect(shape("resolve_finding")).toEqual(["findingId", "verdict", "body"]);
    expect(shape("close_review")).toEqual(["reviewId", "coversSha"]);
  });

  it("record_extraction records an unfiled extraction with the runner's run ID", async () => {
    const { fake, toolset, call } = setup();
    expect(Object.keys(toolset.tools.find((t) => t.name === "record_extraction")!.inputSchema)).toEqual([
      "title",
      "body",
      "team",
    ]);
    const res = await call("record_extraction", {
      title: "Retry the Linear sync",
      body: "It stops after one error.",
      team: "WT",
      runId: "evil",
    });
    expect(res.isError).toBeUndefined();
    expect(fake.extractions.record).toHaveBeenCalledWith({
      runId: "run1",
      title: "Retry the Linear sync",
      body: "It stops after one error.",
      team: "WT",
    });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ extractionId: "e1", status: "recorded" });
  });

  it("record_ask records an open ask with the run ID and the tool call ID of the runner, and the run does not pause", async () => {
    const { fake, toolset } = setup();
    const recordAsk = toolset.tools.find((t) => t.name === "record_ask")!;
    expect(Object.keys(recordAsk.inputSchema)).toEqual(["title", "body", "url", "urlLabel"]);
    const res = await recordAsk.handler(
      { title: "Merge PR #12", body: "The checks pass.", runId: "evil", toolCallId: "evil" },
      { _meta: { "claudecode/toolUseId": "toolu_7" } },
    );
    expect(res.isError).toBeUndefined();
    expect(fake.asks.record).toHaveBeenCalledWith({ runId: "run1", title: "Merge PR #12", body: "The checks pass.", toolCallId: "toolu_7" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ askId: "k1", status: "recorded" });
    expect(toolset.asked()).toBe(false);
  });

  it("record_ask sends the url and the label of the action", async () => {
    const { fake, call } = setup();
    const res = await call("record_ask", { title: "Merge PR #12", body: "The checks pass.", url: "https://github.com/buzdyk/watchtower/pull/12", urlLabel: "PR #12" });
    expect(res.isError).toBeUndefined();
    expect(fake.asks.record).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Merge PR #12", url: "https://github.com/buzdyk/watchtower/pull/12", urlLabel: "PR #12" }),
    );
  });

  it("record_ask sends the normalized url", async () => {
    const { fake, call } = setup();
    const res = await call("record_ask", { title: "Merge PR #12", body: "The checks pass.", url: "http:github.com/x" });
    expect(res.isError).toBeUndefined();
    expect(fake.asks.record).toHaveBeenCalledWith(expect.objectContaining({ url: "http://github.com/x" }));
  });

  it("record_ask refuses a javascript: url, a url with a password and a label without a url, without a request", async () => {
    const { fake, call } = setup();
    for (const args of [
      { title: "Merge PR #12", body: "The checks pass.", url: "javascript:alert(1)", urlLabel: "PR #12" },
      { title: "Merge PR #12", body: "The checks pass.", url: "https://admin:s3cret@github.com/" },
      { title: "Merge PR #12", body: "The checks pass.", urlLabel: "PR #12" },
    ]) {
      const res = await call("record_ask", args);
      expect(res.isError).toBe(true);
    }
    expect(fake.asks.record).not.toHaveBeenCalled();
  });

  it("record_ask gives a 400 of the api back to the agent as a tool error", async () => {
    const { fake, call } = setup();
    fake.asks.record.mockRejectedValueOnce(new ApiRequestError(400, { error: "url: an http: or https: URL" }));
    const res = await call("record_ask", { title: "Merge PR #12", body: "The checks pass.", url: "https://a.io" });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("an http: or https: URL");
  });

  it("record_ask rejects an empty title without a request", async () => {
    const { fake, call } = setup();
    const res = await call("record_ask", { title: " ", body: "The checks pass." });
    expect(res.isError).toBe(true);
    expect(fake.asks.record).not.toHaveBeenCalled();
  });

  it("record_ask rejects an ask without steps without a request", async () => {
    const { fake, call } = setup();
    for (const args of [{ title: "Merge PR #12" }, { title: "Merge PR #12", body: " " }]) {
      const res = await call("record_ask", args);
      expect(res.isError).toBe(true);
    }
    expect(fake.asks.record).not.toHaveBeenCalled();
  });

  it("record_ask gives a 409 of the api back to the agent as a tool error", async () => {
    const { fake, call } = setup();
    fake.asks.record.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch is done" }));
    const res = await call("record_ask", { title: "Merge PR #12", body: "The checks pass." });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("the watch is done");
  });

  // ADR 0033, WT-794: the teams of record_extraction are the teams of GET /runners, with no fixed list.
  it("record_extraction takes only the teams of the runners, and lists them in its description", async () => {
    const { fake, client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", issue: "WT-12", teams: ["AB", "WT"] });
    const tool = toolset.tools.find((t) => t.name === "record_extraction")!;
    expect(tool.description).toContain("the Linear team (AB, WT).");
    expect((await tool.handler({ title: "X", body: "", team: "NS" }, {})).isError).toBe(true);
    expect(fake.extractions.record).not.toHaveBeenCalled();
    await tool.handler({ title: "X", body: "", team: "AB" }, {});
    expect(fake.extractions.record).toHaveBeenCalledWith(expect.objectContaining({ team: "AB" }));
  });

  it("record_extraction takes any team key with no runner team, and the API checks it", async () => {
    const { fake, client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", issue: "WT-12" });
    const tool = toolset.tools.find((t) => t.name === "record_extraction")!;
    await tool.handler({ title: "X", body: "", team: "OPS" }, {});
    expect(fake.extractions.record).toHaveBeenCalledWith(expect.objectContaining({ team: "OPS" }));
  });

  it("record_extraction rejects a team that is not a team key", async () => {
    const { fake, call } = setup();
    const res = await call("record_extraction", { title: "X", body: "", team: "wt" });
    expect(res.isError).toBe(true);
    expect(fake.extractions.record).not.toHaveBeenCalled();
  });

  it("fix_extraction sends the fixed request with the run of the agent", async () => {
    const { fake, toolset, call } = setup();
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(Object.keys(toolset.tools.find((t) => t.name === "fix_extraction")!.inputSchema)).toEqual(["extractionId", "sha"]);
    const res = await call("fix_extraction", { extractionId: "e1", sha });
    expect(res.isError).toBeFalsy();
    expect(fake.extractions.fixed).toHaveBeenCalledWith("e1", { runId: "run1", sha });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ extractionId: "e1", status: "fixed", sha });
  });

  it("fix_extraction gives a 409 of the api back to the agent as a tool error", async () => {
    const { fake, call } = setup();
    fake.extractions.fixed.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "extraction is unfiled, not fixing" }),
    );
    const res = await call("fix_extraction", { extractionId: "e1", sha: "0123456789abcdef0123456789abcdef01234567" });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("Watch Tower API error 409");
    expect((res.content[0] as { text: string }).text).toContain("extraction is unfiled, not fixing");
  });

  it("fix_extraction rejects a short sha without a request", async () => {
    const { fake, call } = setup();
    const res = await call("fix_extraction", { extractionId: "e1", sha: "abc1234" });
    expect(res.isError).toBe(true);
    expect(fake.extractions.fixed).not.toHaveBeenCalled();
  });

  // fix_extraction reads the PR of the watch on GitHub first: a fix after the merge is not in the PR (WT-595).
  describe("fix_extraction and the PR of the watch", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const prUrl = "https://github.com/buzdyk/watchtower/pull/9";

    function withPr(url: string | null) {
      const { fake, client } = fakeClient();
      fake.watches.get.mockResolvedValue(watchWithRuns({ id: "w1", prUrl: url }));
      const github = fakeGitHub();
      const toolset = createToolset({ client, runId: "run1", issue: "WT-12", prCheck: { watchId: "w1", github, cwd: "/repo" } });
      const call = (args: Record<string, unknown>) => toolset.tools.find((t) => t.name === "fix_extraction")!.handler(args, {});
      return { fake, github, call };
    }

    it("does not call the api when GitHub says that the PR merged, and tells the agent", async () => {
      const { fake, github, call } = withPr(prUrl);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main", closedAt: "2026-10-28T09:00:00Z" });
      const res = await call({ extractionId: "e1", sha });
      expect(res.isError).toBeFalsy();
      expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
      expect(fake.watches.get).toHaveBeenCalledWith("w1");
      expect(fake.extractions.fixed).not.toHaveBeenCalled();
      const out = JSON.parse((res.content[0] as { text: string }).text);
      expect(out).toMatchObject({ extractionId: "e1", status: "not fixed" });
      expect(out.reason).toContain(`The PR ${prUrl} merged`);
      expect(out.reason).toContain("not marked fixed");
    });

    it("gives a repeat call after the merge the extraction that an earlier call marked fixed with the same sha", async () => {
      const { fake, github, call } = withPr(prUrl);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main", closedAt: "2026-10-28T09:00:00Z" });
      fake.extractions.get.mockResolvedValueOnce(extraction({ id: "e1", status: "fixed", sha }));
      const res = await call({ extractionId: "e1", sha });
      expect(res.isError).toBeFalsy();
      expect(fake.extractions.get).toHaveBeenCalledWith("e1");
      expect(fake.extractions.fixed).not.toHaveBeenCalled();
      expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ extractionId: "e1", status: "fixed", sha });
    });

    it("tells the agent that a fixing extraction stays fixing when the PR merged into another branch, with no promise of a filing", async () => {
      const { fake, github, call } = withPr(prUrl);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "wt-500-base", closedAt: "2026-10-28T09:00:00Z" });
      fake.extractions.get.mockResolvedValueOnce(extraction({ id: "e1", status: "fixing" }));
      const res = await call({ extractionId: "e1", sha });
      expect(fake.extractions.fixed).not.toHaveBeenCalled();
      const out = JSON.parse((res.content[0] as { text: string }).text);
      expect(out).toMatchObject({ extractionId: "e1", status: "not fixed" });
      expect(out.reason).toBe(
        `The PR ${prUrl} merged, so the fix is not in it. The extraction is not marked fixed, and it stays fixing. The user can set it back to unfiled.`,
      );
    });

    it("names the sha of the earlier fix when a call after the merge gives another sha", async () => {
      const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const { fake, github, call } = withPr(prUrl);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt: "2026-10-28T09:00:00Z", base: "main", closedAt: "2026-10-28T09:00:00Z" });
      fake.extractions.get.mockResolvedValueOnce(extraction({ id: "e1", status: "fixed", sha: shaA }));
      const res = await call({ extractionId: "e1", sha });
      expect(fake.extractions.fixed).not.toHaveBeenCalled();
      const out = JSON.parse((res.content[0] as { text: string }).text);
      expect(out).toMatchObject({ extractionId: "e1", status: "not fixed" });
      expect(out.reason).toContain(`already fixed in ${shaA}`);
      expect(out.reason).not.toContain("its status is fixed");
    });

    it("calls the api when the PR is open, or closed with no merge", async () => {
      for (const state of ["OPEN", "CLOSED"] as const) {
        const { fake, github, call } = withPr(prUrl);
        github.prState.mockResolvedValueOnce({ state, mergedAt: null, base: "main", closedAt: state === "CLOSED" ? "2026-10-28T08:00:00.000Z" : null });
        const res = await call({ extractionId: "e1", sha });
        expect(res.isError).toBeFalsy();
        expect(fake.extractions.fixed).toHaveBeenCalledWith("e1", { runId: "run1", sha });
      }
    });

    it("calls the api with no GitHub call when the watch has no PR", async () => {
      const { fake, github, call } = withPr(null);
      const res = await call({ extractionId: "e1", sha });
      expect(res.isError).toBeFalsy();
      expect(github.prState).not.toHaveBeenCalled();
      expect(fake.extractions.fixed).toHaveBeenCalledWith("e1", { runId: "run1", sha });
    });

    it("gives a tool error and does not call the api when the GitHub call fails, and a later call goes on", async () => {
      const { fake, github, call } = withPr(prUrl);
      github.prState.mockRejectedValueOnce(new Error("gh pr failed: HTTP 502"));
      const res = await call({ extractionId: "e1", sha });
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain("HTTP 502");
      expect(fake.extractions.fixed).not.toHaveBeenCalled();
      expect((await call({ extractionId: "e1", sha })).isError).toBeFalsy();
      expect(fake.extractions.fixed).toHaveBeenCalledTimes(1);
    });
  });

  it("gives record_extraction and fix_extraction to a run in a watch without an issue", () => {
    const { client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", issue: null });
    expect(toolset.tools.map((t) => t.name)).toContain("record_extraction");
    expect(toolset.tools.map((t) => t.name)).toContain("fix_extraction");
    expect(toolset.tools.map((t) => t.name)).toContain("record_ask");
  });

  // A chat run, with no watch and no issue (ADR 0038).
  const chatRun = (client: ReturnType<typeof fakeClient>["client"], readsLinear?: boolean) =>
    createToolset({ client, runId: "run1", chatId: "c1", issue: null, kind: "chat", readsLinear });

  it("gives suggest_issues only to a chat run that has the Linear tools", () => {
    const { client } = fakeClient();
    const names = (issue: string | null, readsLinear?: boolean) =>
      createToolset({ client, runId: "run1", issue, readsLinear }).tools.map((t) => t.name);
    expect(chatRun(client, true).tools.map((t) => t.name)).toContain("suggest_issues");
    expect(chatRun(client, false).tools.map((t) => t.name)).not.toContain("suggest_issues");
    expect(chatRun(client).tools.map((t) => t.name)).not.toContain("suggest_issues");
    // An ops or a check watch has no issue, and its run gets no suggest_issues.
    expect(names(null, true)).not.toContain("suggest_issues");
    expect(names("WT-12", true)).not.toContain("suggest_issues");
  });

  it("suggest_issues stores the list on the chat with the runner's run ID and the tool call ID", async () => {
    const { fake, client } = fakeClient();
    const suggest = chatRun(client, true).tools.find((t) => t.name === "suggest_issues")!;
    expect(Object.keys(suggest.inputSchema)).toEqual(["items"]);
    const items = [
      { issue: "WT-20", summary: "It unblocks the proofs in runs." },
      { issue: "WT-7", summary: "It is the next step." },
    ];
    const res = await suggest.handler({ items, runId: "evil" }, { _meta: { "claudecode/toolUseId": "toolu_9" } });
    expect(res.isError).toBeUndefined();
    expect(fake.chats.suggest).toHaveBeenCalledWith("c1", { runId: "run1", items, toolCallId: "toolu_9" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
      suggestionId: "s1",
      status: "shown to the user",
    });
  });

  it("suggest_issues gives an error for no item, more than 50 items or a key that is not valid, and stores nothing", async () => {
    const { fake, client } = fakeClient();
    const suggest = chatRun(client, true).tools.find((t) => t.name === "suggest_issues")!;
    const many = Array.from({ length: 51 }, (_, i) => ({ issue: `WT-${i + 1}`, summary: "Fits." }));
    for (const items of [[], many, [{ issue: "wt-1", summary: "Fits." }]]) {
      const res = await suggest.handler({ items }, {});
      expect(res.isError).toBe(true);
    }
    expect(fake.chats.suggest).not.toHaveBeenCalled();
  });

  it("sends the tool call ID from the call meta, and does not expose it to the model", async () => {
    const { fake, toolset } = setup();
    const send = (name: string, args: Record<string, unknown>, id: string) =>
      toolset.tools.find((t) => t.name === name)!.handler(args, { _meta: { "claudecode/toolUseId": id } });
    for (const name of ["ask_question", "record_decision", "record_extraction"]) {
      expect(Object.keys(toolset.tools.find((t) => t.name === name)!.inputSchema)).not.toContain("toolCallId");
    }
    await send("ask_question", { ...ask, toolCallId: "evil" }, "toolu_1");
    await send("record_decision", decision, "toolu_2");
    await send("record_extraction", { title: "X", body: "", team: "WT" }, "toolu_3");
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "toolu_1" }));
    expect(fake.questions.record).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "toolu_2" }));
    expect(fake.extractions.record).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "toolu_3" }));
  });

  it("sends no tool call ID when the call meta has none", async () => {
    const { fake, call } = setup();
    await call("record_extraction", { title: "X", body: "", team: "WT" });
    expect((fake.extractions.record.mock.calls[0]![0] as { toolCallId?: string }).toolCallId).toBeUndefined();
  });

  // The API takes the issue of the watch, so the tool sends no issue.
  it("ask_question sends the run ID of the runner and no issue", async () => {
    const { fake, toolset, call } = setup();
    const res = await call("ask_question", { ...ask, runId: "evil", issue: "XX-1" });
    expect(res.isError).toBeUndefined();
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ runId: "run1", question: ask.question }));
    expect((fake.questions.create.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("issue");
    expect(toolset.asked()).toBe(true);
  });

  it("ask_question sends the owner user and its reason, and refuses the owner user with no reason", async () => {
    const { fake, call } = setup();
    expect((await call("ask_question", { ...ask, owner: "user" })).isError).toBe(true);
    expect(fake.questions.create).not.toHaveBeenCalled();
    expect((await call("ask_question", { ...ask, owner: "user", ownerReason: "needs a GitHub token" })).isError).toBeUndefined();
    expect(fake.questions.create).toHaveBeenCalledWith(expect.objectContaining({ owner: "user", ownerReason: "needs a GitHub token" }));
  });

  it("gives ask_question to a run in a watch without an issue, and the turn ends after the call", async () => {
    const { fake, client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", issue: null });
    const res = await toolset.tools.find((t) => t.name === "ask_question")!.handler(ask, {});
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(text(res))).toEqual({ questionId: "q1", status: "waiting for an answer" });
    expect((fake.questions.create.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("issue");
    expect(toolset.asked()).toBe(true);
  });

  it("open_review and answer_finding use the runner's run ID", async () => {
    const { fake, call } = setup();
    await call("open_review", {
      repo: "buzdyk/watchtower",
      pr: 7,
      headSha: "abc1234",
      reviewerRunId: "evil",
    });
    expect(fake.reviews.create).toHaveBeenCalledWith(
      expect.objectContaining({ reviewerRunId: "run1" }),
    );
    await call("answer_finding", {
      findingId: "f1",
      triage: "answer",
      body: "Intended.",
      authorRunId: "evil",
    });
    expect(fake.findings.answer).toHaveBeenCalledWith(
      "f1",
      expect.objectContaining({ authorRunId: "run1", triage: "answer" }),
    );
  });

  it("answer_finding files a finding with an extraction ID", async () => {
    const { fake, call } = setup();
    const res = await call("answer_finding", { findingId: "f1", triage: "file", body: "Filed.", extractionId: "ex1" });
    expect(res.isError).toBeUndefined();
    expect(fake.findings.answer).toHaveBeenCalledWith("f1", expect.objectContaining({ triage: "file", extractionId: "ex1", linkedIssue: null }));
    const both = await call("answer_finding", { findingId: "f1", triage: "file", body: "Filed.", extractionId: "ex1", linkedIssue: "WT-30" });
    expect(both.isError).toBe(true);
    expect(fake.findings.answer).toHaveBeenCalledTimes(1);
  });

  it("resolve_finding and close_review send the runner's run ID as the author", async () => {
    const { fake, call } = setup();
    const resolved = await call("resolve_finding", { findingId: "f1", verdict: "accepted", body: "Holds.", authorRunId: "evil" });
    expect(fake.findings.verdict).toHaveBeenCalledWith("f1", { verdict: "accepted", body: "Holds.", authorRunId: "run1" });
    expect(JSON.parse(text(resolved))).toEqual({ findingId: "f1", status: "accepted" });

    const sha = "a".repeat(40);
    const closed = await call("close_review", { reviewId: "r1", coversSha: sha, authorRunId: "evil" });
    expect(fake.reviews.close).toHaveBeenCalledWith("r1", { coversSha: sha, authorRunId: "run1" });
    expect(JSON.parse(text(closed))).toEqual({ reviewId: "r1", coversSha: sha });
  });

  it("the fake verdict and close results parse, and the closed fake round meets the close rule", async () => {
    const { fake } = setup();
    const sha = "a".repeat(40);
    const input = { verdict: "disputed" as const, body: "Not fixed.", authorRunId: "run2" };
    const finding = Finding.parse(await fake.findings.verdict("f1", input));
    expect(finding.status).toBe("open");
    expect(finding.verdicts).toEqual([expect.objectContaining({ findingId: "f1", ...input })]);

    const closed = Review.parse(await fake.reviews.close("r1", { coversSha: sha, authorRunId: "run2" }));
    expect(closed.coversSha).toBe(sha);
    for (const f of closed.findings) {
      expect(f.status === "accepted" || (f.severity === "non-blocking" && f.status === "answered")).toBe(true);
      if (f.status === "accepted") expect(f.verdicts.at(-1)?.verdict).toBe("accepted");
    }
    expect(closed.findings.some((f) => f.severity === "blocking")).toBe(true);
  });

  it("resolve_finding and close_review reject a bad verdict and a short sha before the API", async () => {
    const { fake, call } = setup();
    expect((await call("resolve_finding", { findingId: "f1", verdict: "maybe", body: "Hm." })).isError).toBe(true);
    expect((await call("close_review", { reviewId: "r1", coversSha: "abc1234" })).isError).toBe(true);
    expect(fake.findings.verdict).not.toHaveBeenCalled();
    expect(fake.reviews.close).not.toHaveBeenCalled();
  });

  it("post_finding and get_review pass the review ID", async () => {
    const { fake, call } = setup();
    await call("post_finding", {
      reviewId: "r1",
      label: "B1",
      severity: "blocking",
      path: "src/a.ts",
      line: 3,
      scenario: "Null input crashes.",
      fix: "Guard it.",
    });
    expect(fake.reviews.addFinding).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ label: "B1", side: "RIGHT" }),
    );
    const res = await call("get_review", { reviewId: "r1" });
    expect(fake.reviews.get).toHaveBeenCalledWith("r1");
    expect(JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "")).toMatchObject({
      id: "r1",
    });
  });

  it("list_reviews lists the rounds of a PR, of paths, or of both, and gives a tool error with neither", async () => {
    const { fake, call } = setup();
    const repo = "buzdyk/rental-ledger";
    expect((await call("list_reviews", { repo, pr: 7 })).isError).toBeUndefined();
    expect(fake.reviews.list).toHaveBeenLastCalledWith({ repo, pr: 7, limit: 21 });
    expect((await call("list_reviews", { repo, paths: ["src/a.ts", "src/b.ts"] })).isError).toBeUndefined();
    expect(fake.reviews.list).toHaveBeenLastCalledWith({ repo, path: ["src/a.ts", "src/b.ts"], limit: 21 });
    expect((await call("list_reviews", { repo, pr: 7, paths: ["src/a.ts"] })).isError).toBeUndefined();
    expect(fake.reviews.list).toHaveBeenLastCalledWith({ repo, pr: 7, path: ["src/a.ts"], limit: 21 });
    // 20 paths: the most that a call takes.
    const twenty = Array.from({ length: 20 }, (_, i) => `f${i}.ts`);
    expect((await call("list_reviews", { repo, paths: twenty })).isError).toBeUndefined();
    expect(fake.reviews.list).toHaveBeenLastCalledWith({ repo, path: twenty, limit: 21 });
    expect(fake.reviews.list).toHaveBeenCalledTimes(4);

    const neither = await call("list_reviews", { repo });
    expect(neither.isError).toBe(true);
    expect(neither.content[0]).toMatchObject({ text: expect.stringContaining("give pr or paths") });
    for (const bad of [{ pr: 7 }, { repo: "no-owner", pr: 7 }, { repo, paths: [] }, { repo, paths: Array.from({ length: 21 }, (_, i) => `f${i}.ts`) }]) {
      expect((await call("list_reviews", bad)).isError, JSON.stringify(bad)).toBe(true);
    }
    expect(fake.reviews.list).toHaveBeenCalledTimes(4);
  });

  it("list_reviews asks the API for 21 rounds, gives the newest 20, and says that older rounds exist", async () => {
    const { fake, call } = setup();
    const round = await fake.reviews.get();
    const rounds = Array.from({ length: 25 }, (_, i) => ({ ...round, id: `r${i}` }));
    fake.reviews.list.mockResolvedValueOnce(rounds);
    const res = await call("list_reviews", { repo: "buzdyk/rental-ledger", pr: 7 });
    expect(fake.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/rental-ledger", pr: 7, limit: 21 });
    const listed = JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "");
    expect(listed.rounds.map((r: { id: string }) => r.id)).toEqual(rounds.slice(0, 20).map((r) => r.id));
    expect(listed.rounds[0].findings).toEqual(JSON.parse(JSON.stringify(round.findings)));
    expect(listed.rounds[0].findings.length).toBeGreaterThan(0);
    expect(listed.more).toBe(true);
    expect(listed.note).toContain("more than 20 rounds match");
    expect(listed.note).toContain("Give fewer paths or a pr");
  });

  it("list_reviews gives exactly 20 rounds with no sign of older rounds", async () => {
    const { fake, call } = setup();
    const round = await fake.reviews.get();
    const rounds = Array.from({ length: 20 }, (_, i) => ({ ...round, id: `r${i}` }));
    fake.reviews.list.mockResolvedValueOnce(rounds);
    const res = await call("list_reviews", { repo: "buzdyk/rental-ledger", pr: 7 });
    const listed = JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "");
    expect(listed.rounds).toHaveLength(20);
    expect(listed.more).toBe(false);
    expect(listed.note).toBeUndefined();
  });

  it("list_reviews drops the oldest rounds until the output fits LIST_REVIEWS_CHARS, and says how many it cut", async () => {
    const { fake, call } = setup();
    const round = await fake.reviews.get();
    const big = (i: number) => ({
      ...round,
      id: `r${i}`,
      findings: round.findings.map((f) => ({ ...f, scenario: "x".repeat(10_000) })),
    });
    fake.reviews.list.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => big(i)));
    const res = await call("list_reviews", { repo: "buzdyk/rental-ledger", paths: ["src/a.ts"] });
    const text = res.content[0]!.type === "text" ? res.content[0]!.text : "";
    expect(text.length).toBeLessThanOrEqual(LIST_REVIEWS_CHARS);
    const listed = JSON.parse(text);
    const kept = listed.rounds.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(20);
    expect(listed.rounds.map((r: { id: string }) => r.id)).toEqual(Array.from({ length: kept }, (_, i) => `r${i}`));
    expect(listed.more).toBe(true);
    expect(listed.note).toContain(`${20 - kept} rounds are cut to keep the output under ${LIST_REVIEWS_CHARS} characters`);
    expect(listed.note).not.toContain("more than 20 rounds match");
  });

  it("list_reviews keeps the newest round when it alone is over LIST_REVIEWS_CHARS, so the list is never empty", async () => {
    const { fake, call } = setup();
    const round = await fake.reviews.get();
    const huge = (i: number) => ({
      ...round,
      id: `r${i}`,
      findings: round.findings.map((f) => ({ ...f, scenario: "x".repeat(LIST_REVIEWS_CHARS) })),
    });
    fake.reviews.list.mockResolvedValueOnce([huge(0), huge(1), huge(2)]);
    const res = await call("list_reviews", { repo: "buzdyk/rental-ledger", pr: 7 });
    const listed = JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "");
    expect(listed.rounds.map((r: { id: string }) => r.id)).toEqual(["r0"]);
    expect(listed.more).toBe(true);
    expect(listed.note).toContain("2 rounds are cut");
  });

  it("list_reviews returns an API error as a tool error", async () => {
    const { fake, call } = setup();
    fake.reviews.list.mockRejectedValueOnce(new ApiRequestError(403, { error: "forbidden" }));
    const res = await call("list_reviews", { repo: "buzdyk/rental-ledger", pr: 7 });
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ text: expect.stringContaining("forbidden") });
  });

  it("returns API errors as tool errors", async () => {
    const { fake, toolset, call } = setup();
    fake.questions.create.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "the watch is done" }),
    );
    const res = await call("ask_question", ask);
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ text: expect.stringContaining("the watch is done") });
    expect(toolset.asked()).toBe(false);
  });

  it("returns contract refinement errors as tool errors without an API call", async () => {
    const { fake, call } = setup();
    const res = await call("ask_question", { ...ask, recommendation: "z" });
    expect(res.isError).toBe(true);
    expect(fake.questions.create).not.toHaveBeenCalled();
  });
});

const decision = {
  question: "SQLite or Postgres?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  pick: "a",
  reason: "The store is small.",
};

describe("record_decision", () => {
  it("is in every toolset, next to ask_question", () => {
    const names = setup().toolset.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["ask_question", "record_decision"]));
    expect(issueSetup().names).toEqual(expect.arrayContaining(["ask_question", "record_decision"]));
    const { client } = fakeClient();
    const noIssue = createToolset({ client, runId: "run1", issue: null }).tools.map((t) => t.name);
    expect(noIssue).toEqual(expect.arrayContaining(["ask_question", "record_decision"]));
  });

  it("records with the runner's run ID, sends no issue, and does not end the turn", async () => {
    const { fake, toolset, call } = setup();
    const shape = Object.keys(toolset.tools.find((t) => t.name === "record_decision")!.inputSchema);
    expect(shape).not.toContain("runId");
    expect(shape).not.toContain("issue");
    const res = await call("record_decision", { ...decision, runId: "evil", issue: "XX-1" });
    expect(res.isError).toBeUndefined();
    expect(fake.questions.record).toHaveBeenCalledWith(
      expect.objectContaining({ pick: "a", reason: decision.reason, context: "", runId: "run1" }),
    );
    expect((fake.questions.record.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("issue");
    expect(toolset.asked()).toBe(false);
  });

  it("rejects a pick that is not an option without an API call", async () => {
    const { fake, call } = setup();
    const res = await call("record_decision", { ...decision, pick: "z" });
    expect(res.isError).toBe(true);
    expect(fake.questions.record).not.toHaveBeenCalled();
  });

  it("logs the decision as a Linear comment on the issue", async () => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const toolset = createToolset({ client, runId: "run1", issue: "WT-12", linear });
    const res = await toolset.tools.find((t) => t.name === "record_decision")!.handler(decision, {});
    expect(text(res)).toContain('"recorded"');
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      "**Decided without asking:** SQLite or Postgres?\nPick: SQLite (a)\nReason: The store is small.",
    );
  });

  // The API gives the decision the issue of the watch. A decision without one gets no comment.
  it("records a decision in a watch without an issue, with no Linear comment", async () => {
    const { fake, client } = fakeClient();
    fake.questions.record.mockResolvedValueOnce(question({ id: "d1", issue: null }));
    const linear = fakeLinear();
    const toolset = createToolset({ client, runId: "run1", issue: null, linear });
    const res = await toolset.tools.find((t) => t.name === "record_decision")!.handler(decision, {});
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(text(res))).toEqual({ questionId: "d1", status: "recorded" });
    expect(linear.comment).not.toHaveBeenCalled();
  });

  it("still records when the Linear comment fails, so the agent does not record again", async () => {
    const { fake, client } = fakeClient();
    const linear = fakeLinear();
    linear.comment.mockRejectedValueOnce(new Error("Linear is down"));
    const toolset = createToolset({ client, runId: "run1", issue: "WT-12", linear });
    const res = await toolset.tools.find((t) => t.name === "record_decision")!.handler(decision, {});
    expect(res.isError).toBeUndefined();
    expect(text(res)).toContain("recorded, the Linear comment failed");
    expect(fake.questions.record).toHaveBeenCalledOnce();
  });
});

describe("link_adr", () => {
  const adr = "https://github.com/buzdyk/watchtower/pull/12";

  it("is in every toolset: with and without an issue, scoping and dev", () => {
    const { client } = fakeClient();
    const noIssue = createToolset({ client, runId: "run1", issue: null }).tools.map((t) => t.name);
    for (const names of [setup().toolset.tools.map((t) => t.name), noIssue, issueSetup().names, scopingSetup().names]) {
      expect(names).toContain("link_adr");
    }
  });

  it("sets the ADR of the question to the URL, and does not end the turn", async () => {
    const { fake, toolset, call } = setup();
    expect(Object.keys(toolset.tools.find((t) => t.name === "link_adr")!.inputSchema)).toEqual(["questionId", "adr"]);
    const res = await call("link_adr", { questionId: "q7", adr });
    expect(res.isError).toBeUndefined();
    expect(fake.questions.update).toHaveBeenCalledWith("q7", { adr });
    expect(JSON.parse(text(res))).toEqual({ questionId: "q7", adr });
    expect(toolset.asked()).toBe(false);
  });

  it("clears the ADR with null", async () => {
    const { fake, call } = setup();
    const res = await call("link_adr", { questionId: "q7", adr: null });
    expect(res.isError).toBeUndefined();
    expect(fake.questions.update).toHaveBeenCalledWith("q7", { adr: null });
  });

  it("rejects an ADR that is not an http or https URL without an API call", async () => {
    const { fake, call } = setup();
    for (const bad of ["0005", "docs/adrs/0005-x.md", "javascript:alert(1)"]) {
      const res = await call("link_adr", { questionId: "q7", adr: bad });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("adr:");
    }
    expect(fake.questions.update).not.toHaveBeenCalled();
  });

  it("returns an unknown question as a tool error", async () => {
    const { fake, call } = setup();
    fake.questions.update.mockRejectedValueOnce(new ApiRequestError(404, { error: "question not found" }));
    const res = await call("link_adr", { questionId: "missing", adr });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("404: question not found");
  });
});

function issueSetup(linear = fakeLinear()) {
  const { fake, client } = fakeClient();
  const github = fakeGitHub();
  const run = { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12", createdAt: RUN_CREATED_AT, runner: RUNNER_ID };
  const toolset = createToolset({
    client,
    runId: "run1",
    issue: "WT-12",
    work: { run, linear, github, base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github, cwd: "/repo" }) },
  });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  const names = toolset.tools.map((t) => t.name);
  return { fake, linear, github, toolset, call, names };
}

const text = (res: { content: { type: string; text?: string }[] }) => res.content[0]?.text ?? "";

describe("issue tools", () => {
  it("are only in a toolset with a run", () => {
    expect(setup().toolset.tools.map((t) => t.name)).not.toContain("open_pr");
    expect(issueSetup().names).toEqual(expect.arrayContaining(["open_pr", "comment", "hand_back"]));
  });

  it("take only the model's text, not the run fields", () => {
    const { toolset } = issueSetup();
    const shape = (name: string) => Object.keys(toolset.tools.find((t) => t.name === name)!.inputSchema);
    expect(shape("open_pr")).toEqual(["title", "body"]);
    expect(shape("comment")).toEqual(["body"]);
    expect(shape("hand_back")).toEqual(["gap"]);
  });

  it("open_pr pushes the run branch, opens a draft PR, sets the PR of the run and of the watch, and moves the issue to In Review", async () => {
    const { fake, linear, github, call } = issueSetup();
    const res = await call("open_pr", { title: "Store the runs", body: "Adds a table.", branch: "evil" });
    expect(res.isError).toBeUndefined();
    const cwd = "/repo/.worktrees/wt-12";
    expect(github.push).toHaveBeenCalledWith({ cwd, branch: "greg/wt-12" });
    expect(github.openDraftPr).toHaveBeenCalledWith({
      cwd,
      branch: "greg/wt-12",
      base: "main",
      title: "WT-12: Store the runs",
      body: "Adds a table.\n\nLinear: [WT-12](https://linear.app/vibegarage/issue/WT-12)",
    });
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9" });
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", expectedPrUrl: null });
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "In Review");
    expect(JSON.parse(text(res))).toEqual({ prUrl: "https://github.com/buzdyk/watchtower/pull/9" });
  });

  it("open_pr gives the watch the time that a PR opened on GitHub, when the branch has an open PR", async () => {
    const { fake, github, call } = issueSetup();
    const createdAt = "2026-10-01T07:15:00.000Z";
    github.openDraftPr.mockResolvedValueOnce({ url: "https://github.com/buzdyk/watchtower/pull/9", createdAt });
    const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
    expect(res.isError).toBeUndefined();
    expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: "https://github.com/buzdyk/watchtower/pull/9", openedAt: createdAt, expectedPrUrl: null });
  });

  // The PR of the watch that open_pr read is the precondition of its write: a PR that another writer set after the read
  // stays.
  describe("open_pr with a PR that another writer set after its read", () => {
    const opened = "https://github.com/buzdyk/watchtower/pull/9";
    const other = "https://github.com/buzdyk/watchtower/pull/11";

    it("sends the PR of the watch that it read as expectedPrUrl", async () => {
      const { fake, call, toolset } = issueSetup();
      const old = "https://github.com/buzdyk/watchtower/pull/7";
      fake.watches.get.mockResolvedValue(watchWithRuns({ id: "w1", prUrl: old }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBeUndefined();
      expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: opened, expectedPrUrl: old });
      expect(toolset.pr()).toEqual({ url: opened });
    });

    it("writes the PR when the watch that it read holds the PR with the same number of another repo", async () => {
      const { fake, call, toolset } = issueSetup();
      const otherRepo = "https://github.com/acme/other/pull/9";
      fake.watches.get.mockResolvedValue(watchWithRuns({ id: "w1", prUrl: otherRepo }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBeUndefined();
      expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: opened, expectedPrUrl: otherRepo });
      expect(toolset.pr()).toEqual({ url: opened });
    });

    it("holds the PR when the watch gives a new URL of the same PR", async () => {
      const { fake, github, call, toolset } = issueSetup();
      const renamed = "https://github.com/buzdyk/tower/pull/9";
      // GitHub gives the repo buzdyk/tower its current name buzdyk/watchtower.
      github.repoInfo.mockResolvedValue({ fullName: "buzdyk/watchtower", gitHubName: "buzdyk/watchtower", defaultBranch: "main" });
      fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: renamed }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBeUndefined();
      expect(toolset.pr()).toEqual({ url: opened });
    });

    it("fails with the read error, names both PRs, and tells the agent to stop when the check of the PR that the watch gives cannot read the repo", async () => {
      const { fake, github, call, toolset } = issueSetup();
      const renamed = "https://github.com/buzdyk/tower/pull/9";
      github.repoInfo.mockRejectedValue(new Error("gh: connection reset"));
      fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: renamed }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(
        `The PR ${opened} is open. The watch holds the PR ${renamed}, and the runner cannot check that it is the PR ${opened} that open_pr opened: gh: connection reset. Do not call open_pr again: tell the user which PR the watch must hold.`,
      );
      expect(toolset.pr()).not.toHaveProperty("url");
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", { prUrl: opened });
    });

    it("fails, names both PRs, and does not give the run the PR when the watch gives another PR", async () => {
      const { fake, linear, call, toolset } = issueSetup();
      fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: other }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBe(true);
      expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: opened, expectedPrUrl: null });
      expect(text(res)).toBe(
        `The PR ${opened} is open. The watch holds the PR ${other}, not the PR ${opened} that open_pr opened: another writer set the PR of the watch. Do not call open_pr again: tell the user which PR the watch must hold.`,
      );
      expect(toolset.pr()).toEqual({ error: text(res), pushed: true, opened });
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", { prUrl: opened });
      expect(linear.setStatus).not.toHaveBeenCalledWith("WT-12", "In Review");
    });

    it("fails and does not give the run the PR when the watch gives the PR with the same number of another repo", async () => {
      const { fake, call, toolset } = issueSetup();
      const otherRepo = "https://github.com/acme/other/pull/9";
      fake.watches.setPr.mockImplementationOnce(async (id, input) => ({ ...(await fake.watches.setPr.getMockImplementation()!(id, input)), prUrl: otherRepo }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain(`The watch holds the PR ${otherRepo}, not the PR ${opened} that open_pr opened`);
      expect(toolset.pr()).not.toHaveProperty("url");
      expect(fake.runs.update).not.toHaveBeenCalledWith("run1", { prUrl: opened });
    });

    it("sends no expectedPrUrl for a stored URL that is not a GitHub PR URL", async () => {
      const { fake, call } = issueSetup();
      fake.watches.get.mockResolvedValue(watchWithRuns({ id: "w1", prUrl: "https://example.com/review" }));
      const res = await call("open_pr", { title: "Store the runs", body: "Adds a table." });
      expect(res.isError).toBeUndefined();
      expect(fake.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: opened });
    });
  });

  it("open_pr lists the decisions this run took without asking, oldest first", async () => {
    const { fake, github, call } = issueSetup();
    const agent = (id: string, q: string, optionKey: string, runId = "run1") =>
      question({
        id,
        runId,
        question: q,
        answer: { optionKey, text: `Reason ${id}.`, answeredBy: "agent", answeredAt: "2026-10-23T10:00:00.000Z", via: null },
      });
    fake.questions.list.mockResolvedValueOnce([
      agent("d2", "Which port?", "b"),
      agent("other", "Other run?", "a", "run2"),
      question({ id: "user" }),
      agent("d1", "Which store?", "a"),
    ]);
    await call("open_pr", { title: "T", body: "Adds a table." });
    expect(fake.questions.list).toHaveBeenCalledWith({ status: "answered", issue: "WT-12" });
    expect(github.openDraftPr.mock.calls[0]![0].body).toBe(
      [
        "Adds a table.",
        "",
        "## Decisions made without asking",
        "",
        "- **Which store?**: SQLite. Reason d1.",
        "- **Which port?**: Postgres. Reason d2.",
        "",
        "Linear: [WT-12](https://linear.app/vibegarage/issue/WT-12)",
      ].join("\n"),
    );
  });

  it("open_pr refuses a worktree with uncommitted changes", async () => {
    const { fake, linear, github, call } = issueSetup();
    github.uncommitted.mockResolvedValueOnce([" M src/a.ts"]);
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("uncommitted changes:  M src/a.ts. Commit them");
    expect(github.push).not.toHaveBeenCalled();
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("open_pr refuses a branch with no commits ahead of the base", async () => {
    const { github, call } = issueSetup();
    github.ahead.mockResolvedValueOnce(0);
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("no commits ahead of origin/main");
    expect(github.ahead).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", base: "main" });
    expect(github.push).not.toHaveBeenCalled();
  });

  it("open_pr returns a failed push as a tool error", async () => {
    const { linear, github, call } = issueSetup();
    github.push.mockRejectedValueOnce(new Error("git push failed: rejected"));
    const res = await call("open_pr", { title: "T", body: "B" });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("git push failed: rejected");
    expect(linear.setStatus).not.toHaveBeenCalled();
  });

  it("comment adds a comment to the run's issue", async () => {
    const { linear, call } = issueSetup();
    await call("comment", { body: "Plan: add a table." });
    expect(linear.comment).toHaveBeenCalledWith("WT-12", "Plan: add a table.");
  });

  it("hand_back comments the gap, moves the issue to Scoping and ends the run", async () => {
    const { linear, toolset, call } = issueSetup();
    expect(toolset.handedBack()).toBe(false);
    const res = await call("hand_back", { gap: "The spec does not say which store." });
    expect(res.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledWith(
      "WT-12",
      "Handed back by Watch Tower: The spec does not say which store.",
    );
    expect(linear.setStatus).toHaveBeenCalledWith("WT-12", "Scoping");
    expect(toolset.handedBack()).toBe(true);
  });

  it("hand_back comments when only a comment from before the run has the same first line", async () => {
    const { linear, toolset, call } = issueSetup();
    linear.comments.mockResolvedValue([linearComment("Handed back by Watch Tower: The spec does not say which store.\n\nAn older gap.", BEFORE_RUN)]);
    const res = await call("hand_back", { gap: "The spec does not say which store.\n\nA new gap." });
    expect(res.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(toolset.handedBack()).toBe(true);
  });

  it("hand_back in a later turn of the run adds no second comment after a comment that Linear saved and that timed out", async () => {
    const linear = fakeLinear();
    const stored: ReturnType<typeof linearComment>[] = [];
    linear.comment.mockImplementationOnce(async (_key: string, body: string) => {
      stored.push(linearComment(body));
      throw new Error("Linear timed out.");
    });
    linear.comments.mockImplementation(async () => stored);
    // Each turn of the run gets a new toolset.
    const turn1 = issueSetup(linear);
    expect((await turn1.call("hand_back", { gap: "The spec does not say which store." })).isError).toBe(true);
    const turn2 = issueSetup(linear);
    const res = await turn2.call("hand_back", { gap: "The spec does not say which store." });
    expect(res.isError).toBeUndefined();
    expect(linear.comment).toHaveBeenCalledTimes(1);
    expect(turn2.toolset.handedBack()).toBe(true);
  });

  it("hand_back does not end the run when Linear fails", async () => {
    const { linear, toolset, call } = issueSetup();
    linear.setStatus.mockRejectedValueOnce(new Error("Linear team WT has no status \"Scoping\"."));
    const res = await call("hand_back", { gap: "Gap." });
    expect(res.isError).toBe(true);
    expect(toolset.handedBack()).toBe(false);
  });
});

const spec = [
  "## What",
  "Store the runs.",
  "## Scope",
  "The API.",
  "## Done when",
  "Tests pass.",
  "## Open",
  "None.",
].join("\n");

function scopingSetup() {
  const { fake, client } = fakeClient();
  const toolset = createToolset({ client, runId: "run1", issue: "WT-12", scoping: { turn: "t1" } });
  const call = (name: string, args: Record<string, unknown>) =>
    toolset.tools.find((t) => t.name === name)!.handler(args, {});
  return { fake, toolset, call, names: toolset.tools.map((t) => t.name) };
}

describe("scoping tools", () => {
  it("give no draft tools to a toolset without an issue, but ask_question and record_decision", async () => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const toolset = createToolset({
      client,
      runId: "run1",
      issue: null,
      readsLinear: true,
      linear,
      scoping: { turn: "t1" },
    });
    const names = toolset.tools.map((t) => t.name);
    expect(names).toEqual(["ask_question", "record_decision", "record_extraction", "record_ask", "record_check", "fix_extraction", "link_adr", "get_review", "list_reviews", "answer_finding", "drain_stop"]);
  });

  it("give the draft tools and record_extraction only to a scoping toolset, and no write_spec", () => {
    expect(setup().toolset.tools.map((t) => t.name)).not.toContain("save_draft");
    const { names } = scopingSetup();
    expect(names).toEqual(expect.arrayContaining(["save_draft", "drop_draft", "get_draft", "record_extraction"]));
    expect(names).not.toContain("write_spec");
    expect(names).not.toContain("open_pr");
  });

  it("save_draft saves the doc with the run and the turn, and does not touch Linear", async () => {
    const { fake, call } = scopingSetup();
    const res = await call("save_draft", { ref: "WT-12", action: "update", title: "Store the runs", markdown: spec });
    expect(res.isError).toBeUndefined();
    expect(fake.drafts.save).toHaveBeenCalledWith("WT-12", {
      ref: "WT-12",
      action: "update",
      title: "Store the runs",
      markdown: spec,
      blockedBy: [],
      runId: "run1",
      turn: "t1",
    });
    expect(JSON.parse(text(res))).toEqual({ ref: "WT-12", status: "saved" });
  });

  it("save_draft returns the problems of the spec to the agent", async () => {
    const { fake, call } = scopingSetup();
    fake.drafts.save.mockResolvedValueOnce(
      draft({
        docs: [
          {
            ref: "WT-12",
            action: "update",
            title: "T",
            markdown: "## What",
            blockedBy: [],
            problems: ['The "## What" section is empty.'],
            linearKey: null,
            writtenAt: null,
            relatedAt: null,
            publishedAt: null,
            previous: null,
            linearUpdatedAt: null,
          },
        ],
      }),
    );
    const res = await call("save_draft", { ref: "WT-12", action: "update", title: "T", markdown: "## What" });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(text(res))).toMatchObject({ problems: ['The "## What" section is empty.'] });
  });

  it("save_draft rejects a create with an issue key before the API", async () => {
    const { fake, call } = scopingSetup();
    const res = await call("save_draft", { ref: "WT-13", action: "create", title: "T", markdown: spec });
    expect(res.isError).toBe(true);
    expect(fake.drafts.save).not.toHaveBeenCalled();
  });

  it("drop_draft and get_draft go to the draft of the issue", async () => {
    const { fake, call } = scopingSetup();
    await call("drop_draft", { ref: "new-retry" });
    expect(fake.drafts.drop).toHaveBeenCalledWith("WT-12", "new-retry", { runId: "run1" });
    const got = await call("get_draft", {});
    expect(fake.drafts.get).toHaveBeenCalledWith("WT-12");
    expect(JSON.parse(text(got))).toMatchObject({ root: "WT-12" });
  });
});

describe("prTitle", () => {
  it.each([
    ["Store the runs", "WT-12: Store the runs"],
    ["WT-12: Store the runs", "WT-12: Store the runs"],
    ["wt-12 Store the runs", "WT-12: Store the runs"],
    ["WT-12 - Store the runs", "WT-12: Store the runs"],
    ["Store the runs (WT-12)", "WT-12: Store the runs"],
    ["Store the runs [WT-12]", "WT-12: Store the runs"],
    ["WT-123: other issue", "WT-12: WT-123: other issue"],
  ])("%s -> %s", (title, expected) => {
    expect(prTitle("WT-12", title)).toBe(expected);
  });
});

describe("secret masking", () => {
  const SECRET = "lin_api_s3cret";
  const has = `The .env has ${SECRET} in it.`;
  const out = "The .env has [redacted] in it.";

  function maskSetup() {
    const { fake, client } = fakeClient();
    const linear = fakeLinear();
    const github = fakeGitHub();
    const run = { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12", createdAt: RUN_CREATED_AT, runner: RUNNER_ID };
    const toolset = createToolset({
      client,
      runId: "run1",
      issue: "WT-12",
      linear,
      work: { run, linear, github, base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github, cwd: "/repo" }) },
      scoping: { turn: "t1" },
      // A handoff kind for the reviewer tools.
      kind: "handoff",
      mask: (t) => t.replaceAll(SECRET, "[redacted]"),
    });
    const call = (name: string, args: Record<string, unknown>) =>
      toolset.tools.find((t) => t.name === name)!.handler(args, {});
    // Every argument of every call that leaves the runner, as one string.
    const sent = () =>
      JSON.stringify([
        Object.values(fake).flatMap((group) =>
          Object.values(group as Record<string, { mock?: { calls: unknown[] } }>).map((f) => f.mock?.calls),
        ),
        linear.comment.mock.calls,
        github.openDraftPr.mock.calls,
      ]);
    return { call, sent };
  }

  const cases: [string, Record<string, unknown>][] = [
    ["ask_question", { ...ask, context: has }],
    ["record_decision", { ...ask, pick: "a", reason: has }],
    ["record_extraction", { title: "Retry", body: has, team: "WT" }],
    ["post_finding", { reviewId: "r1", label: "B1", severity: "blocking", path: "src/a.ts", line: 3, scenario: has, fix: has }],
    ["answer_finding", { findingId: "f1", triage: "answer", body: has }],
    ["resolve_finding", { findingId: "f1", verdict: "disputed", body: has }],
    ["open_pr", { title: "Store the runs", body: has }],
    ["comment", { body: has }],
    ["hand_back", { gap: has }],
    ["save_draft", { ref: "WT-12", action: "update", title: "Store the runs", markdown: `${spec}\n${has}` }],
  ];

  it.each(cases)("%s sends the text with the secret value masked", async (name, args) => {
    const { call, sent } = maskSetup();
    const res = await call(name, args);
    expect(res.isError).toBeUndefined();
    expect(sent()).not.toContain(SECRET);
    expect(sent()).toContain(out);
  });
});

describe("search_web", () => {
  const FENCE = '<untrusted-web-data search="s1">\n{}\n</untrusted-web-data>';
  const toolset = (kind: "scoping" | "chat" | "dev" | "handoff" | "answer" | "merge" | "check", search: (q: string, signal?: AbortSignal) => Promise<string> = async () => FENCE) => {
    const { client } = fakeClient();
    // A chat run is a run of a chat, with no watch and no issue (ADR 0038).
    const owner = kind === "chat" ? { chatId: "c1", issue: null } : { issue: "WT-12" };
    return createToolset({ client, runId: "run1", ...owner, kind, search, mask: (t) => t.replaceAll("lin-secret", "[redacted]") });
  };
  const names = (kind: Parameters<typeof toolset>[0]) => toolset(kind).tools.map((t) => t.name);

  it("names the chat, not a watch, in the descriptions of the tools of a chat", () => {
    const { client } = fakeClient();
    const chat = createToolset({ client, runId: "run1", chatId: "c1", issue: null, kind: "chat", readsLinear: true, search: async () => FENCE });
    expect(chat.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["record_extraction", "suggest_issues"]));
    for (const t of chat.tools) expect(t.description).not.toMatch(/watch page|this watch/);
    expect(chat.tools.find((t) => t.name === "record_extraction")!.description).toContain("an extraction on this chat");
    expect(chat.tools.find((t) => t.name === "suggest_issues")!.description).toContain("The chat page shows the list as cards");
  });

  it("is in the tools of a scoping run and a chat only, also when another run gets a search", () => {
    expect(names("scoping")).toContain("search_web");
    expect(names("chat")).toContain("search_web");
    for (const kind of ["dev", "handoff", "answer", "merge", "check"] as const) expect(names(kind)).not.toContain("search_web");
  });

  it("returns the fence as text, sends the question masked, and gives a tool error when the search fails", async () => {
    const asked: string[] = [];
    const ok = toolset("scoping", async (q) => (asked.push(q), FENCE));
    const call = (t: ReturnType<typeof toolset>, args: Record<string, unknown>) => t.tools.find((x) => x.name === "search_web")!.handler(args, {});
    expect(await call(ok, { question: "Why does lin-secret fail?" })).toEqual({ content: [{ type: "text", text: FENCE }] });
    expect(asked).toEqual(["Why does [redacted] fail?"]);
    const failing = toolset("chat", async () => {
      throw new Error("The search failed: no findings");
    });
    expect(await call(failing, { question: "Q" })).toEqual({ content: [{ type: "text", text: "The search failed: no findings" }], isError: true });
    expect(await call(ok, { question: "x".repeat(501) })).toMatchObject({ isError: true });
  });

  it("passes the signal of the tool call to the search, so a stopped run stops the search", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const t = toolset("scoping", async (_q: string, signal?: AbortSignal) => (signals.push(signal), FENCE));
    const run = new AbortController();
    await t.tools.find((x) => x.name === "search_web")!.handler({ question: "Q" }, { signal: run.signal });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    run.abort();
    expect(signals[0]!.aborted).toBe(true);
  });
});
