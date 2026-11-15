import { describe, expect, it } from "vitest";
import { ApiRequestError, type Client, drainedError } from "@watchtower/contract";
import { agentRun, questionInput, setup } from "./helpers.ts";

const REASON = "The runner stopped before the turn ended.";
const LIMIT = "The turn stopped at a Claude usage limit.";
const RESET = "2026-10-28T15:00:00.000Z";
const EARLIER = "push_branch failed: the gate found a secret.";
const DRAINED = drainedError("Step 3 of the handoff: the fixes are committed. Next: re-grill the fix commits.");

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

// Interrupts the running run, then resumes it as the runner does: the ack and the status update. A send-replies
// wakeup stays pending: the end of the send acks it.
async function interruptAndResume(client: Client, runId: string) {
  const run = await client.runs.interrupt(runId, REASON);
  expect(run.status).toBe("interrupted");
  const pending = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === runId && w.reason !== "send-replies");
  for (const w of pending) await client.wakeups.ack(w.id);
  await client.runs.update(runId, { status: "running", error: null });
}

describe("interrupt", () => {
  it("sets a running run interrupted with the reason and adds a runner-restarted wakeup on the run", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const { status, body } = await call("POST", `/runs/${run.id}/interrupt`, { reason: REASON });
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "interrupted", error: REASON });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ runId: run.id, reason: "runner-restarted", refId: run.id }),
    ]);
  });

  it("keeps the watch busy while the run is interrupted", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.runs.interrupt(run.id, REASON);
    const err = await errorOf(client.watches.done(run.watchId!));
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(409);
  });

  it(`fails the run with no wakeup at the fourth interrupt in a row`, async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) await interruptAndResume(client, run.id);
    const failed = await client.runs.interrupt(run.id, REASON);
    expect(failed).toMatchObject({ status: "failed", error: "Interrupted 3 times in a row." });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("counts again from 0 after an answer wakes the run", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) await interruptAndResume(client, run.id);
    // The run asks, and it waits after the turn. The answer wakes it.
    const q = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting" });
    await client.questions.answer(q.id, { optionKey: "a" });
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    await client.runs.update(run.id, { status: "running", error: null });

    for (let i = 0; i < 3; i++) await interruptAndResume(client, run.id);
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("does not count a file-extraction wakeup of the run as a reset", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) {
      await interruptAndResume(client, run.id);
      const e = await client.extractions.record({ runId: run.id, title: `Work ${i}`, team: "WT" });
      await client.extractions.file(e.id);
    }
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("does not count a scoping-complete wakeup of the run as a reset", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    const markdown = "## What\nStore runs.\n\n## Scope\nThe API.\n\n## Done when\nTests pass.\n\n## Open\nNone.";
    await client.drafts.save("WT-1", { runId: run.id, turn: "t1", ref: "WT-1", action: "update", title: "Runs", markdown });
    for (let i = 0; i < 3; i++) {
      await interruptAndResume(client, run.id);
      // The user clicks Scoping complete, and the publish stops.
      await client.drafts.complete("WT-1");
      for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    }
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("does not count a send-replies wakeup of the run as a reset", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const reply = { threadId: "PRRT_B1", pr: 7, triage: "fix" as const, body: "Fixed." };
    for (let i = 0; i < 3; i++) {
      await interruptAndResume(client, run.id);
      // The run saves its draft replies, and the user sends them.
      const round = await client.runs.saveReplyRound(run.id, {
        repo: "buzdyk/rental-ledger",
        pr: 7,
        headSha: "abc1234abc1234abc1234abc1234abc1234abc12",
        pushSha: "def5678def5678def5678def5678def5678def56",
        replies: [reply],
      });
      await client.replyRounds.send(round.id);
    }
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("adds a usage-limit wakeup due at resumeAt with resumeAt, and pending gives its dueAt", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const { status, body } = await call("POST", `/runs/${run.id}/interrupt`, { reason: LIMIT, resumeAt: RESET });
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "interrupted", error: LIMIT });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ runId: run.id, reason: "usage-limit", refId: run.id, dueAt: RESET, then: null }),
    ]);
  });

  it("gives a null dueAt to a runner-restarted wakeup", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.runs.interrupt(run.id, REASON);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "runner-restarted", dueAt: null }),
    ]);
  });

  it("does not fail the run at a usage limit after INTERRUPT_LIMIT interrupts in a row", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) await interruptAndResume(client, run.id);
    const limited = await client.runs.interrupt(run.id, LIMIT, { resumeAt: RESET });
    expect(limited).toMatchObject({ status: "interrupted", error: LIMIT });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ reason: "usage-limit", dueAt: RESET })]);
  });

  it("does not count a usage-limit wakeup, and does not reset the count with it", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) {
      await interruptAndResume(client, run.id);
      await client.runs.interrupt(run.id, LIMIT, { resumeAt: RESET });
      for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("adds a drained wakeup on the run with drained, and keeps the note in the error", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const { status, body } = await call("POST", `/runs/${run.id}/interrupt`, { reason: DRAINED, drained: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: run.id, status: "interrupted", error: DRAINED });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ runId: run.id, reason: "drained", refId: run.id, dueAt: null }),
    ]);
  });

  it("does not fail the run at a drain after INTERRUPT_LIMIT interrupts in a row", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) await interruptAndResume(client, run.id);
    const drained = await client.runs.interrupt(run.id, DRAINED, { drained: true });
    expect(drained).toMatchObject({ status: "interrupted", error: DRAINED });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ reason: "drained" })]);
  });

  it("does not count a drained wakeup, and does not reset the count with it", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 3; i++) {
      await interruptAndResume(client, run.id);
      await client.runs.interrupt(run.id, DRAINED, { drained: true });
      for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  // A drained wakeup between restarts neither adds to the count nor starts it again.
  it("fails the run at the INTERRUPT_LIMIT restarts around a drained wakeup, not before", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (let i = 0; i < 2; i++) await interruptAndResume(client, run.id);
    await client.runs.interrupt(run.id, DRAINED, { drained: true });
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    await client.runs.update(run.id, { status: "running", error: null });
    await interruptAndResume(client, run.id);
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("failed");
  });

  it("returns 400 for a drained interrupt with resumeAt", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const res = await call("POST", `/runs/${run.id}/interrupt`, { reason: DRAINED, drained: true, resumeAt: RESET });
    expect(res.status).toBe(400);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("keeps chatBefore of the turn on the interrupted run", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    await client.runs.update(run.id, { status: "failed", error: EARLIER });
    await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status: "failed", error: EARLIER } });
    const interrupted = await client.runs.interrupt(run.id, LIMIT, { resumeAt: RESET });
    expect(interrupted).toMatchObject({ status: "interrupted", error: LIMIT, chatBefore: { status: "failed", error: EARLIER } });
    expect(await client.runs.get(run.id)).toMatchObject({ chatBefore: { status: "failed", error: EARLIER } });
  });

  it("returns 400 for a resumeAt that is not a timestamp", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    expect((await call("POST", `/runs/${run.id}/interrupt`, { reason: LIMIT, resumeAt: "later" })).status).toBe(400);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it.each(["done", "failed", "waiting"] as const)("returns 409 for a %s run and changes nothing", async (status) => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    await client.runs.update(run.id, { status });
    const before = await client.runs.get(run.id);
    const res = await call("POST", `/runs/${run.id}/interrupt`, { reason: REASON });
    expect(res.status).toBe(409);
    expect(await client.runs.get(run.id)).toEqual(before);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("refuses PATCH with status interrupted and changes nothing, as only the interrupt adds the wakeup", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const before = await client.runs.get(run.id);
    const res = await call("PATCH", `/runs/${run.id}`, { status: "interrupted" });
    expect(res.status).toBe(400);
    expect(await client.runs.get(run.id)).toEqual(before);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("returns 400 without a reason and 404 for an unknown run", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    expect((await call("POST", `/runs/${run.id}/interrupt`, { reason: " " })).status).toBe(400);
    expect((await call("POST", "/runs/nope/interrupt", { reason: REASON })).status).toBe(404);
  });
});

