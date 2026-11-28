import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@watchtower/contract";
import { runs, runTurns, wakeups } from "../src/db/schema.ts";
import { agentRun, questionInput, setup } from "./helpers.ts";

const RUNNER = randomUUID();

type Db = Awaited<ReturnType<typeof setup>>["db"];

const turnsOf = (db: Db, runId: string) =>
  db
    .select({
      n: runTurns.n,
      queuedAt: runTurns.queuedAt,
      startedAt: runTurns.startedAt,
      endedAt: runTurns.endedAt,
      endStatus: runTurns.endStatus,
      wakeupReason: runTurns.wakeupReason,
    })
    .from(runTurns)
    .where(eq(runTurns.runId, runId))
    .orderBy(asc(runTurns.n));

// The pending wakeups of the run, also those that are not due yet, the oldest first.
const pendingOf = (db: Db, runId: string) =>
  db
    .select()
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), isNull(wakeups.ackedAt)))
    .orderBy(asc(wakeups.createdAt), asc(wakeups.seq));

// The pending wakeup of the run, also one that is not due yet.
async function wakeupOf(db: Db, runId: string) {
  const [row] = await pendingOf(db, runId);
  return row!;
}

// A wakeup of the run that the test writes, for a reason with no simple route in the test.
async function addWakeup(db: Db, runId: string, reason: "chat-reply" | "review-answered") {
  const [row] = await db
    .insert(wakeups)
    .values({ id: randomUUID(), runId, reason, refId: randomUUID(), createdAt: new Date().toISOString() })
    .returning();
  return row!;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
});

