import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { ApiRequestError, RUN_IS_RUNNING } from "@watchtower/contract";
import { questions, wakeups, watches } from "../src/db/schema.ts";
import type { PGlite, Transaction } from "@electric-sql/pglite";
import type { Client } from "@watchtower/contract";
import { agentRun, decisionInput, issueInput, questionInput, setup } from "./helpers.ts";

async function withRun() {
  const ctx = await setup();
  const run = await agentRun(ctx.client);
  return { ...ctx, run };
}

// A running ops run with a heartbeat: an ops watch is the watch that has no issue (ADR 0038).
async function opsRun(client: Client) {
  const { run } = await client.ops.start({ action: "pull", team: "WT" });
  await client.runs.update(run.id, { status: "running" });
  return client.runs.heartbeat(run.id);
}

describe("questions", () => {
  it("creates an open question with the run ID, and the run stays running", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", questionInput(run.id));
    expect(status).toBe(201);
    expect(body).toMatchObject({
      runId: run.id,
      watchId: run.watchId,
      status: "open",
      answer: null,
      adr: null,
      context: "",
      options: [
        { key: "a", label: "SQLite", description: null },
        { key: "b", label: "Postgres", description: null },
      ],
    });
    // The runner sets the run waiting after the turn ends.
    expect((await call("GET", `/runs/${run.id}`)).body.status).toBe("running");
    expect((await call("GET", `/questions/${body.id}`)).body).toEqual(body);
  });

  it("stores the issue of the watch, and ignores an issue input of an old client", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", { ...questionInput(run.id), issue: "WT-9" });
    expect(status).toBe(201);
    expect(body.issue).toBe("WT-1");
  });

  it("stores an open question with a null issue in an ops watch, and the run stays running", async () => {
    const { call, client } = await setup();
    const run = await opsRun(client);
    const { status, body } = await call("POST", "/questions", { ...questionInput(run.id), issue: "WT-9" });
    expect(status).toBe(201);
    expect(body).toMatchObject({ runId: run.id, watchId: run.watchId, issue: null, status: "open", answer: null });
    expect((await client.runs.get(run.id)).status).toBe("running");

    // The answer wakes the run, as in a watch with an issue. The supervisor gets the wakeup of an ops run (ADR 0017).
    await client.questions.answer(body.id, { optionKey: "b" });
    expect(await client.wakeups.pending({ kind: "ops", team: "WT" })).toEqual([
      expect.objectContaining({ runId: run.id, reason: "question-answered", refId: body.id }),
    ]);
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
    await client.runs.create({ watchId: run.watchId!, kind: "scoping" });
    const question = await client.questions.create(questionInput(run.id));
    expect(question).toMatchObject({ runId: run.id, status: "open" });
    expect((await client.runs.get(run.id)).status).toBe("done");
  });

  it("reopens a done watch for a question of its running run", async () => {
    const { client, db, run } = await withRun();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    await db.update(watches).set({ doneAt: "2026-10-21T12:00:00.000Z" }).where(eq(watches.id, run.watchId!));
    await client.questions.create(questionInput(run.id));
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect((await client.runs.get(run.id)).status).toBe("running");
  });

  // The turn of the question is still live, so a second runner must not start a turn on the session.
  it("refuses the change to running while the turn of the question is live, and wakes the run once it waits", async () => {
    const { call, client, run } = await withRun();
    const question = await client.questions.create(questionInput(run.id));
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    expect(await call("PATCH", `/runs/${run.id}`, { status: "running", error: null })).toEqual({
      status: 409,
      body: { error: RUN_IS_RUNNING },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ runId: run.id, refId: question.id })]);

    // The turn ends: the runner sets the run waiting, and the change to running succeeds.
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.update(run.id, { status: "running", error: null })).status).toBe("running");
  });

  it("rejects a question with a null run and stores nothing, and returns 404 when the run does not exist", async () => {
    const { call, run } = await withRun();
    const { status, body } = await call("POST", "/questions", { ...questionInput(run.id), runId: null });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "runId", message: expect.any(String) }]);
    expect((await call("GET", "/questions")).body).toEqual([]);
    expect((await call("GET", `/runs/${run.id}`)).body.status).toBe("running");
    expect(await call("POST", "/questions", questionInput("missing"))).toEqual({ status: 404, body: { error: "run not found" } });
  });

  it("rejects a question without the run field", async () => {
    const { call } = await setup();
    const { runId: _, ...withoutRun } = questionInput("unused");
    const { status, body } = await call("POST", "/questions", withoutRun);
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "runId", message: expect.any(String) }]);
  });

  it("is refused by the store without a run", async () => {
    const { db } = await setup();
    const { options, ...input } = questionInput("unused");
    await expect(
      db
        .insert(questions)
        .values({
          ...input,
          id: "00000000-0000-4000-8000-000000000001",
          runId: null as unknown as string,
          options: options.map((o) => ({ ...o, description: null })),
          context: "",
          status: "open",
          createdAt: "2026-10-20T10:00:00.000Z",
        }),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/null value in column "run_id" of relation "questions"/) } });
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
    const { call, client, db, run } = await withRun();
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    const q2 = (await call("POST", "/questions", questionInput((await agentRun(client, "WT-2")).id))).body;
    // Fixed times: the order does not depend on the wall clock.
    await db.update(questions).set({ createdAt: "2026-10-21T12:00:00.000Z" }).where(eq(questions.id, q1.id));
    await db.update(questions).set({ createdAt: "2026-10-21T12:00:01.000Z" }).where(eq(questions.id, q2.id));
    await call("POST", `/questions/${q1.id}/answer`, { optionKey: "a" });

    const ids = async (query: string) =>
      (await call("GET", `/questions${query}`)).body.map((q: { id: string }) => q.id);
    expect(await ids("")).toEqual([q2.id, q1.id]);
    expect(await ids("?status=open")).toEqual([q2.id]);
    expect(await ids("?issue=WT-1")).toEqual([q1.id]);
    expect(await ids("?status=answered&issue=WT-2")).toEqual([]);
  });

  it("lists the newest insert first when two questions have the same time", async () => {
    const { call, client, db, run } = await withRun();
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    const q2 = (await call("POST", "/questions", questionInput((await agentRun(client, "WT-2")).id))).body;
    await db
      .update(questions)
      .set({ createdAt: "2026-10-21T12:00:00.000Z" })
      .where(inArray(questions.id, [q1.id, q2.id]));

    const ids = (await call("GET", "/questions")).body.map((q: { id: string }) => q.id);
    expect(ids).toEqual([q2.id, q1.id]);
  });

  it("lists by time before the insert order", async () => {
    const { call, client, db, run } = await withRun();
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    const q2 = (await call("POST", "/questions", questionInput((await agentRun(client, "WT-2")).id))).body;
    await db.update(questions).set({ createdAt: "2026-10-21T12:00:01.000Z" }).where(eq(questions.id, q1.id));
    await db.update(questions).set({ createdAt: "2026-10-21T12:00:00.000Z" }).where(eq(questions.id, q2.id));

    const ids = (await call("GET", "/questions")).body.map((q: { id: string }) => q.id);
    expect(ids).toEqual([q1.id, q2.id]);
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
      via: null,
    });

    const wakeups = (await call("GET", "/wakeups?team=WT")).body;
    expect(wakeups).toEqual([
      {
        id: expect.any(String),
        runId: run.id,
        reason: "question-answered",
        refId: question.id,
        then: null,
        dueAt: null,
        createdAt: expect.any(String),
      },
    ]);

    expect((await call("POST", `/questions/${question.id}/answer`, { optionKey: "b" })).status).toBe(409);
    expect((await call("GET", "/wakeups?team=WT")).body).toHaveLength(1);
  });

  // The answer is the lock of its wakeup: one answer, one wakeup, so one resume.
  it("takes one of two answers that run one after the other, with one wakeup", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;

    const results = await Promise.all([
      call("POST", `/questions/${question.id}/answer`, { optionKey: "a" }),
      call("POST", `/questions/${question.id}/answer`, { optionKey: "b" }),
    ]);
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
    const answered = results.find((r) => r.status === 200)!.body;
    expect((await call("GET", `/questions/${question.id}`)).body.answer.optionKey).toBe(answered.answer.optionKey);
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([
      expect.objectContaining({ runId: run.id, reason: "question-answered", refId: question.id }),
    ]);
  });

  it("validates the answer, and returns 404 for an unknown question", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    expect((await call("POST", `/questions/${question.id}/answer`, { text: " " })).status).toBe(400);
    const unknownOption = await call("POST", `/questions/${question.id}/answer`, { optionKey: "z" });
    expect(unknownOption.status).toBe(400);
    expect(unknownOption.body.issues[0].path).toBe("optionKey");
    expect((await call("GET", `/questions/${question.id}`)).body.status).toBe("open");
    expect((await call("GET", "/questions/missing")).status).toBe(404);
    expect((await call("POST", "/questions/missing/answer", { optionKey: "a" })).status).toBe(404);
  });
});

