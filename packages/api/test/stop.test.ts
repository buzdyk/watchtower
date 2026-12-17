import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiRequestError, RUN_IS_STOPPED, STOPPED_BY_USER, type Client, type Run } from "@watchtower/contract";
import { runs, wakeups, watches } from "../src/db/schema.ts";
import { agentRun, answerInput, asHandoff, findingInput, questionInput, reviewInput, setup, startChecks, syncTodo } from "./helpers.ts";

const REASON = "The runner stopped before the turn ended.";
const RESET = "2026-10-28T15:00:00.000Z";
const RUNNER = randomUUID();

type Setup = Awaited<ReturnType<typeof setup>>;

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

async function expect409(promise: Promise<unknown>, message: string) {
  const err = await errorOf(promise);
  expect(err).toBeInstanceOf(ApiRequestError);
  expect(err).toMatchObject({ status: 409, message });
}

// The pending wakeups of the run.
const pendingOf = async (client: Client, runId: string) => (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === runId);

// A run of WT-1 in the status, whose agent has a session. The turn of a running run is of RUNNER.
async function runIn(client: Client, status: "running" | "waiting" | "interrupted"): Promise<Run> {
  const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
  await client.runs.update(run.id, { status: "running", runner: RUNNER, sdkSessionId: "sdk-1" });
  const running = await client.runs.heartbeat(run.id);
  if (status === "waiting") return client.runs.update(run.id, { status: "waiting" });
  if (status === "interrupted") return client.runs.interrupt(run.id, REASON);
  return running;
}

// A run of the kind in the status, in a watch without an issue, written to the store.
async function storedRun({ db }: Setup, kind: "ops" | "dev", status: Run["status"]) {
  const at = new Date().toISOString();
  const watchId = randomUUID();
  await db.insert(watches).values({ id: watchId, issue: null, team: "WT", createdAt: at });
  const id = randomUUID();
  await db.insert(runs).values({ id, watchId, issue: null, kind, prompt: "Pull", status, createdAt: at, updatedAt: at, statusAt: at });
  return id;
}

