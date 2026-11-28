import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ACTIVITY_SUMMARY_MAX, ApiRequestError, type Client, type CreateActivity, type ExchangeCommit, RUN_TURN_OF_OTHER_RUNNER, TRAIL_LINE } from "@watchtower/contract";
import { activity, exchanges, wakeups } from "../src/db/schema.ts";
import { pruneActivity } from "../src/routes/activity.ts";
import { trailOf } from "../src/routes/exchanges.ts";
import { questionInput, setup } from "./helpers.ts";

const RUNNER = randomUUID();
const HEAD = "a".repeat(40);
const LATER = "b".repeat(40);

type Db = Awaited<ReturnType<typeof setup>>["db"];

const tool = (over: Partial<CreateActivity> = {}): CreateActivity => ({
  kind: "tool",
  tool: "Bash",
  summary: "pnpm test",
  status: "ok",
  durationMs: 10,
  inputHash: null,
  outputHash: null,
  toolUseId: null,
  agent: null,
  at: new Date().toISOString(),
  ...over,
});

const commit = (sha: string, subject: string): ExchangeCommit => ({ sha, subject, files: ["src/a.ts"], added: 3, removed: 1 });

// The pending wakeups of the run, the oldest first.
const pendingOf = (db: Db, runId: string) =>
  db
    .select()
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), isNull(wakeups.ackedAt)))
    .orderBy(asc(wakeups.createdAt), asc(wakeups.seq));

async function wakeupOf(db: Db, runId: string) {
  const [row] = await pendingOf(db, runId);
  return row!;
}

// A wakeup of the run that the test writes, for a reason with no simple route in the test.
async function addWakeup(db: Db, runId: string, reason: "review-answered" | "review-disputed") {
  const [row] = await db
    .insert(wakeups)
    .values({ id: randomUUID(), runId, reason, refId: randomUUID(), createdAt: new Date().toISOString() })
    .returning();
  return row!;
}

// A claimed run of a new watch on WT-1. Its agent has a session, so a user message gets a chat-reply wakeup.
async function claimed(client: Client, prompt?: string) {
  await client.watches.create({ issue: "WT-1", ...(prompt !== undefined && { prompt }) }, { team: "WT" });
  const run = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
  await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
  return run;
}

// The open exchanges of the run.
const openOf = (db: Db, runId: string) => db.select().from(exchanges).where(and(eq(exchanges.runId, runId), isNull(exchanges.endedAt)));

// A turn of a user message on the run: the message, the change to running with its wakeup, the ack.
async function messageTurn(client: Client, db: Db, watchId: string, runId: string, text: string, more: { head?: string; chatBefore?: { status: "waiting" | "done" | "failed"; error: null } } = {}) {
  await client.watches.addMessage(watchId, { text });
  const wakeup = await wakeupOf(db, runId);
  const run = await client.runs.update(runId, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, ...more });
  await client.wakeups.ack(wakeup.id);
  return run;
}

