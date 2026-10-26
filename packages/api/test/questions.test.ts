import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { agentRun, questionInput, setup } from "./helpers.ts";

async function withRun() {
  const ctx = setup();
  const run = await agentRun(ctx.client);
  return { ...ctx, run };
}

describe("questions", () => {
  it("creates an open question with the run ID and sets the run to waiting", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", questionInput(run.id));
    expect(status).toBe(201);
    expect(body).toMatchObject({
      runId: run.id,
      status: "open",
      answer: null,
      adr: null,
      context: "",
      options: [
        { key: "a", label: "SQLite", description: null },
        { key: "b", label: "Postgres", description: null },
      ],
    });
    expect((await call("GET", `/runs/${run.id}`)).body.status).toBe("waiting");
    expect((await call("GET", `/questions/${body.id}`)).body).toEqual(body);
  });

  it("returns the stored question for a tool call ID it has, and makes no second row", async () => {
    const { call, run } = await withRun();
    const input = { ...questionInput(run.id), toolCallId: "toolu_1" };
    const first = await call("POST", "/questions", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/questions", { ...input, question: "Other?" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    await call("POST", "/questions", questionInput(run.id));
    await call("POST", "/questions", questionInput(run.id));
    expect((await call("GET", `/questions?runId=${run.id}`)).body).toHaveLength(3);
  });

  it("stores a question of an ended run and leaves the run as it is", async () => {
    const { client, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await agentRun(client, "WT-1");
    const question = await client.questions.create(questionInput(run.id));
    expect(question).toMatchObject({ runId: run.id, status: "open" });
    expect((await client.runs.get(run.id)).status).toBe("done");
  });

  it("returns 404 when the run does not exist", async () => {
    const { call } = setup();
    expect(await call("POST", "/questions", questionInput("missing"))).toEqual({
      status: 404,
      body: { error: "run not found" },
    });
  });

  it("creates a question without a run and changes no run", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", { ...questionInput(run.id), runId: null });
    expect(status).toBe(201);
    expect(body).toMatchObject({ runId: null, status: "open", answer: null });
    expect((await call("GET", `/runs/${run.id}`)).body.status).toBe("running");
  });

  it("rejects a question without the run field", async () => {
    const { call } = setup();
    const { runId: _, ...withoutRun } = questionInput("unused");
    const { status, body } = await call("POST", "/questions", withoutRun);
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "runId", message: expect.any(String) }]);
  });

  it("answers a question without a run and makes no wakeup", async () => {
    const { call } = setup();
    const question = (await call("POST", "/questions", { ...questionInput("unused"), runId: null })).body;
    const { status, body } = await call("POST", `/questions/${question.id}/answer`, { optionKey: "b", text: "Scale" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ runId: null, status: "answered", answer: { optionKey: "b", text: "Scale" } });
    expect((await call("GET", "/wakeups")).body).toEqual([]);
  });

  it("lists the questions of an issue with and without a run", async () => {
    const { client } = setup();
    const run = await agentRun(client, "WT-86");
    const withRun = await client.questions.create({ ...questionInput(run.id), issue: "WT-86" });
    const without = await client.questions.create({ ...questionInput(run.id), issue: "WT-86", runId: null });
    await client.questions.create({ ...questionInput(run.id), issue: "WT-1", runId: null });
    expect((await client.questions.list({ issue: "WT-86" })).map((q) => q.id)).toEqual([without.id, withRun.id]);
  });

  it("rejects a recommendation that is not an option", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", {
      ...questionInput(run.id),
      recommendation: "z",
    });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "recommendation", message: expect.any(String) }]);
  });

  it("lists newest first and filters by status and issue", async () => {
    const { call, run } = await withRun();
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    const q2 = (await call("POST", "/questions", { ...questionInput(run.id), issue: "WT-2" })).body;
    await call("POST", `/questions/${q1.id}/answer`, { optionKey: "a" });

    const ids = async (query: string) =>
      (await call("GET", `/questions${query}`)).body.map((q: { id: string }) => q.id);
    expect(await ids("")).toEqual([q2.id, q1.id]);
    expect(await ids("?status=open")).toEqual([q2.id]);
    expect(await ids("?issue=WT-1")).toEqual([q1.id]);
    expect(await ids("?status=answered&issue=WT-2")).toEqual([]);
  });

  it("filters by run", async () => {
    const { call, client, run } = await withRun();
    const other = await agentRun(client, "WT-2");
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    await call("POST", "/questions", questionInput(other.id));

    const ids = (await call("GET", `/questions?runId=${run.id}`)).body.map((q: { id: string }) => q.id);
    expect(ids).toEqual([q1.id]);
  });

  it("answers once, records the user and creates a wakeup with the run ID", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;

    const { status, body } = await call("POST", `/questions/${question.id}/answer`, {
      text: "Go with SQLite",
    });
    expect(status).toBe(200);
    expect(body.status).toBe("answered");
    expect(body.answer).toEqual({
      optionKey: null,
      text: "Go with SQLite",
      answeredBy: "user",
      answeredAt: expect.any(String),
    });

    const wakeups = (await call("GET", "/wakeups")).body;
    expect(wakeups).toEqual([
      {
        id: expect.any(String),
        runId: run.id,
        reason: "question-answered",
        refId: question.id,
        createdAt: expect.any(String),
      },
    ]);

    expect((await call("POST", `/questions/${question.id}/answer`, { optionKey: "b" })).status).toBe(409);
    expect((await call("GET", "/wakeups")).body).toHaveLength(1);
  });

  it("validates the answer", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    expect((await call("POST", `/questions/${question.id}/answer`, { text: " " })).status).toBe(400);
    const unknownOption = await call("POST", `/questions/${question.id}/answer`, { optionKey: "z" });
    expect(unknownOption.status).toBe(400);
    expect(unknownOption.body.issues[0].path).toBe("optionKey");
    expect((await call("GET", `/questions/${question.id}`)).body.status).toBe("open");
  });

  it("returns 404 for an unknown question", async () => {
    const { call } = setup();
    expect((await call("GET", "/questions/missing")).status).toBe(404);
    expect((await call("POST", "/questions/missing/answer", { optionKey: "a" })).status).toBe(404);
  });
});