describe("POST /runs/:id/stop", () => {
  it.each(["running", "waiting", "interrupted"] as const)(
    "fails a %s run with stoppedAt and one run-stopped wakeup",
    async (status) => {
      const { call, client } = await setup();
      const run = await runIn(client, status);
      expect(run.status).toBe(status);
      const { status: code, body } = await call("POST", `/runs/${run.id}/stop`);
      expect(code).toBe(200);
      expect(body).toMatchObject({ id: run.id, status: "failed", error: STOPPED_BY_USER, stoppedAt: expect.any(String) });
      expect(body.stoppedAt).toBe(body.updatedAt);
      expect(await client.runs.get(run.id)).toEqual(body);
      expect(await pendingOf(client, run.id)).toEqual([
        expect.objectContaining({ runId: run.id, reason: "run-stopped", refId: run.id }),
      ]);
    },
  );

  it("clears the wakeup of the turn", async () => {
    const { client, db } = await setup();
    const run = await runIn(client, "interrupted");
    const [wakeup] = await pendingOf(client, run.id);
    await client.runs.update(run.id, { status: "running", wakeupId: wakeup!.id, runner: RUNNER });
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0]!.turnWakeupId).toBe(wakeup!.id);
    await client.runs.stop(run.id);
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0]!.turnWakeupId).toBeNull();
  });

  it.each(["queued", "done", "failed"] as const)("returns 409 for a %s run, with no write", async (status) => {
    const t = await setup();
    const id = await storedRun(t, "dev", status);
    const before = await t.client.runs.get(id);
    await expect409(t.client.runs.stop(id), `only a running, waiting or interrupted run can be stopped; the run is ${status}`);
    expect(await t.client.runs.get(id)).toEqual(before);
    expect(await pendingOf(t.client, id)).toEqual([]);
  });

  it("returns 409 for an ops run, with no write", async () => {
    const t = await setup();
    const id = await storedRun(t, "ops", "running");
    const before = await t.client.runs.get(id);
    await expect409(t.client.runs.stop(id), "an ops run cannot be stopped");
    expect(await t.client.runs.get(id)).toEqual(before);
  });

  it("returns 409 for a second stop, and 404 for a run that does not exist", async () => {
    const { call, client } = await setup();
    const run = await runIn(client, "running");
    await client.runs.stop(run.id);
    await expect409(client.runs.stop(run.id), "only a running, waiting or interrupted run can be stopped; the run is failed");
    expect(await pendingOf(client, run.id)).toHaveLength(1);
    expect((await call("POST", "/runs/missing/stop")).status).toBe(404);
  });

  it("acks each pending turn wakeup, gives the message back, and refuses a turn with an old wakeup", async () => {
    const { client, db } = await setup();
    const run = await runIn(client, "waiting");
    // An answer and a chat message for the waiting run.
    const q = await client.questions.create(questionInput(run.id));
    await client.questions.answer(q.id, { optionKey: "a" });
    const message = await client.watches.addMessage(run.watchId!, { text: "Use SQLite." });
    // The runner resumes the run on the answer, and the turn stops at a usage limit.
    const answered = (await pendingOf(client, run.id)).find((w) => w.reason === "question-answered")!;
    await client.runs.update(run.id, { status: "running", wakeupId: answered.id, runner: RUNNER });
    await client.runs.interrupt(run.id, "The turn stopped at a Claude usage limit.", { resumeAt: RESET });
    // A runner-restarted wakeup of an earlier stop of the runner.
    const restarted = randomUUID();
    await db
      .insert(wakeups)
      .values({ id: restarted, runId: run.id, reason: "runner-restarted", refId: run.id, createdAt: new Date().toISOString() });
    expect((await pendingOf(client, run.id)).map((w) => w.reason).sort()).toEqual([
      "chat-reply",
      "question-answered",
      "runner-restarted",
      "usage-limit",
    ]);

    await client.runs.stop(run.id);
    expect((await pendingOf(client, run.id)).map((w) => w.reason)).toEqual(["run-stopped"]);
    const rows = await db.select().from(wakeups).where(eq(wakeups.runId, run.id));
    expect(rows.find((w) => w.reason === "chat-reply")).toMatchObject({ refId: message.id, ackedAt: expect.any(String), delivered: false });
    for (const w of rows.filter((w) => w.reason !== "run-stopped")) {
      expect(w).toMatchObject({ ackedAt: expect.any(String), delivered: false });
    }
    await expect409(client.runs.update(run.id, { status: "running", wakeupId: restarted, runner: RUNNER }), RUN_IS_STOPPED);

    // The message waits for the next run of the watch: that run gets it when its agent has a session.
    await syncTodo(client);
    const next = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    await client.runs.update(next.id, { status: "running" });
    await client.runs.update(next.id, { sdkSessionId: "sdk-2" });
    expect(await pendingOf(client, next.id)).toEqual([expect.objectContaining({ reason: "chat-reply", refId: message.id })]);
  });

  it("acks the chat-reply wakeup of the turn that the stop ends with delivered false when its message is not a Fix here message", async () => {
    const { client, db } = await setup();
    const run = await runIn(client, "waiting");
    const message = await client.watches.addMessage(run.watchId!, { text: "Use SQLite." });
    const [wakeup] = await pendingOf(client, run.id);
    // The runner locks the turn of the wakeup, and the user stops the run before the ack.
    await client.runs.update(run.id, { status: "running", wakeupId: wakeup!.id, runner: RUNNER });
    await client.runs.stop(run.id);
    const [acked] = await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id));
    expect(acked).toMatchObject({ refId: message.id, ackedAt: expect.any(String), delivered: false });
  });

  it("acks a pending question-answered wakeup with delivered false: no agent got it", async () => {
    const { client, db } = await setup();
    const run = await runIn(client, "waiting");
    const q = await client.questions.create(questionInput(run.id));
    await client.questions.answer(q.id, { optionKey: "a" });
    await client.runs.stop(run.id);
    const rows = await db.select().from(wakeups).where(eq(wakeups.runId, run.id));
    expect(rows.find((w) => w.reason === "question-answered")).toMatchObject({ refId: q.id, ackedAt: expect.any(String), delivered: false });
  });

  it("gives the message of a pending chat-reply to a later run of the watch with a session", async () => {
    const { client, db } = await setup();
    const run = await runIn(client, "waiting");
    const message = await client.watches.addMessage(run.watchId!, { text: "Use SQLite." });
    expect((await pendingOf(client, run.id)).map((w) => w.reason)).toEqual(["chat-reply"]);
    // A later run of the watch whose agent has a session. The store takes it: the API refuses a second active run.
    const at = new Date().toISOString();
    const later = randomUUID();
    await db.insert(runs).values({
      id: later,
      watchId: run.watchId,
      issue: "WT-1",
      kind: "dev",
      prompt: "",
      status: "done",
      sdkSessionId: "sdk-2",
      createdAt: at,
      updatedAt: at,
      statusAt: at,
    });
    await client.runs.stop(run.id);
    expect(await pendingOf(client, later)).toEqual([expect.objectContaining({ reason: "chat-reply", refId: message.id })]);
  });

  it("ends the check watch of a claimed check run, and its open checks need the user", async () => {
    const { client } = await setup();
    const source = await agentRun(client, "WT-1");
    await client.watches.setPr(source.watchId!, { prUrl: "https://github.com/buzdyk/watchtower/pull/7" });
    const recorded = await client.checks.record({ runId: source.id, title: "The Asks page lists the asks", body: "GET /asks gives 200." });
    const { run: ops } = await client.ops.start({ action: "release", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const pr = { number: 7, title: "PR 7", url: "https://github.com/buzdyk/watchtower/pull/7" };
    await startChecks(client, await client.releases.finish(ops.id, { status: "done", sha: "a".repeat(40), failedStep: null, prs: [pr] }));
    await client.runs.update(ops.id, { status: "done" });
    const checkRun = (await client.runs.claim({ team: "WT" }))!;
    expect(checkRun).toMatchObject({ kind: "check", status: "running" });
    await client.runs.stop(checkRun.id);
    expect((await client.watches.get(checkRun.watchId!)).doneAt).not.toBeNull();
    expect(await client.watches.checks(checkRun.watchId!)).toEqual([
      expect.objectContaining({ id: recorded.id, status: "needs-user", askId: expect.any(String) }),
    ]);
  });

  it("returns 409 while a publish of the draft of the run waits for the runner, with no write", async () => {
    const { call, client } = await setup();
    const run = await runIn(client, "running");
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    const spec = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
    const doc = { runId: run.id, turn: "t1", ref: "WT-1", action: "update", title: "A title", markdown: spec };
    expect((await call("PUT", "/drafts/WT-1/docs/WT-1", doc)).status).toBe(200);
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect((await call("POST", "/drafts/WT-1/complete")).status).toBe(202);
    await expect409(client.runs.stop(run.id), "a publish of the draft waits for the runner");
    expect(await client.runs.get(run.id)).toEqual(waiting);
    expect(await pendingOf(client, run.id)).toEqual([expect.objectContaining({ reason: "scoping-complete", refId: "WT-1" })]);
  });

  it("keeps a pending file-extraction and send-replies wakeup", async () => {
    const { client } = await setup();
    const run = await runIn(client, "running");
    const e = await client.extractions.record({ runId: run.id, title: "Work", team: "WT" });
    await client.extractions.file(e.id);
    const round = await client.runs.saveReplyRound(run.id, {
      repo: "buzdyk/rental-ledger",
      pr: 7,
      headSha: "abc1234abc1234abc1234abc1234abc1234abc12",
      pushSha: "def5678def5678def5678def5678def5678def56",
      replies: [{ threadId: "PRRT_B1", pr: 7, triage: "fix", body: "Fixed." }],
    });
    await client.replyRounds.send(round.id);
    await client.runs.stop(run.id);
    expect((await pendingOf(client, run.id)).map((w) => w.reason).sort()).toEqual(["file-extraction", "run-stopped", "send-replies"]);
  });
});