describe("the exchanges of a run", () => {
  it("the first turn is a start exchange on the prompt, with the facts of the turn", async () => {
    const { client } = await setup();
    const run = await claimed(client, "Store the runs");
    await client.runs.addActivity(run.id, tool());
    await client.runs.addActivity(run.id, tool({ status: "error" }));
    await client.runs.addActivity(run.id, tool({ status: "denied", summary: "git push" }));
    await client.runs.addActivity(run.id, tool({ tool: "Edit", summary: "src/a.ts" }));
    await client.runs.addActivity(run.id, tool({ tool: "Write", summary: "src/b.ts" }));
    await client.runs.addActivity(run.id, tool({ tool: "Edit", summary: "src/a.ts" }));
    await client.runs.addActivity(run.id, tool({ tool: "Edit", summary: "src/c.ts", status: "error" }));
    await client.runs.addActivity(run.id, tool({ tool: "NotebookEdit", summary: "n.ipynb" }));
    await client.runs.addActivity(run.id, tool({ tool: "MultiEdit", summary: "src/d.ts" }));
    await client.runs.addActivity(run.id, { kind: "stop", at: new Date().toISOString() });
    await client.runs.addMessage(run.id, { text: "I read the code." });
    await client.runs.addMessage(run.id, { text: "Done." });
    // Before the end, the exchange is open: the list does not have it.
    expect(await client.runs.exchanges(run.id)).toEqual([]);
    const done = await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange, ...rest] = await client.runs.exchanges(run.id);
    expect(rest).toEqual([]);
    expect(exchange).toEqual({
      id: expect.any(String),
      runId: run.id,
      watchId: run.watchId,
      chatId: null,
      seq: 1,
      input: "start",
      inputText: "Store the runs",
      replyText: "I read the code.\n\nDone.",
      facts: {
        toolCalls: 9,
        toolErrors: 2,
        denied: 1,
        filesEdited: ["src/a.ts", "src/b.ts", "n.ipynb", "src/d.ts"],
        subagents: 0,
        durationMs: Date.parse(done.statusAt) - Date.parse(run.claimedAt!),
        trail: [
          "Bash pnpm test",
          "Bash ✗ pnpm test",
          "Bash ✗ git push",
          "Edit src/a.ts",
          "Write src/b.ts",
          "Edit src/a.ts",
          "Edit ✗ src/c.ts",
          "NotebookEdit n.ipynb",
          "MultiEdit src/d.ts",
        ],
        commits: null,
        partial: false,
      },
      end: "done",
      startedAt: run.claimedAt,
      endedAt: done.statusAt,
    });
  });

  it("a run that starts from the issue only has an empty inputText", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ input: "start", inputText: "" }]);
  });

  it("a chat-reply turn is a message exchange on the user message, and a turn that ends waiting with no question is a reply", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await messageTurn(client, db, run.watchId!, run.id, "Use Postgres", { chatBefore: { status: "waiting", error: null } });
    await client.runs.addMessage(run.id, { text: "OK." });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([
      { seq: 1, input: "start", end: "reply", replyText: "" },
      { seq: 2, input: "message", inputText: "Use Postgres", replyText: "OK.", end: "reply" },
    ]);
  });

  it("a second user message while a turn runs is its own exchange, in the next chat-reply turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.watches.addMessage(run.watchId!, { text: "First" });
    await client.watches.addMessage(run.watchId!, { text: "Second" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    for (const wakeup of await pendingOf(db, run.id)) {
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
      await client.wakeups.ack(wakeup.id);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    }
    expect((await client.runs.exchanges(run.id)).map((e) => [e.seq, e.input, e.inputText])).toEqual([
      [1, "start", ""],
      [2, "message", "First"],
      [3, "message", "Second"],
    ]);
  });

  it("a question-answered turn is an answer exchange with each question of the turn and its answer, in order", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    const second = await client.questions.create({ ...questionInput(run.id), question: "Which port?" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(first.id, { optionKey: "b" });
    await client.questions.answer(second.id, { optionKey: null, text: "5432" });
    const [wakeup, other] = await pendingOf(db, run.id);
    // The batch gives the answers in another order: the input keeps the order of the questions.
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: other!.id, wakeupIds: [other!.id, wakeup!.id], runner: RUNNER });
    await client.wakeups.ack(wakeup!.id);
    await client.wakeups.ack(other!.id);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([
      { seq: 1, input: "start", end: "question" },
      { seq: 2, input: "answer", inputText: "Question: Which store?\nAnswer: Postgres\n\nQuestion: Which port?\nAnswer: 5432", end: "done" },
    ]);
  });

  it("a change to running with no wakeupIds delivers only its wakeup", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    const second = await client.questions.create({ ...questionInput(run.id), question: "Which port?" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(first.id, { optionKey: "b" });
    await client.questions.answer(second.id, { optionKey: null, text: "5432" });
    const [wakeup] = await pendingOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER });
    expect((await openOf(db, run.id)).map((e) => e.inputText)).toEqual(["Question: Which store?\nAnswer: Postgres"]);
  });

  it("an answer whose ack failed is not in the input of a later exchange that does not deliver it", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    const second = await client.questions.create({ ...questionInput(run.id), question: "Which port?" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(first.id, { optionKey: "b" });
    await client.questions.answer(second.id, { optionKey: null, text: "5432" });
    const [wakeup, other] = await pendingOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, wakeupIds: [wakeup!.id, other!.id], runner: RUNNER });
    // The ack of the second answer fails: its wakeup stays pending.
    await client.wakeups.ack(wakeup!.id);
    const third = await client.questions.create({ ...questionInput(run.id), question: "Which host?" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(third.id, { optionKey: null, text: "db.local" });
    const next = (await pendingOf(db, run.id)).find((w) => w.refId === third.id)!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: next.id, wakeupIds: [next.id], runner: RUNNER });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect((await client.runs.exchanges(run.id)).map((e) => e.inputText)).toEqual([
      "",
      "Question: Which store?\nAnswer: Postgres\n\nQuestion: Which port?\nAnswer: 5432",
      "Question: Which host?\nAnswer: db.local",
    ]);
  });

  it("ignores an ID of wakeupIds that is not a pending wakeup of the run", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    const second = await client.questions.create({ ...questionInput(run.id), question: "Which port?" });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(first.id, { optionKey: "b" });
    await client.questions.answer(second.id, { optionKey: null, text: "5432" });
    const [wakeup, acked] = await pendingOf(db, run.id);
    await client.wakeups.ack(acked!.id);
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    const other = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    const foreign = await client.questions.create({ ...questionInput(other.id), question: "Which host?" });
    await client.runs.update(other.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(foreign.id, { optionKey: "a" });
    const [theirs] = await pendingOf(db, other.id);
    const ids = [wakeup!.id, acked!.id, theirs!.id, randomUUID()];
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup!.id, wakeupIds: ids, runner: RUNNER });
    expect((await openOf(db, run.id)).map((e) => e.inputText)).toEqual(["Question: Which store?\nAnswer: Postgres"]);
  });

  it("a retry of the change to running with wakeupIds gives the run as it is, and opens no second exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(question.id, { optionKey: "b" });
    const wakeup = await wakeupOf(db, run.id);
    const change = { status: "running" as const, error: null, wakeupId: wakeup.id, wakeupIds: [wakeup.id], runner: RUNNER };
    const started = await client.runs.update(run.id, change);
    const again = await client.runs.update(run.id, change);
    expect(again.statusAt).toBe(started.statusAt);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect((await client.runs.exchanges(run.id)).map((e) => e.input)).toEqual(["start", "answer"]);
  });

  it("refuses wakeupIds without wakeupId, with another first ID, or empty", async () => {
    const { call } = await setup();
    const [a, b] = [randomUUID(), randomUUID()];
    for (const body of [
      { status: "running", wakeupIds: [a] },
      { status: "running", wakeupId: a, wakeupIds: [b, a] },
      { status: "running", wakeupId: a, wakeupIds: [] },
    ]) {
      expect((await call("PATCH", "/runs/x", body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("a cut turn with answers closes the open exchange as question when the batch answers a question of it, and opens an answer exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.addActivity(run.id, tool({ summary: "before the cut" }));
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await client.questions.answer(question.id, { optionKey: "b" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id, answer.id], runner: RUNNER });
    await client.runs.addActivity(run.id, tool({ summary: "after the cut" }));
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const list = await client.runs.exchanges(run.id);
    expect(list).toMatchObject([
      { seq: 1, input: "start", end: "question" },
      { seq: 2, input: "answer", inputText: "Question: Which store?\nAnswer: Postgres", end: "done" },
    ]);
    expect(list.map((e) => e.facts.trail)).toEqual([["Bash before the cut"], ["Bash after the cut"]]);
  });

  it("a cut turn with answers of an earlier exchange closes the open exchange as reply, and opens an answer exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await messageTurn(client, db, run.watchId!, run.id, "Hi", { chatBefore: { status: "waiting", error: null } });
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await client.questions.answer(question.id, { optionKey: "b" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id, answer.id], runner: RUNNER });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([
      { seq: 1, input: "start", end: "question" },
      { seq: 2, input: "message", inputText: "Hi", end: "reply" },
      { seq: 3, input: "answer", inputText: "Question: Which store?\nAnswer: Postgres", end: "done" },
    ]);
  });

  it("a cut turn with answers and no open exchange opens an answer exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const review = await addWakeup(db, run.id, "review-answered");
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: review.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
    await client.wakeups.ack(review.id);
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    expect(await openOf(db, run.id)).toEqual([]);
    const restart = await wakeupOf(db, run.id);
    await client.questions.answer(question.id, { optionKey: "b" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id, answer.id], runner: RUNNER });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([
      { seq: 1, input: "start", end: "question" },
      { seq: 2, input: "answer", inputText: "Question: Which store?\nAnswer: Postgres", end: "done" },
    ]);
  });

  it("a cut turn stays the same exchange: interrupted keeps it open, and the end of the resumed turn closes it", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.addActivity(run.id, tool({ summary: "before the cut" }));
    const interrupted = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    expect(await openOf(db, run.id)).toHaveLength(1);
    // A gap while the run waits for a runner: it is not running time of the turn.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const restart = await wakeupOf(db, run.id);
    const resumed = await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id], runner: RUNNER });
    await client.wakeups.ack(restart.id);
    await client.runs.addActivity(run.id, tool({ summary: "after the cut" }));
    const done = await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange, ...rest] = await client.runs.exchanges(run.id);
    expect(rest).toEqual([]);
    expect(exchange).toMatchObject({ seq: 1, input: "start", end: "done", startedAt: run.claimedAt, endedAt: done.statusAt });
    expect(exchange!.facts.trail).toEqual(["Bash before the cut", "Bash after the cut"]);
    expect(exchange!.facts.durationMs).toBe(
      Date.parse(interrupted.statusAt) - Date.parse(run.claimedAt!) + Date.parse(done.statusAt) - Date.parse(resumed.statusAt),
    );
  });

  it("a turn of a cut wakeup with no open exchange is not an exchange, and nor is a review turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    for (const reason of ["review-answered", "review-disputed"] as const) {
      const review = await addWakeup(db, run.id, reason);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: review.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
      await client.wakeups.ack(review.id);
      expect(await openOf(db, run.id)).toEqual([]);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
      await client.wakeups.ack(restart.id);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    }
    expect((await client.runs.exchanges(run.id)).map((e) => e.input)).toEqual(["start"]);
  });

  it("a run that goes back to the queue before its agent works drops the open exchange, and the next claim opens it again", async () => {
    const { client, db } = await setup();
    const run = await claimed(client, "Go");
    const queued = await client.runs.update(run.id, { status: "queued", heldBy: ["WT-9"] });
    expect(await openOf(db, run.id)).toEqual([]);
    expect(queued.exchangeHead).toBeNull();
    await client.runs.update(run.id, { heldBy: [] });
    const again = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ seq: 1, input: "start", inputText: "Go", startedAt: again.claimedAt }]);
  });

  it("a message turn put back before its agent starts leaves no exchange, and the next turn of the message records one", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const wakeup = await wakeupOf(db, run.id);
    const chatBefore = { status: "waiting" as const, error: null };
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, chatBefore, head: HEAD });
    // The stop before the turn: no ack, and the put back to the status before the change to running.
    const back = await client.runs.update(run.id, { status: "waiting", error: null, runner: RUNNER, putBack: true });
    expect(back.exchangeHead).toBeNull();
    expect(await openOf(db, run.id)).toEqual([]);
    expect((await client.runs.exchanges(run.id)).map((e) => e.input)).toEqual(["start"]);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, chatBefore });
    await client.wakeups.ack(wakeup.id);
    await client.runs.addMessage(run.id, { text: "OK." });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([
      { seq: 1, input: "start" },
      { seq: 2, input: "message", inputText: "Use Postgres", replyText: "OK.", end: "reply" },
    ]);
  });

  it("an interrupt that puts back a message turn drops its exchange and reopens the cut exchange, and one that puts back a cut turn keeps the exchange open", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true });
    expect((await openOf(db, run.id)).map((e) => e.input)).toEqual(["start"]);
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const reply = (await pendingOf(db, run.id)).find((w) => w.reason === "chat-reply")!;
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER });
    expect((await openOf(db, run.id)).map((e) => e.input)).toEqual(["message"]);
    // The change to running closed the cut exchange: the put back opens it again.
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true });
    expect((await openOf(db, run.id)).map((e) => e.input)).toEqual(["start"]);
  });

  it("a give-back ack of the wakeup of the running turn drops its exchange, with or without refused, and the failed end closes none", async () => {
    for (const refused of [false, true]) {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
      await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
      const wakeup = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, head: HEAD });
      await client.wakeups.ack(wakeup.id, { delivered: false, ...(refused && { refused: true }) });
      expect(await openOf(db, run.id), `refused ${refused}`).toEqual([]);
      expect((await client.runs.get(run.id)).exchangeHead).toBeNull();
      await client.runs.update(run.id, { status: "failed", error: "The PR check failed.", runner: RUNNER });
      expect((await client.runs.exchanges(run.id)).map((e) => e.input)).toEqual(["start"]);
    }
  });

  it("a refused chat-reply turn and a delivered later turn of the same message give one message exchange, with the end of the later turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const wakeup = await wakeupOf(db, run.id);
    const chatBefore = { status: "waiting" as const, error: null };
    // The runner ends a refused chat turn in the status of its chatBefore.
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, chatBefore });
    await client.wakeups.ack(wakeup.id, { delivered: false });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    // The next message wakes the run for each message that waits: the given back one first.
    await client.watches.addMessage(run.watchId!, { text: "And port 5432" });
    const [again] = await pendingOf(db, run.id);
    expect(again!.refId).toBe(wakeup.refId);
    const resumed = await client.runs.update(run.id, { status: "running", error: null, wakeupId: again!.id, runner: RUNNER, chatBefore });
    await client.wakeups.ack(again!.id);
    await client.runs.addMessage(run.id, { text: "OK." });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const exchanges = await client.runs.exchanges(run.id);
    expect(exchanges.filter((e) => e.inputText === "Use Postgres")).toMatchObject([
      { seq: 2, input: "message", replyText: "OK.", end: "reply", startedAt: resumed.statusAt },
    ]);
    expect(exchanges.map((e) => e.input)).toEqual(["start", "message"]);
  });

  it("a refused question-answered turn, and a refused first turn of a claim, keep their failed exchange", async () => {
    const first = await setup();
    const run = await claimed(first.client);
    await first.client.runs.update(run.id, { status: "failed", error: "The PR check failed.", runner: RUNNER });
    expect((await first.client.runs.exchanges(run.id)).map((e) => [e.input, e.end])).toEqual([["start", "failed"]]);
    const { client, db } = await setup();
    const other = await claimed(client);
    const question = await client.questions.create(questionInput(other.id));
    await client.runs.update(other.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(question.id, { optionKey: "b" });
    const wakeup = await wakeupOf(db, other.id);
    await client.runs.update(other.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER });
    await client.wakeups.ack(wakeup.id, { delivered: false, refused: true });
    expect((await openOf(db, other.id)).map((e) => e.input)).toEqual(["answer"]);
    await client.runs.update(other.id, { status: "failed", error: "The PR check failed.", runner: RUNNER });
    expect((await client.runs.exchanges(other.id)).map((e) => [e.input, e.end])).toEqual([
      ["start", "question"],
      ["answer", "failed"],
    ]);
  });

  it("a give-back ack of a chat-reply wakeup that is not of the running turn changes no exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.watches.addMessage(run.watchId!, { text: "First" });
    await client.watches.addMessage(run.watchId!, { text: "Second" });
    const [first, second] = await pendingOf(db, run.id);
    // turnWakeupId is another wakeup.
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: first!.id, runner: RUNNER });
    await client.wakeups.ack(second!.id, { delivered: false });
    expect((await openOf(db, run.id)).map((e) => e.inputText)).toEqual(["First"]);
    // The run is not running: interrupted keeps turnWakeupId.
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    await client.wakeups.ack(first!.id, { delivered: false });
    expect((await openOf(db, run.id)).map((e) => e.inputText)).toEqual(["First"]);
  });

  it("a delivered ack, or a second ack, of the wakeup of the running turn changes no exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const wakeup = await wakeupOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER, head: HEAD });
    await client.wakeups.ack(wakeup.id);
    await client.wakeups.ack(wakeup.id, { delivered: false });
    expect((await openOf(db, run.id)).map((e) => e.inputText)).toEqual(["Use Postgres"]);
    expect((await client.runs.get(run.id)).exchangeHead).toBe(HEAD);
  });

  it("refuses putBack with a status other than waiting, done or failed, and on a resumeAt or drained interrupt", async () => {
    const { call } = await setup();
    for (const body of [{ putBack: true }, { status: "running", putBack: true }, { status: "queued", putBack: true }]) {
      expect((await call("PATCH", "/runs/x", body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const more of [{ drained: true }, { resumeAt: "2026-11-27T10:00:00.000Z" }]) {
      expect((await call("POST", "/runs/x/interrupt", { reason: "r", putBack: true, ...more })).status, JSON.stringify(more)).toBe(400);
    }
  });

  it("a message of a subagent is not in replyText, and each subagent-start counts", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    const agent = { id: "agent-1", type: "Explore" };
    await client.runs.addActivity(run.id, { kind: "subagent-start", agent, at: new Date().toISOString() });
    await client.runs.addActivity(run.id, tool({ tool: "Read", summary: "src/a.ts", agent }));
    await client.runs.addActivity(run.id, { kind: "subagent-stop", agent, at: new Date().toISOString() });
    await client.runs.addActivity(run.id, { kind: "subagent-start", agent: { id: "agent-2", type: "Explore" }, at: new Date().toISOString() });
    await client.runs.addMessage(run.id, { text: "The subagent found it.", subagent: { id: "toolu_9", label: "Find it" } });
    await client.runs.addMessage(run.id, { text: "Found it." });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    expect(exchange!.replyText).toBe("Found it.");
    expect(exchange!.facts).toMatchObject({ subagents: 2, toolCalls: 1, trail: ["[Explore] Read src/a.ts"] });
  });

  it("a note of the runner is not in replyText", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    const note = await client.runs.addMessage(run.id, { text: "Your message waits: the run is running.", note: true });
    // Message shows the note, so the web can leave it out of the mark control.
    expect(note.note).toBe(true);
    const reply = await client.runs.addMessage(run.id, { text: "Done." });
    expect(reply.note).toBe(false);
    expect((await client.watches.messages(run.watchId!)).map((m) => m.note)).toEqual([true, false]);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    expect(exchange!.replyText).toBe("Done.");
  });

  it("a question of the turn that is open at the end makes the end question; a question of an earlier turn does not", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const earlier = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await messageTurn(client, db, run.watchId!, run.id, "Hi", { chatBefore: { status: "waiting", error: null } });
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect((await client.runs.exchanges(run.id)).map((e) => e.end)).toEqual(["question", "reply"]);
    expect((await client.questions.get(earlier.id)).status).toBe("open");
  });

  it("a failed end is failed, and a failed end that closes the open questions is failed too", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "failed", error: "Broke.", closeQuestions: "No run reads this.", runner: RUNNER });
    expect((await client.runs.exchanges(run.id)).map((e) => e.end)).toEqual(["failed"]);
  });

  it("a stop of the user is failed, also with an open question of the turn", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    await client.questions.create(questionInput(run.id));
    const stopped = await client.runs.stop(run.id);
    expect(stopped.exchangeHead).toBeNull();
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ end: "failed", endedAt: stopped.statusAt }]);
  });

  it("the interrupt limit is failed, also with an open question of the turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.questions.create(questionInput(run.id));
    for (let i = 0; i < 3; i++) {
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
      await client.wakeups.ack(restart.id);
    }
    const failed = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    expect(failed.status).toBe("failed");
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ seq: 1, end: "failed" }]);
  });

  it("the interrupt that fails the run at the limit gives its commits to the exchange; an interrupt that does not fail it does not", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const early = [commit(HEAD, "Early")];
    for (let i = 0; i < 3; i++) {
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, commits: early });
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
      await client.wakeups.ack(restart.id);
    }
    const commits = [commit(LATER, "Store the runs")];
    const failed = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, commits });
    expect(failed.status).toBe("failed");
    expect((await client.runs.exchanges(run.id)).map((e) => e.facts.commits)).toEqual([commits]);
  });

  it("a chat turn that ends in its chatBefore status is a reply", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    await messageTurn(client, db, run.watchId!, run.id, "Why?", { chatBefore: { status: "done", error: null } });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect((await client.runs.exchanges(run.id)).map((e) => [e.input, e.end])).toEqual([
      ["start", "done"],
      ["message", "reply"],
    ]);
  });

  it("an exchange keeps its facts after the activity of the turn is older than the retention", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.addActivity(run.id, tool());
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const before = await client.runs.exchanges(run.id);
    await pruneActivity(db, 1, Date.now() + 2 * 86_400_000);
    expect(await client.runs.activity(run.id)).toEqual([]);
    expect(await client.runs.exchanges(run.id)).toEqual(before);
    expect(before[0]!.facts.trail).toEqual(["Bash pnpm test"]);
  });

  it("a cut exchange keeps the facts of its first part after a prune while it is open", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.addActivity(run.id, tool({ summary: "before the cut" }));
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    await pruneActivity(db, 1, Date.now() + 2 * 86_400_000);
    const restart = await wakeupOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
    await client.wakeups.ack(restart.id);
    await client.runs.addActivity(run.id, tool({ summary: "after the cut" }));
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    expect(exchange!.facts.toolCalls).toBe(2);
    expect(exchange!.facts.trail).toEqual(["Bash before the cut", "Bash after the cut"]);
  });

  it("a prune deletes the old rows outside an open exchange and keeps the rows of the open exchange", async () => {
    const { client, db } = await setup();
    const closed = await claimed(client);
    await client.runs.addActivity(closed.id, tool());
    await client.runs.update(closed.id, { status: "done", runner: RUNNER });
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    const cut = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    await client.runs.addActivity(cut.id, tool({ summary: "before the cut" }));
    await client.runs.addActivity(cut.id, tool({ summary: "also before the cut" }));
    await client.runs.interrupt(cut.id, "Restarted.", { runner: RUNNER });
    await pruneActivity(db, 1, Date.now() + 2 * 86_400_000);
    const rowsOf = async (runId: string) => (await db.select().from(activity).where(eq(activity.runId, runId))).length;
    expect(await rowsOf(closed.id)).toBe(0);
    expect(await rowsOf(cut.id)).toBe(2);
  });

  it("a turn with more tool activity than the trail limit keeps the first 20 and the last 80 lines", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    for (let i = 1; i <= 105; i++) await client.runs.addActivity(run.id, tool({ summary: `step ${i}` }));
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    const trail = exchange!.facts.trail;
    expect(exchange!.facts.toolCalls).toBe(105);
    expect(trail).toHaveLength(101);
    expect(trail.slice(19, 22)).toEqual(["Bash step 20", "… 5 more …", "Bash step 26"]);
    expect(trail.at(-1)).toBe("Bash step 105");
    expect(trailOf(["a", "b"])).toEqual(["a", "b"]);
    // The trail limit itself: no line for the lines between.
    const hundred = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    expect(trailOf(hundred)).toEqual(hundred);
  });

  it("a line of the trail longer than the line limit ends in … at 200 characters", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    const summary = "x".repeat(ACTIVITY_SUMMARY_MAX);
    await client.runs.addActivity(run.id, tool({ summary }));
    await client.runs.addActivity(run.id, tool({ summary: "y".repeat(TRAIL_LINE - "Bash ".length) }));
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    const [cut, whole] = exchange!.facts.trail;
    expect(cut).toBe(`Bash ${summary.slice(0, TRAIL_LINE - "Bash ".length - 1)}…`);
    expect(cut).toHaveLength(TRAIL_LINE);
    // A line at the limit stays whole.
    expect(whole).toBe(`Bash ${"y".repeat(TRAIL_LINE - "Bash ".length)}`);
  });

  it("the cut of a line of the trail does not keep half of a character", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    // The emoji is code units 198 and 199 of the line: the cut at 199 units comes between its two halves.
    const before = "x".repeat(TRAIL_LINE - 2 - "Bash ".length);
    await client.runs.addActivity(run.id, tool({ summary: `${before}😀${"z".repeat(5)}` }));
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const [exchange] = await client.runs.exchanges(run.id);
    const [cut] = exchange!.facts.trail;
    expect(cut).toBe(`Bash ${before}…`);
    expect(cut).not.toMatch(/[\uD800-\uDFFF]/);
  });

  it("a run with a worktree keeps the HEAD of the open exchange, and its end gets the commits", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    // The runner sends the HEAD of the worktree after the claim.
    expect((await client.runs.update(run.id, { worktree: "/repo/.worktrees/wt-1", head: HEAD })).exchangeHead).toBe(HEAD);
    // A second write does not move the HEAD of the open exchange.
    expect((await client.runs.update(run.id, { head: LATER })).exchangeHead).toBe(HEAD);
    const commits = [commit(LATER, "Store the runs"), commit("c".repeat(40), "Merge origin/main")];
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER, commits });
    expect(waiting.exchangeHead).toBeNull();
    // A turn that opens an exchange takes the HEAD of its change to running.
    const running = await messageTurn(client, db, run.watchId!, run.id, "Go on", { head: LATER, chatBefore: { status: "waiting", error: null } });
    expect(running.exchangeHead).toBe(LATER);
    await client.runs.update(run.id, { status: "done", runner: RUNNER, commits: [] });
    expect((await client.runs.exchanges(run.id)).map((e) => e.facts.commits)).toEqual([commits, []]);
    expect((await client.runs.get(run.id)).exchangeHead).toBeNull();
  });

  it("a new runner that resumes a cut turn reads the HEAD of the start of the exchange", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { head: HEAD });
    const interrupted = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    expect(interrupted.exchangeHead).toBe(HEAD);
    const restart = await wakeupOf(db, run.id);
    const resumed = await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: randomUUID(), head: LATER });
    expect(resumed.exchangeHead).toBe(HEAD);
  });

  it("a run with no worktree has no HEAD and no commits", async () => {
    const { client } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER, commits: [] });
    const [exchange] = await client.runs.exchanges(run.id);
    expect(exchange!.facts.commits).toEqual([]);
    expect((await client.runs.get(run.id)).exchangeHead).toBeNull();
  });

  it("a chat run records its exchanges with its chat", async () => {
    const { client } = await setup();
    const { run, chat } = await client.chats.start({ prompt: "Look into the logs" });
    await client.runs.claim({ runner: RUNNER, team: "WT", chat: true });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ watchId: null, chatId: chat.id, input: "start", inputText: "Look into the logs" }]);
  });

  // The commits have a not-known state, null: [] is no commits.
  describe("commits that are not known", () => {
    const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);
    async function expect409(promise: Promise<unknown>, message: string) {
      const err = await errorOf(promise);
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err).toMatchObject({ status: 409, message });
    }
    const commitsOf = async (client: Client, runId: string) => (await client.runs.exchanges(runId)).map((e) => e.facts.commits);

    it("an end with commits null stores null, and an end with no commits key stores null too", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { worktree: "/repo/.worktrees/wt-1" });
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER, commits: null });
      await messageTurn(client, db, run.watchId!, run.id, "Go on", { chatBefore: { status: "waiting", error: null } });
      // An older runner sends no key.
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      expect(await commitsOf(client, run.id)).toEqual([null, null]);
    });

    it("an interrupt that fails the run with commits null, or with no commits key, stores null", async () => {
      for (const commits of [null, undefined]) {
        const { client, db } = await setup();
        const run = await claimed(client);
        for (let i = 0; i < 3; i++) {
          await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
          const restart = await wakeupOf(db, run.id);
          await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
          await client.wakeups.ack(restart.id);
        }
        // The heartbeat check sends no runner and no commits.
        const failed = await client.runs.interrupt(run.id, "Restarted.", commits === null ? { runner: RUNNER, commits } : {});
        expect(failed.status).toBe("failed");
        expect(await commitsOf(client, run.id)).toEqual([null]);
      }
    });

    it("a stop closes the open exchange with commits null, and the runner of the turn sets them with PUT", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      const stopped = await client.runs.stop(run.id);
      expect(await commitsOf(client, run.id)).toEqual([null]);
      const commits = [commit(LATER, "Store the runs")];
      const exchange = await client.runs.exchangeCommits(run.id, { runner: RUNNER, commits });
      expect(exchange).toMatchObject({ runId: run.id, seq: 1, end: "failed", endedAt: stopped.statusAt, facts: { commits } });
      expect(await commitsOf(client, run.id)).toEqual([commits]);
      await expect409(client.runs.exchangeCommits(run.id, { runner: RUNNER, commits: [] }), "the exchange has commits");
      expect(await commitsOf(client, run.id)).toEqual([commits]);
    });

    it("a PUT of [] sets no commits on the stopped exchange", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      await client.runs.stop(run.id);
      await client.runs.exchangeCommits(run.id, { runner: RUNNER, commits: [] });
      expect(await commitsOf(client, run.id)).toEqual([[]]);
    });

    it("refuses a PUT from a runner that is not the runner of the stopped turn", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      await client.runs.stop(run.id);
      await expect409(client.runs.exchangeCommits(run.id, { runner: randomUUID(), commits: [] }), RUN_TURN_OF_OTHER_RUNNER);
      expect(await commitsOf(client, run.id)).toEqual([null]);
    });

    it("refuses a PUT on a run that is not stopped, and on a run whose stop closed no exchange", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      await expect409(client.runs.exchangeCommits(run.id, { runner: RUNNER, commits: [] }), "the run is not stopped");
      // A waiting run has no open exchange: the stop closes none.
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER, commits: null });
      await client.runs.stop(run.id);
      await expect409(client.runs.exchangeCommits(run.id, { runner: RUNNER, commits: [] }), "the stop of the run closed no exchange");
      expect(await commitsOf(client, run.id)).toEqual([null]);
    });

    it("a stop of an interrupted run keeps the commits null: the run has no turn of a runner", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      await client.runs.stop(run.id);
      expect(await commitsOf(client, run.id)).toEqual([null]);
      await expect409(client.runs.exchangeCommits(run.id, { runner: RUNNER, commits: [] }), RUN_TURN_OF_OTHER_RUNNER);
      expect(await commitsOf(client, run.id)).toEqual([null]);
    });

    it("a PUT on a run that does not exist gets 404, and a body with no runner gets 400", async () => {
      const { call } = await setup();
      expect((await call("PUT", "/runs/x/exchange-commits", { runner: RUNNER, commits: [] })).status).toBe(404);
      expect((await call("PUT", "/runs/x/exchange-commits", { commits: [] })).status).toBe(400);
    });
  });

  it("refuses commits without an end status, and head with another status", async () => {
    const { call } = await setup();
    expect((await call("PATCH", "/runs/x", { commits: [] })).status).toBe(400);
    expect((await call("PATCH", "/runs/x", { status: "done", head: HEAD })).status).toBe(400);
  });

  // The runner sends activityPartial when the wait for the activity posts at the end of a turn timed out (WT-1029).
  describe("partial facts", () => {
    const partialOf = async (client: Client, runId: string) => (await client.runs.exchanges(runId)).map((e) => e.facts.partial);

    // An interrupt of the running run, then the change to running of its restart turn.
    async function cut(client: Client, db: Db, runId: string, more: { activityPartial?: true; putBack?: true } = {}) {
      await client.runs.interrupt(runId, "Restarted.", { runner: RUNNER, ...more });
      const restart = await wakeupOf(db, runId);
      await client.runs.update(runId, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
      await client.wakeups.ack(restart.id);
    }

    it("an end with no activityPartial closes the exchange with partial false", async () => {
      const { client } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      expect(await partialOf(client, run.id)).toEqual([false]);
    });

    it("an end to waiting, done or failed with activityPartial closes the exchange with partial true", async () => {
      for (const status of ["waiting", "done", "failed"] as const) {
        const { client } = await setup();
        const run = await claimed(client);
        await client.runs.update(run.id, { status, error: null, runner: RUNNER, activityPartial: true });
        expect(await partialOf(client, run.id)).toEqual([true]);
      }
    });

    it("an interrupt with activityPartial marks the open exchange, and the resumed turn closes it with partial true", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, activityPartial: true });
      expect((await openOf(db, run.id)).map((e) => e.partial)).toEqual([true]);
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
      await client.wakeups.ack(restart.id);
      // The flush of the resumed turn ends in time: the end has no activityPartial.
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      expect(await partialOf(client, run.id)).toEqual([true]);
    });

    it("a chat-reply turn closes a marked exchange that a cut left open with partial true, and its own exchange gets false", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, activityPartial: true });
      await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
      const reply = (await pendingOf(db, run.id)).find((w) => w.reason === "chat-reply")!;
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER });
      await client.wakeups.ack(reply.id);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
      expect((await client.runs.exchanges(run.id)).map((e) => [e.input, e.facts.partial])).toEqual([
        ["start", true],
        ["message", false],
      ]);
    });

    it("an answer turn closes a marked exchange that a cut left open with partial true", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      const question = await client.questions.create(questionInput(run.id));
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, activityPartial: true });
      const restart = await wakeupOf(db, run.id);
      await client.questions.answer(question.id, { optionKey: "b" });
      const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id, answer.id], runner: RUNNER });
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      expect((await client.runs.exchanges(run.id)).map((e) => [e.input, e.facts.partial])).toEqual([
        ["start", true],
        ["answer", false],
      ]);
    });

    it("the interrupt with activityPartial that fails the run at the limit closes the exchange with partial true", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      for (let i = 0; i < 3; i++) await cut(client, db, run.id);
      const failed = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, activityPartial: true });
      expect(failed.status).toBe("failed");
      expect(await partialOf(client, run.id)).toEqual([true]);
    });

    it("ignores activityPartial with no open exchange", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
      const review = await addWakeup(db, run.id, "review-answered");
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: review.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
      await client.wakeups.ack(review.id);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, activityPartial: true });
      expect(await openOf(db, run.id)).toEqual([]);
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER, chatBefore: { status: "waiting", error: null } });
      await client.wakeups.ack(restart.id);
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER, activityPartial: true });
      expect(await partialOf(client, run.id)).toEqual([false]);
    });

    it("ignores activityPartial with putBack: a cut exchange that the put back keeps open gets no mark", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await cut(client, db, run.id);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true, activityPartial: true });
      expect((await openOf(db, run.id)).map((e) => e.partial)).toEqual([false]);
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
      await client.runs.update(run.id, { status: "done", error: null, runner: RUNNER, putBack: true, activityPartial: true });
      expect(await partialOf(client, run.id)).toEqual([false]);
    });

    it("an exchange that closed before the flag gives partial false", async () => {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      await db.update(exchanges).set({ facts: sql`${exchanges.facts} - 'partial'` }).where(eq(exchanges.runId, run.id));
      const [stored] = await db.select({ facts: exchanges.facts }).from(exchanges).where(eq(exchanges.runId, run.id));
      expect(stored!.facts).not.toHaveProperty("partial");
      expect(await partialOf(client, run.id)).toEqual([false]);
    });

    it("refuses activityPartial without an end status", async () => {
      const { call } = await setup();
      expect((await call("PATCH", "/runs/x", { activityPartial: true })).status).toBe(400);
      expect((await call("PATCH", "/runs/x", { status: "running", activityPartial: true })).status).toBe(400);
    });
  });
});