// A claimed run of a new watch on WT-1.
async function claimed(client: Client) {
  await client.watches.create({ issue: "WT-1" }, { team: "WT" });
  return (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
}

describe("the turn log", () => {
  it("the claim of a queued run starts turn 1, which waits from the createdAt of the run", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    expect(await turnsOf(db, run.id)).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: null, endStatus: null, wakeupReason: null },
    ]);
  });

  it("a change to waiting ends the turn, and a change to running with a turn wakeup starts a turn with its reason, which waits from the wakeup", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(question.id, { optionKey: "a" });
    const wakeup = await wakeupOf(db, run.id);
    const second = await client.runs.update(run.id, { status: "running", wakeupId: wakeup.id, runner: RUNNER });
    await client.wakeups.ack(wakeup.id);
    const done = await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const turns = await turnsOf(db, run.id);
    expect(turns).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: waiting.statusAt, endStatus: "waiting", wakeupReason: null },
      { n: 2, queuedAt: wakeup.createdAt, startedAt: second.statusAt, endedAt: done.statusAt, endStatus: "done", wakeupReason: "question-answered" },
    ]);
    // The wait between the turns: from the end of turn 1 to the queuedAt of turn 2.
    expect(Date.parse(turns[1]!.queuedAt)).toBeGreaterThanOrEqual(Date.parse(turns[0]!.endedAt!));
  });

  it("an interrupt ends the turn interrupted, and the turn of a usage-limit wakeup waits from its dueAt", async () => {
    const { client, db } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
    const run = await claimed(client);
    const resumeAt = "2026-10-20T09:00:01.000Z";
    const interrupted = await client.runs.interrupt(run.id, "Usage limit.", { resumeAt, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    expect(wakeup).toMatchObject({ reason: "usage-limit", dueAt: resumeAt });
    // The runner starts the turn only after the dueAt.
    vi.setSystemTime(new Date("2026-10-20T09:00:02.000Z"));
    const second = await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER });
    await client.wakeups.ack(wakeup.id);
    const failed = await client.runs.update(run.id, { status: "failed", error: "boom", runner: RUNNER });
    expect(Date.parse(resumeAt)).toBeGreaterThan(Date.parse(interrupted.statusAt));
    const turns = await turnsOf(db, run.id);
    expect(turns).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: null },
      { n: 2, queuedAt: resumeAt, startedAt: second.statusAt, endedAt: failed.statusAt, endStatus: "failed", wakeupReason: "usage-limit" },
    ]);
    expect(Date.parse(turns[1]!.startedAt)).toBeGreaterThanOrEqual(Date.parse(turns[1]!.queuedAt));
  });

  it("the interrupt that fails the run at the limit ends the turn failed", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    let row = run;
    for (let i = 0; ; i++) {
      row = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
      if (row.status === "failed") break;
      const wakeup = await wakeupOf(db, run.id);
      await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER });
      await client.wakeups.ack(wakeup.id);
      expect(i).toBeLessThan(10);
    }
    const turns = await turnsOf(db, run.id);
    expect(turns.slice(1).every((t) => t.wakeupReason === "runner-restarted")).toBe(true);
    expect(turns.at(-1)).toMatchObject({ endedAt: row.statusAt, endStatus: "failed" });
    expect(turns.slice(0, -1).every((t) => t.endStatus === "interrupted")).toBe(true);
  });

  it("the stop of a running run ends the open turn failed", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const stopped = await client.runs.stop(run.id);
    expect(await turnsOf(db, run.id)).toEqual([expect.objectContaining({ n: 1, endedAt: stopped.statusAt, endStatus: "failed" })]);
  });

  it("a chat turn on the run starts no turn, and its restart turn none", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const before = await turnsOf(db, run.id);
    const chatBefore = { status: "done", error: null } as const;
    const reply = await addWakeup(db, run.id, "chat-reply");
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, chatBefore, runner: RUNNER });
    await client.wakeups.ack(reply.id);
    expect(await turnsOf(db, run.id)).toEqual(before);
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, chatBefore, runner: RUNNER });
    await client.wakeups.ack(restart.id);
    expect(await turnsOf(db, run.id)).toEqual(before);
    await client.runs.update(run.id, { status: "done", chatBefore: null, runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual(before);
  });

  it("the restart of a chat-reply turn on an interrupted run starts no turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    await client.wakeups.ack((await wakeupOf(db, run.id)).id);
    const before = await turnsOf(db, run.id);
    // The chat-reply turn starts no turn, so its cut is not in the log: the last turn ended before the second interrupt.
    const reply = await addWakeup(db, run.id, "chat-reply");
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: reply.id, runner: RUNNER });
    await client.wakeups.ack(reply.id);
    await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    expect(restart.reason).toBe("runner-restarted");
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, runner: RUNNER });
    expect(before).toEqual([expect.objectContaining({ n: 1, endStatus: "interrupted" })]);
    expect(await turnsOf(db, run.id)).toEqual(before);
  });

  it("a change to running with chatBefore and no wakeup is a chat turn: it starts no turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const before = await turnsOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "done", error: null }, runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual(before);
    await client.runs.update(run.id, { status: "done", chatBefore: null, runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual(before);
  });

  it("a review-answered turn on a waiting run, with chatBefore, starts a turn with reason review-answered, and its restart turn starts one too", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const chatBefore = { status: "waiting", error: null } as const;
    const review = await addWakeup(db, run.id, "review-answered");
    const second = await client.runs.update(run.id, { status: "running", error: null, wakeupId: review.id, chatBefore, runner: RUNNER });
    await client.wakeups.ack(review.id);
    const interrupted = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    const third = await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, chatBefore, runner: RUNNER });
    await client.wakeups.ack(restart.id);
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect((await turnsOf(db, run.id)).slice(1)).toEqual([
      { n: 2, queuedAt: review.createdAt, startedAt: second.statusAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: "review-answered" },
      {
        n: 3,
        queuedAt: interrupted.statusAt,
        startedAt: third.statusAt,
        endedAt: expect.any(String),
        endStatus: "waiting",
        wakeupReason: "runner-restarted",
      },
    ]);
    // The end of the review turn sets the statusAt of the run back to the time before the turn, but the turn ends now.
    expect(Date.parse((await turnsOf(db, run.id))[2]!.endedAt!)).toBeGreaterThanOrEqual(Date.parse(third.statusAt));
    expect(waiting.status).toBe("waiting");
  });

  it("a wakeup that came before the end of the turn before it waits from that end", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.questions.answer(question.id, { optionKey: "a" });
    const wakeup = await wakeupOf(db, run.id);
    await sleep(5);
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    expect(Date.parse(wakeup.createdAt)).toBeLessThan(Date.parse(waiting.statusAt));
    await client.runs.update(run.id, { status: "running", wakeupId: wakeup.id, runner: RUNNER });
    expect((await turnsOf(db, run.id))[1]).toMatchObject({ n: 2, queuedAt: waiting.statusAt, wakeupReason: "question-answered" });
  });

  it("a turn of two answers in its batch waits from the later answer", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    const second = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await client.questions.answer(first.id, { optionKey: "a" });
    await sleep(5);
    await client.questions.answer(second.id, { optionKey: "b" });
    const [older, newer] = await pendingOf(db, run.id);
    expect(Date.parse(older!.createdAt)).toBeLessThan(Date.parse(newer!.createdAt));
    // The runner sends the batch, the oldest wakeup first, and acks each one after the change to running.
    await client.runs.update(run.id, { status: "running", wakeupId: older!.id, wakeupIds: [older!.id, newer!.id], runner: RUNNER });
    for (const w of [older!, newer!]) await client.wakeups.ack(w.id);
    expect((await turnsOf(db, run.id))[1]).toMatchObject({ n: 2, queuedAt: newer!.createdAt, wakeupReason: "question-answered" });
  });

  it("a pending answer that is not in the batch is not in the queuedAt of the turn, also with no wakeupIds", async () => {
    for (const batch of [true, false]) {
      const { client, db } = await setup();
      const run = await claimed(client);
      const first = await client.questions.create(questionInput(run.id));
      const second = await client.questions.create(questionInput(run.id));
      await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
      await client.questions.answer(first.id, { optionKey: "a" });
      await sleep(5);
      await client.questions.answer(second.id, { optionKey: "b" });
      const [older, newer] = await pendingOf(db, run.id);
      expect(Date.parse(older!.createdAt)).toBeLessThan(Date.parse(newer!.createdAt));
      // An earlier ack of the newer answer failed: it is pending, but the turn does not deliver it.
      await client.runs.update(run.id, { status: "running", wakeupId: older!.id, ...(batch && { wakeupIds: [older!.id] }), runner: RUNNER });
      expect((await turnsOf(db, run.id))[1]).toMatchObject({ n: 2, queuedAt: older!.createdAt, wakeupReason: "question-answered" });
    }
  });

  it("a cut turn with answers in its batch waits from the later answer or end of the turn before it", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    const interrupted = await client.runs.interrupt(run.id, "Drained.", { drained: true, runner: RUNNER });
    const drained = await wakeupOf(db, run.id);
    await sleep(5);
    await client.questions.answer(question.id, { optionKey: "a" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    expect(Date.parse(answer.createdAt)).toBeGreaterThan(Date.parse(interrupted.statusAt));
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: drained.id, wakeupIds: [drained.id, answer.id], runner: RUNNER });
    const due = Date.parse(answer.createdAt) > Date.parse(interrupted.statusAt) ? answer.createdAt : interrupted.statusAt;
    expect((await turnsOf(db, run.id))[1]).toMatchObject({ n: 2, queuedAt: due, wakeupReason: "drained" });
  });

  it("a cut turn with no answers in its batch does not wait from a pending answer", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const first = await client.questions.create(questionInput(run.id));
    await client.questions.create(questionInput(run.id));
    const interrupted = await client.runs.interrupt(run.id, "Drained.", { drained: true, runner: RUNNER });
    const drained = await wakeupOf(db, run.id);
    await sleep(5);
    await client.questions.answer(first.id, { optionKey: "a" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    expect(Date.parse(answer.createdAt)).toBeGreaterThan(Date.parse(interrupted.statusAt));
    // The second question is open, so the turn leaves the run waiting: the runner does not give it the answer.
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: drained.id, wakeupIds: [drained.id], runner: RUNNER });
    expect((await turnsOf(db, run.id))[1]).toMatchObject({ n: 2, queuedAt: interrupted.statusAt, wakeupReason: "drained" });
  });

  it("the restart of a chat turn does not wait from a pending answer", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const chatBefore = { status: "waiting", error: null } as const;
    const review = await addWakeup(db, run.id, "review-answered");
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: review.id, chatBefore, runner: RUNNER });
    await client.wakeups.ack(review.id);
    const interrupted = await client.runs.interrupt(run.id, "Restarted.", { runner: RUNNER });
    const restart = await wakeupOf(db, run.id);
    await sleep(5);
    await client.questions.answer(question.id, { optionKey: "a" });
    const answer = (await pendingOf(db, run.id)).find((w) => w.reason === "question-answered")!;
    expect(Date.parse(answer.createdAt)).toBeGreaterThan(Date.parse(interrupted.statusAt));
    // The restart carries chatBefore: the turn goes back to waiting, so the runner does not give it the answer.
    await client.runs.update(run.id, { status: "running", error: null, wakeupId: restart.id, chatBefore, runner: RUNNER });
    expect((await turnsOf(db, run.id))[2]).toMatchObject({ n: 3, queuedAt: interrupted.statusAt, wakeupReason: "runner-restarted" });
  });

  it("a retry of the same change to running starts no second turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.interrupt(run.id, "Drained.", { drained: true, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    const change = { status: "running" as const, error: null, wakeupId: wakeup.id, wakeupIds: [wakeup.id], runner: RUNNER };
    await client.runs.update(run.id, change);
    await client.runs.update(run.id, change);
    expect((await turnsOf(db, run.id)).map((t) => [t.n, t.endStatus, t.wakeupReason])).toEqual([
      [1, "interrupted", null],
      [2, null, "drained"],
    ]);
  });

  it("a change to running with no wakeup waits from the last change of status", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    const second = await client.runs.update(run.id, { status: "running", runner: RUNNER });
    expect((await turnsOf(db, run.id))[1]).toEqual({
      n: 2,
      queuedAt: waiting.statusAt,
      startedAt: second.statusAt,
      endedAt: null,
      endStatus: null,
      wakeupReason: null,
    });
  });

  it("a change to queued drops the open turn, and the next claim starts turn 1 again", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "queued", heldBy: ["WT-2"] });
    expect(await turnsOf(db, run.id)).toEqual([]);
    await client.runs.update(run.id, { heldBy: [] });
    const again = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    expect(await turnsOf(db, run.id)).toEqual([expect.objectContaining({ n: 1, queuedAt: run.createdAt, startedAt: again.claimedAt })]);
  });

  it("the claim of a run sent back to the queue after a usage-limit cut starts turn 2 with reason usage-limit, waiting from the dueAt", async () => {
    const { client, db } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
    const run = await claimed(client);
    const resumeAt = "2026-10-20T09:00:01.000Z";
    const interrupted = await client.runs.interrupt(run.id, "Usage limit.", { resumeAt, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    vi.setSystemTime(new Date("2026-10-20T09:00:02.000Z"));
    // The cut came before the agent started: the runner sends the run back to the queue, and a claim starts its turn.
    await client.runs.update(run.id, { status: "queued", error: null });
    await client.wakeups.ack(wakeup.id);
    const again = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    expect(Date.parse(resumeAt)).toBeGreaterThan(Date.parse(interrupted.statusAt));
    expect(await turnsOf(db, run.id)).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: null },
      { n: 2, queuedAt: resumeAt, startedAt: again.claimedAt, endedAt: null, endStatus: null, wakeupReason: "usage-limit" },
    ]);
    expect(Date.parse(again.claimedAt!)).toBeGreaterThanOrEqual(Date.parse(resumeAt));
  });

  it("the claim of a run sent back to the queue after a drained cut starts turn 2 with reason drained, and with no cut a later turn waits from the time the run went back to the queue", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    const interrupted = await client.runs.interrupt(run.id, "Drained.", { drained: true, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    await client.runs.update(run.id, { status: "queued", error: null });
    await client.wakeups.ack(wakeup.id);
    const second = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    const waiting = await client.runs.update(run.id, { status: "waiting", runner: RUNNER });
    await sleep(5);
    const queued = await client.runs.update(run.id, { status: "queued" });
    const third = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    expect(Date.parse(queued.statusAt)).toBeGreaterThan(Date.parse(waiting.statusAt));
    expect(await turnsOf(db, run.id)).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: null },
      // The drained wakeup comes before the end of turn 1: turn 2 waits from that end.
      { n: 2, queuedAt: interrupted.statusAt, startedAt: second.claimedAt, endedAt: waiting.statusAt, endStatus: "waiting", wakeupReason: "drained" },
      { n: 3, queuedAt: queued.statusAt, startedAt: third.claimedAt, endedAt: null, endStatus: null, wakeupReason: null },
    ]);
  });

  it("a claimed run from before the log gets no turn on a change to running", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await db.delete(runTurns).where(eq(runTurns.runId, run.id));
    await db.update(runs).set({ claimedAt: run.statusAt }).where(eq(runs.id, run.id));
    await client.runs.update(run.id, { status: "waiting" });
    await client.runs.update(run.id, { status: "running" });
    expect(await turnsOf(db, run.id)).toEqual([]);
  });
});
