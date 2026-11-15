import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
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

// The pending wakeup of the run, also one that is not due yet.
async function wakeupOf(db: Db, runId: string) {
  const [row] = await db
    .select()
    .from(wakeups)
    .where(and(eq(wakeups.runId, runId), isNull(wakeups.ackedAt)));
  return row!;
}

// A claimed run of a new watch on WT-1.
async function claimed(client: Client) {
  await client.watches.create({ issue: "WT-1" });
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
    const run = await claimed(client);
    const resumeAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const interrupted = await client.runs.interrupt(run.id, "Usage limit.", { resumeAt, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    expect(wakeup).toMatchObject({ reason: "usage-limit", dueAt: resumeAt });
    const second = await client.runs.update(run.id, { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER });
    await client.wakeups.ack(wakeup.id);
    const failed = await client.runs.update(run.id, { status: "failed", error: "boom", runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual([
      { n: 1, queuedAt: run.createdAt, startedAt: run.claimedAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: null },
      { n: 2, queuedAt: resumeAt, startedAt: second.statusAt, endedAt: failed.statusAt, endStatus: "failed", wakeupReason: "usage-limit" },
    ]);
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

  it("a chat turn on the run starts no turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const before = await turnsOf(db, run.id);
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "done", error: null }, runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual(before);
    await client.runs.update(run.id, { status: "done", chatBefore: null, runner: RUNNER });
    expect(await turnsOf(db, run.id)).toEqual(before);
  });

  it("a retry of the same change to running starts no second turn", async () => {
    const { client, db } = await setup();
    const run = await claimed(client);
    await client.runs.interrupt(run.id, "Drained.", { drained: true, runner: RUNNER });
    const wakeup = await wakeupOf(db, run.id);
    const change = { status: "running", error: null, wakeupId: wakeup.id, runner: RUNNER } as const;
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