// The run that fails at INTERRUPT_LIMIT reads no answer: its open questions close in the same write (WT-897).
describe("interrupt at INTERRUPT_LIMIT with an open question", () => {
  const CLOSED = "The run failed: Interrupted 3 times in a row. No run reads this answer.";

  async function askedAndRestarted() {
    const ctx = await setup();
    const run = await agentRun(ctx.client);
    const question = await ctx.client.questions.create(questionInput(run.id));
    for (let i = 0; i < 3; i++) await interruptAndResume(ctx.client, run.id);
    return { ...ctx, run, question };
  }

  it("fails the run and answers each open question from watchtower, with no wakeup", async () => {
    const { client, run, question } = await askedAndRestarted();
    const failed = await client.runs.interrupt(run.id, REASON);
    expect(failed).toMatchObject({ status: "failed", error: "Interrupted 3 times in a row." });
    expect(await client.questions.get(question.id)).toMatchObject({
      status: "answered",
      answer: { optionKey: null, text: CLOSED, answeredBy: "watchtower", answeredAt: failed.statusAt },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("leaves the open question of another run open", async () => {
    const { client, run } = await askedAndRestarted();
    const other = await agentRun(client, "WT-2");
    const otherQuestion = await client.questions.create(questionInput(other.id));
    await client.runs.interrupt(run.id, REASON);
    expect(await client.questions.get(otherQuestion.id)).toMatchObject({ status: "open", answer: null });
  });

  it("lets Mark done pass after the run failed", async () => {
    const { client, run } = await askedAndRestarted();
    await client.runs.interrupt(run.id, REASON);
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });

  it("keeps the question open at an interrupt below INTERRUPT_LIMIT", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    const question = await client.questions.create(questionInput(run.id));
    expect((await client.runs.interrupt(run.id, REASON)).status).toBe("interrupted");
    expect(await client.questions.get(question.id)).toMatchObject({ status: "open", answer: null });
  });

  it("keeps the question open at a usage limit or a drain after INTERRUPT_LIMIT interrupts in a row", async () => {
    for (const options of [{ resumeAt: RESET }, { drained: true as const }]) {
      const { client, run, question } = await askedAndRestarted();
      expect((await client.runs.interrupt(run.id, LIMIT, options)).status).toBe("interrupted");
      expect(await client.questions.get(question.id)).toMatchObject({ status: "open", answer: null });
    }
  });
});