describe("recorded decisions", () => {
  const decision = decisionInput;

  it("stores an answered question by the agent, without a wakeup or a run change", async () => {
    const { client } = await setup();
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
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await client.questions.list({ status: "answered" })).toEqual([recorded]);
  });

  // As a question, the decision takes the issue of the watch of the run.
  it("stores the issue of the watch, and ignores an issue input of an old client", async () => {
    const { client, call } = await setup();
    const run = await agentRun(client);
    const { status, body } = await call("POST", "/questions/decisions", { ...decision(run.id), issue: "WT-9" });
    expect(status).toBe(201);
    expect(body.issue).toBe("WT-1");
  });

  it("stores a decision with a null issue in an ops watch", async () => {
    const { client, call } = await setup();
    const run = await opsRun(client);
    const { status, body } = await call("POST", "/questions/decisions", { ...decision(run.id), issue: "WT-9" });
    expect(status).toBe(201);
    expect(body).toMatchObject({ runId: run.id, issue: null, status: "answered", answer: { answeredBy: "agent" } });
    expect((await client.runs.get(run.id)).status).toBe("running");
  });

  it("returns the stored decision for a tool call ID it has, and makes no second row", async () => {
    const { client, call } = await setup();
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
    const { client } = await setup();
    const run = await agentRun(client);
    const err = await client.questions.record({ ...decision(run.id), pick: "z" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.status).toBe(400);
    expect(err.body.issues).toEqual([{ path: "pick", message: expect.any(String) }]);
    expect(await client.questions.list()).toEqual([]);
  });

  it("records a decision of an ended run and leaves the run as it is, and returns 404 when the run does not exist", async () => {
    const { client, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await client.runs.create({ watchId: run.watchId!, kind: "scoping" });
    const recorded = await client.questions.record(decision(run.id));
    expect(recorded).toMatchObject({ runId: run.id, status: "answered" });
    expect((await client.runs.get(run.id)).status).toBe("done");
    const err = await client.questions.record(decision("missing")).catch((e) => e);
    expect(err).toMatchObject({ status: 404, message: "run not found" });
  });

  it("still needs a run", async () => {
    const { call } = await setup();
    const { runId: _, ...withoutRun } = decision("unused");
    for (const body of [withoutRun, { ...withoutRun, runId: null }]) {
      const { status, body: error } = await call("POST", "/questions/decisions", body);
      expect(status).toBe(400);
      expect(error.issues).toEqual([{ path: "runId", message: expect.any(String) }]);
    }
  });
});

describe("owner", () => {
  it("stores the owner overseer by default, and the owner user with its reason from the run", async () => {
    const { call, run } = await withRun();
    const plain = (await call("POST", "/questions", questionInput(run.id))).body;
    expect(plain).toMatchObject({ owner: "overseer", ownerReason: null });
    const { status, body } = await call("POST", "/questions", { ...questionInput(run.id), owner: "user", ownerReason: "needs a GitHub token" });
    expect(status).toBe(201);
    expect(body).toMatchObject({ owner: "user", ownerReason: "needs a GitHub token" });
    expect((await call("POST", "/questions", { ...questionInput(run.id), owner: "user" })).status).toBe(400);
  });

  it("escalates an open question to the user, keeps the rest, and filters by owner", async () => {
    const { call, client, run } = await withRun();
    const kept = (await call("POST", "/questions", questionInput(run.id))).body;
    const question = (await call("POST", "/questions", questionInput(run.id))).body;

    const escalated = await client.questions.escalate(question.id, { reason: "the options are evenly balanced" });
    expect(escalated).toEqual({ ...question, owner: "user", ownerReason: "the options are evenly balanced" });
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([]);

    expect((await client.questions.list({ owner: "user" })).map((q) => q.id)).toEqual([question.id]);
    expect((await client.questions.list({ owner: "overseer", waits: true })).map((q) => q.id)).toEqual([kept.id]);
    expect((await call("GET", "/questions?owner=team")).status).toBe(400);
  });

  it("refuses to escalate an answered question, an empty reason, an unknown question and a question of the user", async () => {
    const { call, run } = await withRun();
    const question = (await call("POST", "/questions", questionInput(run.id))).body;
    expect((await call("POST", `/questions/${question.id}/escalate`, { reason: " " })).status).toBe(400);
    await call("POST", `/questions/${question.id}/answer`, { optionKey: "a" });
    expect((await call("POST", `/questions/${question.id}/escalate`, { reason: "a team setting" })).status).toBe(409);
    expect((await call("GET", `/questions/${question.id}`)).body.owner).toBe("overseer");
    expect((await call("POST", "/questions/missing/escalate", { reason: "a team setting" })).status).toBe(404);
    // A question of the user keeps its first reason.
    const ofUser = (await call("POST", "/questions", { ...questionInput(run.id), owner: "user", ownerReason: "needs a GitHub token" })).body;
    expect((await call("POST", `/questions/${ofUser.id}/escalate`, { reason: "a team setting" })).status).toBe(409);
    expect((await call("GET", `/questions/${ofUser.id}`)).body).toMatchObject({ owner: "user", ownerReason: "needs a GitHub token" });
  });
});

describe("ADR link", () => {
  const adrFile = "https://github.com/buzdyk/watchtower/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md";
  const adrPr = "https://github.com/buzdyk/watchtower/pull/12";

  // The question, its run and the wakeups, so a test can check that a link changes none of them.
  async function snapshot(call: Awaited<ReturnType<typeof withRun>>["call"], questionId: string, runId: string) {
    const { adr: _, ...question } = (await call("GET", `/questions/${questionId}`)).body;
    return { question, run: (await call("GET", `/runs/${runId}`)).body.status, wakeups: (await call("GET", "/wakeups?team=WT")).body };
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

  it("rejects an ADR number, a path and a javascript: URL, and keeps the old link, and returns 404 for an unknown question", async () => {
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
    expect(await call("PATCH", "/questions/missing", { adr: adrFile })).toEqual({ status: 404, body: { error: "question not found" } });
  });
});

describe("question writes", () => {
  // The queries of each transaction that match the pattern.
  function queriesMatching(client: PGlite, pattern: RegExp) {
    const seen: string[] = [];
    const transaction = client.transaction.bind(client);
    client.transaction = (<T>(fn: (tx: Transaction) => Promise<T>) =>
      transaction((tx) => {
        const query = tx.query.bind(tx);
        tx.query = (async (text: string, ...rest: unknown[]) => {
          if (pattern.test(text)) seen.push(text);
          return query(text, ...(rest as []));
        }) as Transaction["query"];
        return fn(tx);
      })) as PGlite["transaction"];
    return seen;
  }

  // The runner sets the run waiting after the turn, so a create writes no run.
  it("POST /questions does not write the run", async () => {
    const { client, db } = await setup();
    const run = await opsRun(client);
    const seen = queriesMatching(db.$client, /^update "runs"/);
    await client.questions.create(questionInput(run.id));
    expect(seen).toEqual([]);
  });
});

// A question waits while it is open, its run is not stopped and its watch is not done (questionWaits). GET /feed,
// GET /questions and GET /in-progress use the same rule, and status=open keeps its meaning.
describe("waits", () => {
  // One question for each row of the rule: it waits, its run stopped, its watch is done, it is of a chat
  // (from before ADR 0038), it is answered.
  async function rows() {
    const ctx = await setup();
    const { client, db } = ctx;
    const live = await agentRun(client, "WT-1");
    const waits = await client.questions.create(questionInput(live.id));
    const stoppedRun = await agentRun(client, "WT-2");
    const ofStopped = await client.questions.create(questionInput(stoppedRun.id));
    await client.runs.stop(stoppedRun.id);
    const doneRun = await agentRun(client, "WT-3");
    const ofDone = await client.questions.create(questionInput(doneRun.id));
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, doneRun.watchId!));
    const chatRun = await agentRun(client, null);
    const { question, recommendation } = questionInput(chatRun.id);
    const options = [{ key: "a", label: "SQLite", description: null }];
    await db
      .insert(questions)
      .values({ id: "q-chat", runId: chatRun.id, question, options, recommendation, context: "", status: "open", createdAt: new Date().toISOString() });
    const answeredRun = await agentRun(client, "WT-4");
    const answered = await client.questions.create(questionInput(answeredRun.id));
    await client.questions.answer(answered.id, { optionKey: "a" });
    return { ...ctx, live, waits, ofStopped, ofDone, ofChat: "q-chat", answered, stoppedRun, answeredRun };
  }

  it("is true only for an open question of a run that is not stopped, on a watch that is not done", async () => {
    const { client, waits, ofStopped, ofDone, ofChat, answered } = await rows();
    const byId = new Map((await client.questions.list()).map((q) => [q.id, q]));
    expect(byId.get(waits.id)).toMatchObject({ status: "open", waits: true });
    expect(byId.get(ofStopped.id)).toMatchObject({ status: "open", waits: false });
    expect(byId.get(ofDone.id)).toMatchObject({ status: "open", waits: false });
    expect(byId.get(ofChat)).toMatchObject({ status: "open", waits: false });
    expect(byId.get(answered.id)).toMatchObject({ status: "answered", waits: false });
    expect(await client.questions.get(ofStopped.id)).toMatchObject({ waits: false });
    expect(waits.waits).toBe(true);
  });

  it("waits=true lists only the questions that wait, and status=open still lists each open question", async () => {
    const { call, waits, ofStopped, ofDone, ofChat } = await rows();
    const ids = async (query: string) => (await call("GET", `/questions${query}`)).body.map((q: { id: string }) => q.id).toSorted();
    expect(await ids("?waits=true")).toEqual([waits.id]);
    expect(await ids("?status=open&waits=true")).toEqual([waits.id]);
    expect(await ids("?status=answered&waits=true")).toEqual([]);
    expect(await ids("?status=open")).toEqual([waits.id, ofStopped.id, ofDone.id, ofChat].toSorted());
    expect((await call("GET", "/questions?waits=false")).status).toBe(400);
  });

  it("the client sends waits=true", async () => {
    const { client, waits } = await rows();
    expect((await client.questions.list({ waits: true })).map((q) => q.id)).toEqual([waits.id]);
  });

  it("the feed waiting value agrees with waits for each question", async () => {
    const { client } = await rows();
    const events = (await client.feed({ limit: 200 })).events;
    for (const q of await client.questions.list()) {
      const asked = events.find((e) => e.id === `question:${q.id}-asked`);
      expect(asked?.waiting, q.id).toBe(q.waits);
    }
  });

  it("the in-progress count of a watch counts only the questions that wait", async () => {
    const { client, live, stoppedRun, answeredRun } = await rows();
    const count = async (watchId: string) => (await client.inProgress.list()).find((w) => w.id === watchId)?.openQuestions;
    expect(await count(live.watchId!)).toBe(1);
    expect(await count(stoppedRun.watchId!)).toBe(0);
    expect(await count(answeredRun.watchId!)).toBe(0);
  });

  // reopenForRun keeps a done watch done while another watch of the issue is open: the new question does not wait.
  it("POST /questions gives the waits value of GET when the watch of the run stays done", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client, "WT-5");
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, run.watchId!));
    await db.insert(watches).values({ id: randomUUID(), issue: "WT-5", team: "WT", createdAt: new Date().toISOString() });
    const { status, body } = await call("POST", "/questions", questionInput(run.id));
    expect(status).toBe(201);
    expect(body).toMatchObject({ status: "open", waits: false });
    expect((await call("GET", `/questions/${body.id}`)).body).toEqual(body);
  });

  // The run of the done watch did not stop, so only the waits rule keeps its wakeup out.
  it("an answer to an open question that does not wait is stored, and adds no wakeup", async () => {
    const { call, client, db, waits, ofStopped, ofDone, ofChat } = await rows();
    expect((await client.runs.get(ofDone.runId)).stoppedAt).toBeNull();
    const answeredWakeups = async (refId: string) =>
      (await db.select().from(wakeups).where(eq(wakeups.refId, refId))).filter((w) => w.reason === "question-answered");
    for (const id of [ofStopped.id, ofDone.id, ofChat]) {
      const { status, body } = await call("POST", `/questions/${id}/answer`, { optionKey: "a" });
      expect(status).toBe(200);
      expect(body).toMatchObject({ status: "answered", waits: false });
      expect((await client.questions.get(id)).answer).toMatchObject({ optionKey: "a" });
      expect(await answeredWakeups(id), id).toEqual([]);
    }
    // The control: the answer to the question that waits wakes its run.
    await client.questions.answer(waits.id, { optionKey: "a" });
    expect(await answeredWakeups(waits.id)).toEqual([expect.objectContaining({ runId: waits.runId })]);
  });
});