describe("recorded decisions", () => {
  const decision = (runId: string) => ({
    runId,
    issue: "WT-1",
    question: "Which store?",
    options: [
      { key: "a", label: "SQLite" },
      { key: "b", label: "Postgres" },
    ],
    pick: "a",
    reason: "The store is small.",
  });

  it("stores an answered question by the agent, without a wakeup or a run change", async () => {
    const { client } = setup();
    const run = await agentRun(client);

    const recorded = await client.questions.record(decision(run.id));
    expect(recorded).toMatchObject({
      runId: run.id,
      status: "answered",
      recommendation: "a",
      context: "",
      answer: { optionKey: "a", text: "The store is small.", answeredBy: "agent", answeredAt: expect.any(String) },
    });

    expect((await client.runs.get(run.id)).status).toBe("running");
    expect(await client.wakeups.pending()).toEqual([]);
    expect(await client.questions.list({ status: "answered" })).toEqual([recorded]);
  });

  it("returns the stored decision for a tool call ID it has, and makes no second row", async () => {
    const { client, call } = setup();
    const run = await agentRun(client);
    const input = { ...decision(run.id), toolCallId: "toolu_1" };
    const first = await call("POST", "/questions/decisions", input);
    expect(first.status).toBe(201);
    const again = await call("POST", "/questions/decisions", { ...input, reason: "Other." });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await client.questions.list({ runId: run.id })).toHaveLength(1);
  });

  it("rejects a pick that is not an option", async () => {
    const { client } = setup();
    const run = await agentRun(client);
    const err = await client.questions.record({ ...decision(run.id), pick: "z" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.status).toBe(400);
    expect(err.body.issues).toEqual([{ path: "pick", message: expect.any(String) }]);
    expect(await client.questions.list()).toEqual([]);
  });

  it("records a decision of an ended run and leaves the run as it is", async () => {
    const { client, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await agentRun(client, "WT-1");
    const recorded = await client.questions.record(decision(run.id));
    expect(recorded).toMatchObject({ runId: run.id, status: "answered" });
    expect((await client.runs.get(run.id)).status).toBe("done");
  });

  it("returns 404 when the run does not exist", async () => {
    const { client } = setup();
    const err = await client.questions.record(decision("missing")).catch((e) => e);
    expect(err).toMatchObject({ status: 404, message: "run not found" });
  });

  it("still needs a run", async () => {
    const { call } = setup();
    const { runId: _, ...withoutRun } = decision("unused");
    for (const body of [withoutRun, { ...withoutRun, runId: null }]) {
      const { status, body: error } = await call("POST", "/questions/decisions", body);
      expect(status).toBe(400);
      expect(error.issues).toEqual([{ path: "runId", message: expect.any(String) }]);
    }
  });
});

describe("ADR link", () => {
  const adrFile = "https://github.com/buzdyk/watchtower/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md";
  const adrPr = "https://github.com/buzdyk/watchtower/pull/12";

  // The question, its run and the wakeups, so a test can check that a link changes none of them.
  async function snapshot(call: Awaited<ReturnType<typeof withRun>>["call"], questionId: string, runId: string) {
    const { adr: _, ...question } = (await call("GET", `/questions/${questionId}`)).body;
    return { question, run: (await call("GET", `/runs/${runId}`)).body.status, wakeups: (await call("GET", "/wakeups")).body };
  }

  it("links an ADR to an open question, and a new link replaces the old one", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    const before = await snapshot(call, question.id, run.id);

    const first = await call("PATCH", `/questions/${question.id}`, { adr: adrFile });
    expect(first).toEqual({ status: 200, body: { ...question, adr: adrFile } });
    const second = await call("PATCH", `/questions/${question.id}`, { adr: adrPr });
    expect(second).toEqual({ status: 200, body: { ...question, adr: adrPr } });
    expect((await call("GET", `/questions/${question.id}`)).body.adr).toBe(adrPr);
    expect(await snapshot(call, question.id, run.id)).toEqual(before);
  });

  it("links an ADR to an answered question and keeps the answer and the wakeup", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    const answered = (await call("POST", `/questions/${question.id}/answer`, { optionKey: "a" })).body;
    const before = await snapshot(call, question.id, run.id);

    const { status, body } = await call("PATCH", `/questions/${question.id}`, { adr: adrFile });
    expect(status).toBe(200);
    expect(body).toEqual({ ...answered, adr: adrFile });
    expect(await snapshot(call, question.id, run.id)).toEqual(before);
  });

  it("clears the ADR with null", async () => {
    const { call, client, run } = await withRun();
    const decision = await client.questions.record({
      runId: run.id,
      issue: "WT-1",
      question: "Which store?",
      options: [
        { key: "a", label: "SQLite" },
        { key: "b", label: "Postgres" },
      ],
      pick: "a",
      reason: "The store is small.",
    });
    await call("PATCH", `/questions/${decision.id}`, { adr: adrFile });
    const before = await snapshot(call, decision.id, run.id);

    const { status, body } = await call("PATCH", `/questions/${decision.id}`, { adr: null });
    expect(status).toBe(200);
    expect(body).toEqual({ ...decision, adr: null });
    expect(await snapshot(call, decision.id, run.id)).toEqual(before);
  });

  it("rejects an ADR number, a path and a javascript: URL, and keeps the old link", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    await call("PATCH", `/questions/${question.id}`, { adr: adrFile });
    const before = await snapshot(call, question.id, run.id);

    for (const adr of ["0005", "docs/adrs/0005-x.md", "javascript:alert(1)"]) {
      const { status, body } = await call("PATCH", `/questions/${question.id}`, { adr });
      expect(status).toBe(400);
      expect(body.issues).toEqual([{ path: "adr", message: expect.any(String) }]);
    }
    expect((await call("GET", `/questions/${question.id}`)).body.adr).toBe(adrFile);
    expect(await snapshot(call, question.id, run.id)).toEqual(before);
  });

  it("returns 404 for an unknown question", async () => {
    const { call } = setup();
    expect(await call("PATCH", "/questions/missing", { adr: adrFile })).toEqual({
      status: 404,
      body: { error: "question not found" },
    });
  });
});
