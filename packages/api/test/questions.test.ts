import { describe, expect, it } from "vitest";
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

  it("returns 404 when the session does not exist", async () => {
    const { call } = setup();
    expect(await call("POST", "/questions", questionInput("missing"))).toEqual({
      status: 404,
      body: { error: "session not found" },
    });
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