describe("a put back of a turn that closed a cut exchange", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  // The routes of a drop: a put back with PATCH, a put back with an interrupt, and a give-back ack.
  type Route = "patch" | "interrupt" | "ack";

  // A run whose turn a cut left open on HEAD, then a chat-reply turn that closed the cut exchange and opened a message
  // exchange on LATER.
  async function cutThenMessage({ client, db }: Setup) {
    const run = await claimed(client);
    await client.runs.update(run.id, { head: HEAD });
    await client.runs.addActivity(run.id, tool({ summary: "before the cut" }));
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const [cut] = await openOf(db, run.id);
    const restart = await wakeupOf(db, run.id);
    await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
    const reply = (await pendingOf(db, run.id)).find((w) => w.reason === "chat-reply")!;
    const running = await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER, head: LATER });
    expect(running.exchangeHead).toBe(LATER);
    expect((await openOf(db, run.id)).map((e) => e.input)).toEqual(["message"]);
    return { run, cut: cut!, restart, reply };
  }

  // The drop through the route. The ack leaves the run running: the runner then interrupts it, as at the end of a refused
  // turn of an interrupted run.
  async function drop({ client }: Setup, runId: string, reply: { id: string }, route: Route) {
    if (route === "patch") return client.runs.update(runId, { status: "waiting", error: null, runner: RUNNER, putBack: true });
    if (route === "interrupt") return client.runs.interrupt(runId, "Restarted.", { runner: RUNNER, putBack: true });
    await client.wakeups.ack(reply.id, { delivered: false });
    return client.runs.get(runId);
  }

  it("drops the new exchange, reopens the cut exchange as before its close, and gives the run its HEAD back", async () => {
    for (const route of ["interrupt", "ack"] as const) {
      const s = await setup();
      const { run, cut, reply } = await cutThenMessage(s);
      const back = await drop(s, run.id, reply, route);
      expect(back.exchangeHead, route).toBe(HEAD);
      const [reopened, ...rest] = await openOf(s.db, run.id);
      expect(rest, route).toEqual([]);
      expect(reopened, route).toMatchObject({
        id: cut.id,
        input: "start",
        end: null,
        endedAt: null,
        facts: null,
        replyText: null,
        durationMs: cut.durationMs,
        partStartedAt: null,
        head: HEAD,
      });
      // The list has only closed exchanges.
      expect(await s.client.runs.exchanges(run.id), route).toEqual([]);
    }
  });

  it("a PATCH put back reopens the cut exchange, and its status then closes it with the facts of the cut part", async () => {
    const s = await setup();
    const { run, cut } = await cutThenMessage(s);
    const back = await drop(s, run.id, { id: "" }, "patch");
    expect(back.exchangeHead).toBeNull();
    expect(await openOf(s.db, run.id)).toEqual([]);
    const list = await s.client.runs.exchanges(run.id);
    expect(list).toMatchObject([{ id: cut.id, input: "start", end: "reply", endedAt: back.statusAt }]);
    expect(list[0]!.facts).toMatchObject({ trail: ["Bash before the cut"], durationMs: cut.durationMs });
  });

  it("a later cut resume closes the reopened exchange with the facts of all its parts, and the commits from its start", async () => {
    for (const route of ["interrupt", "ack"] as const) {
      const s = await setup();
      const { client } = s;
      const { run, restart, reply } = await cutThenMessage(s);
      await drop(s, run.id, reply, route);
      if (route === "ack") await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      const resumed = await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: [restart.id], runner: RUNNER, head: LATER });
      expect(resumed.exchangeHead, route).toBe(HEAD);
      await client.wakeups.ack(restart.id);
      await client.runs.addActivity(run.id, tool({ summary: "after the cut" }));
      const commits = [commit(LATER, "Store the runs")];
      const done = await client.runs.update(run.id, { status: "done", runner: RUNNER, commits });
      expect(done.exchangeHead, route).toBeNull();
      const list = await client.runs.exchanges(run.id);
      expect(list, route).toMatchObject([{ seq: 1, input: "start", end: "done", endedAt: done.statusAt }]);
      expect(list[0]!.facts.trail, route).toEqual(["Bash before the cut", "Bash after the cut"]);
      expect(list[0]!.facts.commits, route).toEqual(commits);
    }
  });

  it("a later batch of the input closes the reopened exchange again, and opens the new exchange again", async () => {
    for (const route of ["interrupt", "ack"] as const) {
      const s = await setup();
      const { client, db } = s;
      const { run, cut, reply } = await cutThenMessage(s);
      await drop(s, run.id, reply, route);
      let again = reply.id;
      if (route === "ack") {
        await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
        // The next message wakes the run for each message that waits: the given back one first.
        await client.watches.addMessage(run.watchId!, { text: "And port 5432" });
        again = (await pendingOf(db, run.id)).find((w) => w.reason === "chat-reply" && w.refId === reply.refId)!.id;
      }
      const resumed = await client.runs.update(run.id, { status: "running", error: null, wakeupId: again, runner: RUNNER, head: LATER });
      expect(resumed.exchangeHead, route).toBe(LATER);
      await client.wakeups.ack(again);
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      expect(await client.runs.exchanges(run.id), route).toMatchObject([
        { seq: 1, id: cut.id, input: "start", end: "reply", endedAt: resumed.statusAt },
        { seq: 2, input: "message", inputText: "Use Postgres", end: "done", startedAt: resumed.statusAt },
      ]);
    }
  });

  it("a drop after a change to running that closed no exchange reopens none, and the run has no HEAD", async () => {
    for (const route of ["patch", "interrupt", "ack"] as const) {
      const s = await setup();
      const { client, db } = s;
      const run = await claimed(client);
      await client.runs.update(run.id, { head: HEAD });
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
      await client.watches.addMessage(run.watchId!, { text: "Use Postgres" });
      const reply = await wakeupOf(db, run.id);
      const running = await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER, head: LATER });
      expect(running.exchangeHead, route).toBe(LATER);
      const back = await drop(s, run.id, reply, route);
      expect(back.exchangeHead, route).toBeNull();
      expect(await openOf(db, run.id), route).toEqual([]);
      expect(await client.runs.exchanges(run.id), route).toMatchObject([{ seq: 1, input: "start", end: "reply" }]);
    }
  });

  it("a put back of a turn that continued the cut exchange keeps it open with its HEAD, and a give-back ack of a cut wakeup changes nothing", async () => {
    for (const route of ["patch", "interrupt", "ack"] as const) {
      const { client, db } = await setup();
      const run = await claimed(client);
      await client.runs.update(run.id, { head: HEAD });
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      const [cut] = await openOf(db, run.id);
      const restart = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER, head: LATER });
      if (route === "patch") {
        // The put back drops nothing: the status of the PATCH then closes the exchange.
        const back = await client.runs.update(run.id, { status: "waiting", error: null, runner: RUNNER, putBack: true });
        expect(back.exchangeHead).toBeNull();
        expect(await client.runs.exchanges(run.id)).toMatchObject([{ id: cut!.id, input: "start", end: "reply" }]);
        continue;
      }
      const back =
        route === "interrupt"
          ? await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true })
          : (await client.wakeups.ack(restart.id, { delivered: false }), await client.runs.get(run.id));
      expect(back.exchangeHead, route).toBe(HEAD);
      expect((await openOf(db, run.id)).map((e) => [e.id, e.head]), route).toEqual([[cut!.id, HEAD]]);
    }
  });

  it("a put back at the interrupt limit closes the reopened cut exchange as failed, and the run has no HEAD", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { head: HEAD });
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    await client.questions.answer(question.id, { optionKey: "b" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    // Three restarts after the answer: the interrupt of the turn that delivers it is at the limit.
    for (let i = 0; i < 4; i++) {
      const restart = (await pendingOf(db, run.id)).find((w) => w.reason === "runner-restarted")!;
      const last = i === 3;
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, wakeupIds: last ? [restart.id, answer.id] : [restart.id], runner: RUNNER });
      if (last) break;
      await client.wakeups.ack(restart.id);
      await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    }
    expect((await openOf(db, run.id)).map((e) => e.input)).toEqual(["answer"]);
    const failed = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER, putBack: true });
    expect(failed.status).toBe("failed");
    expect(failed.exchangeHead).toBeNull();
    expect(await openOf(db, run.id)).toEqual([]);
    expect(await client.runs.exchanges(run.id)).toMatchObject([{ seq: 1, input: "start", end: "failed", endedAt: failed.statusAt }]);
  });

  it("an exchange that gets its first HEAD after its open keeps it, and a reopen gives it back", async () => {
    const { client, db } = await setup();
    // The claim opens the start exchange with no HEAD: the runner sends it with a later write.
    const run = await claimed(client);
    expect((await openOf(db, run.id))[0]!.head).toBeNull();
    await client.runs.update(run.id, { head: HEAD });
    expect((await openOf(db, run.id))[0]!.head).toBe(HEAD);
    // A cut exchange with no HEAD gets the HEAD of the resume.
    const other = await setup();
    const cutRun = await claimed(other.client);
    await other.client.runs.interrupt(cutRun.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(other.db, cutRun.id);
    const resumed = await other.client.runs.update(cutRun.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER, head: LATER });
    expect(resumed.exchangeHead).toBe(LATER);
    expect((await openOf(other.db, cutRun.id))[0]!.head).toBe(LATER);
  });
});
