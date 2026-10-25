import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { questionInput, sessionInput, setup } from "./helpers.ts";

async function withSession() {
  const ctx = setup();
  const session = (await ctx.call("POST", "/sessions", sessionInput)).body;
  return { ...ctx, session };
}

describe("questions", () => {
  it("creates an open question and sets the session to waiting", async () => {
    const { call, session } = await withSession();
    const { status, body } = await call("POST", "/questions", questionInput(session.id));
    expect(status).toBe(201);
    expect(body).toMatchObject({
      sessionId: session.id,
      status: "open",
      answer: null,
      adr: null,
      context: "",
      options: [
        { key: "a", label: "SQLite", description: null },
        { key: "b", label: "Postgres", description: null },
      ],
    });
    expect((await call("GET", `/sessions/${session.id}`)).body.status).toBe("waiting");
    expect((await call("GET", `/questions/${body.id}`)).body).toEqual(body);
  });

  it("returns the stored question for a tool call ID it has, and makes no second row", async () => {
    const { call, session } = await withSession();
    const input = { ...questionInput(session.id), toolCallId: "toolu_1" };
    const first = await call("POST", "/questions", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/questions", { ...input, question: "Other?" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    await call("POST", "/questions", questionInput(session.id));
    await call("POST", "/questions", questionInput(session.id));
    expect((await call("GET", `/questions?sessionId=${session.id}`)).body).toHaveLength(3);
  });

  it("returns 404 when the session does not exist", async () => {
    const { call } = setup();
    expect(await call("POST", "/questions", questionInput("missing"))).toEqual({
      status: 404,
      body: { error: "session not found" },
    });
  });

  it("creates a question without a session and changes no session", async () => {
    const { call, session } = await withSession();
    const { status, body } = await call("POST", "/questions", { ...questionInput(session.id), sessionId: null });
    expect(status).toBe(201);
    expect(body).toMatchObject({ sessionId: null, status: "open", answer: null });
    expect((await call("GET", `/sessions/${session.id}`)).body.status).toBe("running");
  });

  it("rejects a question without the session field", async () => {
    const { call } = setup();
    const { sessionId: _, ...withoutSession } = questionInput("unused");
    const { status, body } = await call("POST", "/questions", withoutSession);
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "sessionId", message: expect.any(String) }]);
  });

  it("answers a question without a session and makes no wakeup", async () => {
    const { call } = setup();
    const question = (await call("POST", "/questions", { ...questionInput("unused"), sessionId: null })).body;
    const { status, body } = await call("POST", `/questions/${question.id}/answer`, { optionKey: "b", text: "Scale" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ sessionId: null, status: "answered", answer: { optionKey: "b", text: "Scale" } });
    expect((await call("GET", "/wakeups")).body).toEqual([]);
  });

  it("lists the questions of an issue with and without a session", async () => {
    const { client } = setup();
    const session = await client.sessions.create({ ...sessionInput, issue: "WT-86" });
    const withSession = await client.questions.create({ ...questionInput(session.id), issue: "WT-86" });
    const without = await client.questions.create({ ...questionInput(session.id), issue: "WT-86", sessionId: null });
    await client.questions.create({ ...questionInput(session.id), issue: "WT-1", sessionId: null });
    expect((await client.questions.list({ issue: "WT-86" })).map((q) => q.id)).toEqual([without.id, withSession.id]);
  });

  it("rejects a recommendation that is not an option", async () => {
    const { call, session } = await withSession();
    const { status, body } = await call("POST", "/questions", {
      ...questionInput(session.id),
      recommendation: "z",
    });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "recommendation", message: expect.any(String) }]);
  });

  it("lists newest first and filters by status and issue", async () => {
    const { call, session } = await withSession();
    const q1 = (await call("POST", "/questions", questionInput(session.id))).body;
    const q2 = (await call("POST", "/questions", { ...questionInput(session.id), issue: "WT-2" })).body;
    await call("POST", `/questions/${q1.id}/answer`, { optionKey: "a" });

    const ids = async (query: string) =>
      (await call("GET", `/questions${query}`)).body.map((q: { id: string }) => q.id);
    expect(await ids("")).toEqual([q2.id, q1.id]);
    expect(await ids("?status=open")).toEqual([q2.id]);
    expect(await ids("?issue=WT-1")).toEqual([q1.id]);
    expect(await ids("?status=answered&issue=WT-2")).toEqual([]);
  });

  it("filters by session", async () => {
    const { call, session } = await withSession();
    const other = (await call("POST", "/sessions", sessionInput)).body;
    const q1 = (await call("POST", "/questions", questionInput(session.id))).body;
    await call("POST", "/questions", questionInput(other.id));

    const ids = (await call("GET", `/questions?sessionId=${session.id}`)).body.map((q: { id: string }) => q.id);
    expect(ids).toEqual([q1.id]);
  });

  it("answers once, records the user and creates a wakeup", async () => {
    const { call, session } = await withSession();
    const question = (await call("POST", "/questions", questionInput(session.id))).body;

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
        sessionId: session.id,
        reason: "question-answered",
        refId: question.id,
        createdAt: expect.any(String),
      },
    ]);

    expect((await call("POST", `/questions/${question.id}/answer`, { optionKey: "b" })).status).toBe(409);
    expect((await call("GET", "/wakeups")).body).toHaveLength(1);
  });

  it("validates the answer", async () => {
    const { call, session } = await withSession();
    const question = (await call("POST", "/questions", questionInput(session.id))).body;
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
  const decision = (sessionId: string) => ({
    sessionId,
    issue: "WT-1",
    question: "Which store?",
    options: [
      { key: "a", label: "SQLite" },
      { key: "b", label: "Postgres" },
    ],
    pick: "a",
    reason: "The store is small.",
  });

  it("stores an answered question by the agent, without a wakeup or a session change", async () => {
    const { client } = setup();
    const session = await client.sessions.create(sessionInput);

    const recorded = await client.questions.record(decision(session.id));
    expect(recorded).toMatchObject({
      sessionId: session.id,
      status: "answered",
      recommendation: "a",
      context: "",
      answer: { optionKey: "a", text: "The store is small.", answeredBy: "agent", answeredAt: expect.any(String) },
    });

    expect((await client.sessions.get(session.id)).status).toBe("running");
    expect(await client.wakeups.pending()).toEqual([]);
    expect(await client.questions.list({ status: "answered" })).toEqual([recorded]);
  });

  it("returns the stored decision for a tool call ID it has, and makes no second row", async () => {
    const { client, call } = setup();
    const session = await client.sessions.create(sessionInput);
    const input = { ...decision(session.id), toolCallId: "toolu_1" };
    const first = await call("POST", "/questions/decisions", input);
    expect(first.status).toBe(201);
    const again = await call("POST", "/questions/decisions", { ...input, reason: "Other." });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(await client.questions.list({ sessionId: session.id })).toHaveLength(1);
  });

  it("rejects a pick that is not an option", async () => {
    const { client } = setup();
    const session = await client.sessions.create(sessionInput);
    const err = await client.questions.record({ ...decision(session.id), pick: "z" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.status).toBe(400);
    expect(err.body.issues).toEqual([{ path: "pick", message: expect.any(String) }]);
    expect(await client.questions.list()).toEqual([]);
  });

  it("returns 404 when the session does not exist", async () => {
    const { client } = setup();
    const err = await client.questions.record(decision("missing")).catch((e) => e);
    expect(err).toMatchObject({ status: 404, message: "session not found" });
  });

  it("still needs a session", async () => {
    const { call } = setup();
    const { sessionId: _, ...withoutSession } = decision("unused");
    for (const body of [withoutSession, { ...withoutSession, sessionId: null }]) {
      const { status, body: error } = await call("POST", "/questions/decisions", body);
      expect(status).toBe(400);
      expect(error.issues).toEqual([{ path: "sessionId", message: expect.any(String) }]);
    }
  });
});
