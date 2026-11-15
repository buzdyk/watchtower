import { describe, expect, it } from "vitest";
import { agentRun, questionInput, setup } from "./helpers.ts";

const note = "WT-1 is Done in Linear. No run reads this answer.";

// The runner refuses the resume of a run on a closed issue, or on an issue that it cannot read (a lasting error of
// Linear). The refusal fails the run and closes its open questions in one write (WT-704).
describe("PATCH /runs/:id with closeQuestions", () => {
  async function interruptedWithQuestion() {
    const ctx = await setup();
    const run = await agentRun(ctx.client);
    const question = await ctx.client.questions.create(questionInput(run.id));
    await ctx.client.runs.interrupt(run.id, "runner restarted");
    return { ...ctx, run, question };
  }

  it("fails the run and answers each open question from watchtower, with no wakeup", async () => {
    const { client, call, run, question } = await interruptedWithQuestion();
    const answered = await client.questions.create(questionInput(run.id));
    await client.questions.answer(answered.id, { optionKey: "a", text: null });
    const before = await client.wakeups.pending({ team: "WT" });

    const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "failed", error: "WT-1 is Done.", closeQuestions: note });
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "failed", error: "WT-1 is Done." });
    expect(await client.questions.get(question.id)).toMatchObject({
      status: "answered",
      answer: { optionKey: null, text: note, answeredBy: "watchtower", answeredAt: expect.any(String) },
    });
    // The question that the user answered keeps its answer.
    expect(await client.questions.get(answered.id)).toMatchObject({ answer: { optionKey: "a", answeredBy: "user" } });
    // No question-answered wakeup for the closed question.
    expect(await client.wakeups.pending({ team: "WT" })).toEqual(before);
  });

  it("leaves no open question and the run failed on a retry after a lost response", async () => {
    const { client, call, run, question } = await interruptedWithQuestion();
    const input = { status: "failed", error: "WT-1 is Done.", closeQuestions: note };
    expect((await call("PATCH", `/runs/${run.id}`, input)).status).toBe(200);
    const first = await client.questions.get(question.id);

    const { status, body } = await call("PATCH", `/runs/${run.id}`, input);
    expect(status).toBe(200);
    expect(body.status).toBe("failed");
    expect(await client.questions.get(question.id)).toEqual(first);
    expect(await client.questions.list({ runId: run.id, status: "open" })).toEqual([]);
  });

  it("leaves the open question of another run open", async () => {
    const { client, call, run, question } = await interruptedWithQuestion();
    const other = await agentRun(client, "WT-2");
    const otherQuestion = await client.questions.create(questionInput(other.id));

    expect((await call("PATCH", `/runs/${run.id}`, { status: "failed", error: "WT-1 is Done.", closeQuestions: note })).status).toBe(200);
    expect((await client.questions.get(question.id)).status).toBe("answered");
    expect(await client.questions.get(otherQuestion.id)).toMatchObject({ status: "open", answer: null });
  });

  it("returns 400 for closeQuestions with another status, with no status or with blank text", async () => {
    const { client, call, run, question } = await interruptedWithQuestion();
    for (const body of [{ status: "done", closeQuestions: note }, { status: "waiting", closeQuestions: note }, { closeQuestions: note }]) {
      expect((await call("PATCH", `/runs/${run.id}`, body)).status).toBe(400);
    }
    expect((await call("PATCH", `/runs/${run.id}`, { status: "failed", closeQuestions: "" })).status).toBe(400);
    expect((await call("PATCH", `/runs/${run.id}`, { status: "failed", closeQuestions: "   " })).status).toBe(400);
    expect((await client.runs.get(run.id)).status).toBe("interrupted");
    expect((await client.questions.get(question.id)).status).toBe("open");
  });

  it("lets Mark done pass after the refused update and the acks", async () => {
    const { client, run, question } = await interruptedWithQuestion();
    await client.runs.update(run.id, { status: "failed", error: "WT-1 is Done.", closeQuestions: note });
    // The runner acks the wakeups of the refused resume.
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    expect((await client.questions.get(question.id)).status).toBe("answered");
    expect((await client.watches.done(run.watchId!)).doneAt).not.toBeNull();
  });

  it("keeps the open question of a failed run without closeQuestions, and it blocks Mark done", async () => {
    const { client, run, question } = await interruptedWithQuestion();
    await client.runs.update(run.id, { status: "failed", error: "other" });
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);
    expect((await client.questions.get(question.id)).status).toBe("open");
    await expect(client.watches.done(run.watchId!)).rejects.toMatchObject({
      status: 409,
      body: { error: "a run of the watch has an open question" },
    });
  });
});