describe("a stopped run", () => {
  async function stopped(status: "running" | "waiting" | "interrupted" = "running") {
    const t = await setup();
    const run = await t.client.runs.stop((await runIn(t.client, status)).id);
    return { ...t, run };
  }

  it.each(["running", "waiting", "done", "failed", "queued"] as const)(
    "refuses a PATCH to %s with RUN_IS_STOPPED and no write, with the runner of the turn, another runner and none",
    async (status) => {
      const { client, run } = await stopped();
      await expect409(client.runs.update(run.id, { status, runner: RUNNER }), RUN_IS_STOPPED);
      await expect409(client.runs.update(run.id, { status, runner: randomUUID() }), RUN_IS_STOPPED);
      await expect409(client.runs.update(run.id, { status }), RUN_IS_STOPPED);
      expect(await client.runs.get(run.id)).toEqual(run);
    },
  );

  it("stays failed with stoppedAt after the end PATCH of the turn with the runner of the turn", async () => {
    const { client, run } = await stopped();
    await expect409(client.runs.update(run.id, { status: "done", error: null, runner: RUNNER }), RUN_IS_STOPPED);
    await expect409(client.runs.update(run.id, { status: "waiting", runner: RUNNER }), RUN_IS_STOPPED);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "failed", error: STOPPED_BY_USER, stoppedAt: run.stoppedAt });
  });

  it("refuses a PATCH with an error and no status with RUN_IS_STOPPED, and keeps STOPPED_BY_USER", async () => {
    const { client, run } = await stopped();
    await expect409(client.runs.update(run.id, { error: null }), RUN_IS_STOPPED);
    await expect409(client.runs.update(run.id, { error: "Done.", sdkSessionId: "sdk-9" }), RUN_IS_STOPPED);
    expect(await client.runs.get(run.id)).toEqual(run);
    expect(run.error).toBe(STOPPED_BY_USER);
  });

  it("takes a PATCH with no status", async () => {
    const { client, run } = await stopped();
    const row = await client.runs.update(run.id, { sdkSessionId: "sdk-9", worktree: "/w/wt-1" });
    expect(row).toMatchObject({ status: "failed", sdkSessionId: "sdk-9", worktree: "/w/wt-1", stoppedAt: run.stoppedAt });
  });

  it("refuses an interrupt with RUN_IS_STOPPED and no write, with the runner of the turn, another runner and none", async () => {
    const { client, run } = await stopped();
    await expect409(client.runs.interrupt(run.id, REASON, { runner: RUNNER }), RUN_IS_STOPPED);
    await expect409(client.runs.interrupt(run.id, REASON, { runner: randomUUID() }), RUN_IS_STOPPED);
    await expect409(client.runs.interrupt(run.id, REASON), RUN_IS_STOPPED);
    expect(await client.runs.get(run.id)).toEqual(run);
  });

  it("refuses a heartbeat with RUN_IS_STOPPED and no write", async () => {
    const { client, run } = await stopped();
    await expect409(client.runs.heartbeat(run.id), RUN_IS_STOPPED);
    expect(await client.runs.get(run.id)).toEqual(run);
  });

  it("stores an answer to its question with no wakeup", async () => {
    const t = await setup();
    const run = await runIn(t.client, "waiting");
    const q = await t.client.questions.create(questionInput(run.id));
    await t.client.runs.stop(run.id);
    expect(await t.client.questions.answer(q.id, { optionKey: "a" })).toMatchObject({ status: "answered", answer: { optionKey: "a" } });
    expect((await pendingOf(t.client, run.id)).map((w) => w.reason)).toEqual(["run-stopped"]);
  });

  it("stores a chat message with no wakeup, and the message waits for the next run", async () => {
    const { client, run } = await stopped("waiting");
    const message = await client.watches.addMessage(run.watchId!, { text: "Go on." });
    expect((await client.watches.messages(run.watchId!)).map((m) => m.id)).toContain(message.id);
    expect((await pendingOf(client, run.id)).map((w) => w.reason)).toEqual(["run-stopped"]);
    await syncTodo(client);
    const next = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    await client.runs.update(next.id, { status: "running", sdkSessionId: "sdk-2" });
    expect(await pendingOf(client, next.id)).toEqual([expect.objectContaining({ reason: "chat-reply", refId: message.id })]);
  });

  it("makes latestRunUnstarted true: no agent reads a new message", async () => {
    const { client, run } = await stopped("waiting");
    expect(run.sdkSessionId).toBe("sdk-1");
    await client.watches.addMessage(run.watchId!, { text: "Go on." });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ messageWaits: true, latestRunUnstarted: true });
  });

  it("refuses a question with RUN_IS_STOPPED, and its done watch stays done", async () => {
    const { client, run } = await stopped();
    const { doneAt } = await client.watches.done(run.watchId!);
    expect(doneAt).not.toBeNull();
    await expect409(client.questions.create(questionInput(run.id)), RUN_IS_STOPPED);
    expect((await client.watches.get(run.watchId!)).doneAt).toBe(doneAt);
    expect(await client.questions.list({ runId: run.id })).toEqual([]);
  });

  it("refuses a finding of its review round with RUN_IS_STOPPED", async () => {
    const t = await setup();
    const reviewer = await asHandoff(t.db, await runIn(t.client, "running"));
    const review = (await t.call("POST", "/reviews", reviewInput(reviewer.id))).body;
    await t.client.runs.stop(reviewer.id);
    expect(await t.call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).toEqual({ status: 409, body: { error: RUN_IS_STOPPED } });
    expect((await t.call("GET", `/reviews/${review.id}`)).body.findings).toEqual([]);
  });

  it("stores a review verdict and a review answer with no wakeup for it", async () => {
    const t = await setup();
    const author = await t.client.runs.stop((await runIn(t.client, "running")).id);
    await t.client.watches.setPr(author.watchId!, { prUrl: "https://github.com/buzdyk/rental-ledger/pull/7" });
    const at = new Date().toISOString();
    const reviewer = randomUUID();
    await t.db
      .insert(runs)
      .values({ id: reviewer, watchId: author.watchId, issue: "WT-1", kind: "handoff", status: "running", createdAt: at, updatedAt: at, statusAt: at });
    const review = (await t.call("POST", "/reviews", reviewInput(reviewer))).body;
    const b1 = (await t.call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).body;
    const n1 = (await t.call("POST", `/reviews/${review.id}/findings`, findingInput("N1"))).body;
    expect((await t.call("POST", `/findings/${b1.id}/answers`, answerInput(author.id))).status).toBe(201);
    // The author run is stopped: the dispute of its answer is stored, with no review-disputed wakeup.
    const disputed = await t.call("POST", `/findings/${b1.id}/verdicts`, { verdict: "disputed", body: "No.", authorRunId: reviewer });
    expect(disputed.status).toBe(201);
    expect((await pendingOf(t.client, author.id)).map((w) => w.reason)).toEqual(["run-stopped"]);
    // The reviewer run is stopped: the last answer is stored, with no review-answered wakeup.
    await t.client.runs.stop(reviewer);
    expect((await t.call("POST", `/findings/${n1.id}/answers`, answerInput(author.id))).status).toBe(201);
    expect((await pendingOf(t.client, reviewer)).map((w) => w.reason)).toEqual(["run-stopped"]);
  });

  it("is not active: the watch takes a new run", async () => {
    const { client, run } = await stopped();
    await syncTodo(client);
    const next = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    expect(next.status).toBe("queued");
  });

  it("does not block Mark done of its watch", async () => {
    const { client, run } = await stopped();
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });

  it("does not block Mark done with its open question, and still takes an answer to it", async () => {
    const t = await setup();
    const run = await runIn(t.client, "waiting");
    const q = await t.client.questions.create(questionInput(run.id));
    await t.client.runs.stop(run.id);
    expect((await t.client.watches.done(run.watchId!)).doneAt).not.toBeNull();
    expect(await t.client.questions.list({ runId: run.id, status: "open" })).toEqual([expect.objectContaining({ id: q.id, waits: false })]);
    expect(await t.client.questions.list({ runId: run.id, waits: true })).toEqual([]);
    expect((await t.call("POST", `/questions/${q.id}/answer`, { optionKey: "a" })).status).toBe(200);
  });

  it("does not block Mark done with an open finding of its review round", async () => {
    const t = await setup();
    const reviewer = await asHandoff(t.db, await runIn(t.client, "running"));
    const review = (await t.call("POST", "/reviews", reviewInput(reviewer.id))).body;
    expect((await t.call("POST", `/reviews/${review.id}/findings`, findingInput("B1"))).status).toBe(201);
    await t.client.runs.stop(reviewer.id);
    const done = await t.call("POST", `/watches/${reviewer.watchId}/done`);
    expect(done.status).toBe(200);
    expect(done.body.doneAt).toEqual(expect.any(String));
  });
});
