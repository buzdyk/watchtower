import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runs, watches } from "../src/db/schema.ts";
import {
  agentRun,
  answerInput,
  decisionInput,
  findingInput,
  issueInput,
  questionInput,
  reviewInput,
  scopingWatchWithoutIssue,
  setup,
  syncTodo,
} from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

describe("watches", () => {
  it("starts a watch without an issue from a prompt, with a chat run", async () => {
    const { call } = await setup();
    const { status, body } = await call("POST", "/watches", { prompt: "Look into the runner logs", issue: null });
    expect(status).toBe(201);
    expect(body.watch).toMatchObject({ issue: null });
    expect(body.watch.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.run).toMatchObject({
      watchId: body.watch.id,
      issue: null,
      kind: "chat",
      prompt: "Look into the runner logs",
      status: "queued",
    });
  });

  it("starts a watch on an issue without a prompt, with a scoping run", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "scoping", prompt: "" });
  });

  it("starts a watch on an issue with a prompt, with a scoping run", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Keep it small", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ issue: "WT-1", kind: "scoping", prompt: "Keep it small" });
  });

  it("lists only the watches of the issues, in any state, newest first, with the issue filter too", async () => {
    const { client, call } = await setup();
    const done = await client.watches.create({ prompt: "", issue: "WT-1" });
    await client.runs.update(done.run.id, { status: "done" });
    await client.watches.done(done.watch.id);
    const open = await client.watches.create({ prompt: "", issue: "WT-1" });
    const other = await client.watches.create({ prompt: "", issue: "WT-2" });
    const outside = await client.watches.create({ prompt: "", issue: "WT-3" });
    const chat = await client.watches.create({ prompt: "Look into the logs", issue: null });
    const ids = (rows: { id: string }[]) => rows.map((w) => w.id);

    expect(ids(await client.watches.list({ issues: ["WT-1", "WT-2", "WT-9"] }))).toEqual([
      other.watch.id,
      open.watch.id,
      done.watch.id,
    ]);
    expect(ids(await client.watches.list({ issues: ["WT-2", "WT-3"], issue: "WT-3" }))).toEqual([outside.watch.id]);
    // Both filters hold: WT-3 is not in issues, so no watch is in the result.
    expect(ids(await client.watches.list({ issues: ["WT-2"], issue: "WT-3" }))).toEqual([]);
    expect(ids(await client.watches.list())).toEqual([
      chat.watch.id,
      outside.watch.id,
      other.watch.id,
      open.watch.id,
      done.watch.id,
    ]);
    expect(ids((await call("GET", "/watches?issues=WT-2")).body)).toEqual([other.watch.id]);
    for (const query of ["issues=", "issues=WT-1,", "issues=WT-1,nope"]) {
      expect((await call("GET", `/watches?${query}`)).status, query).toBe(400);
    }
  });

  it("returns 400 on the prompt without an issue key and a prompt", async () => {
    const { call, client } = await setup();
    const { status, body } = await call("POST", "/watches", { prompt: "  ", issue: null });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "prompt", message: "write a prompt, or give an issue key" }]);
    expect(await client.watches.list()).toEqual([]);
  });

  // Postgres does not store U+0000.
  it("returns 400 on U+0000 in the path", async () => {
    const { call } = await setup();
    const { status, body } = await call("GET", "/watches/a%00b");
    expect(status).toBe(400);
    expect(body.error).toBe("U+0000 in the path or the query");
  });

  it("starts a watch on an issue with an implementation run, and not without an issue", async () => {
    const { call, client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    expect(run).toMatchObject({ issue: "WT-1", kind: "implementation", fromSighting: false });

    const { status, body } = await call("POST", "/watches", { prompt: "Build it", kind: "implementation" });
    expect(status).toBe(400);
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    // The transaction leaves no watch without its run.
    expect(await client.watches.list()).toHaveLength(1);
  });

  it("gives each run of a watch its last heartbeat, or null before the runner starts it", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    expect(dev.fromSighting).toBe(false);
    await client.runs.update(dev.id, { status: "running" });
    const beat = await client.runs.heartbeat(dev.id);
    expect((await client.watches.get(watch.id)).runs.map((r) => [r.status, r.lastHeartbeatAt])).toEqual([
      ["done", null],
      ["running", beat.lastHeartbeatAt],
    ]);
  });

  it("gets a watch with its runs, oldest first, and lists watches by issue, newest first", async () => {
    const { client } = await setup();
    const first = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(first.run.id, { status: "done" });
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: first.watch.id, kind: "implementation" });
    const other = await client.watches.create({ prompt: "Explore" });
    await client.runs.update(dev.id, { status: "done" });
    await client.watches.done(first.watch.id);
    const second = await client.watches.create({ issue: "WT-1" });

    const got = await client.watches.get(first.watch.id);
    expect(got).toMatchObject({ id: first.watch.id, issue: "WT-1", createdAt: first.watch.createdAt });
    expect(got.runs.map((r) => r.id)).toEqual([first.run.id, dev.id]);

    expect((await client.watches.list({ issue: "WT-1" })).map((w) => w.id)).toEqual([
      second.watch.id,
      first.watch.id,
    ]);
    expect((await client.watches.list()).map((w) => w.id)).toEqual([
      second.watch.id,
      other.watch.id,
      first.watch.id,
    ]);
  });

  it("returns 404 for an unknown watch", async () => {
    const { client } = await setup();
    expect(await errorOf(client.watches.get("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });

  it("allows one queued, running, waiting or interrupted run per watch, with or without an issue", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "chat", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
    });
    for (const status of ["running", "waiting"] as const) {
      await client.runs.update(run.id, { status });
      expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "chat", prompt: "Go on" }))).toMatchObject({
        status: 409,
      });
    }
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "chat", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
    });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.create({ watchId: watch.id, kind: "chat", prompt: "Go on" })).status).toBe("queued");
    // A second watch on the same issue does not start a second active run for the issue.
    await client.watches.create({ issue: "WT-1" });
    expect(await errorOf(client.watches.create({ issue: "WT-1" }))).toMatchObject({ status: 409 });
    expect(await client.watches.list({ issue: "WT-1" })).toHaveLength(1);
  });
});

describe("mark a watch done", () => {
  // A watch with a running run whose agent started, so that its agent can record extractions.
  async function withRun() {
    const t = await setup();
    const run = await agentRun(t.client, "WT-1");
    const watch = await t.client.watches.get(run.watchId);
    return { ...t, watch, run };
  }

  it("starts a watch with no doneAt", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ prompt: "Explore" });
    expect(watch.doneAt).toBeNull();
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("sets doneAt when no run is queued, running, waiting or interrupted and no extraction is unfiled", async () => {
    const { call, client, watch, run } = await withRun();
    const filed = await client.extractions.record({ runId: run.id, title: "Filed", team: "WT" });
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ runId: run.id, title: "Dropped", team: "WT" });
    await client.extractions.drop(dropped.id);
    await client.runs.update(run.id, { status: "done" });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-21T12:00:00.000Z"));
    const { status, body } = await call("POST", `/watches/${watch.id}/done`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: watch.id, issue: "WT-1", createdAt: watch.createdAt });
    expect(body.doneAt).toBe("2026-10-21T12:00:00.000Z");
    const got = await client.watches.get(watch.id);
    expect(got.doneAt).toBe(body.doneAt);
    // The run status does not change.
    expect(got.runs.map((r) => r.status)).toEqual(["done"]);
    expect((await client.watches.list()).map((w) => w.doneAt)).toEqual([body.doneAt]);
    // A second call, one hour later, keeps the first doneAt.
    vi.setSystemTime(new Date("2026-10-21T13:00:00.000Z"));
    expect((await client.watches.done(watch.id)).doneAt).toBe("2026-10-21T12:00:00.000Z");
    expect((await client.watches.get(watch.id)).doneAt).toBe("2026-10-21T12:00:00.000Z");
  });

  it("returns 409 while a run of the watch is queued, running, waiting or interrupted", async () => {
    const { client, watch, run } = await withRun();
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "the watch has a queued, running, waiting or interrupted run" },
    });
    // The question is answered, so no open question blocks. The run waits for its resume.
    const question = await client.questions.create(questionInput(run.id));
    // The runner sets the run waiting after the turn of the question.
    await client.runs.update(run.id, { status: "waiting" });
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "the watch has a queued, running, waiting or interrupted run" },
    });
    await client.runs.update(run.id, { status: "failed" });
    await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("ends a scoping run that waits only for the publish of its draft, and leaves the draft unpublished", async () => {
    const { client, watch, run } = await withRun();
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    // The agent saved no spec, so the API refuses the publish, and the run waits.
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.watches.get(watch.id)).draftWaitRunId).toBe(run.id);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-21T12:00:00.000Z"));
    expect((await client.watches.done(watch.id)).doneAt).toBe("2026-10-21T12:00:00.000Z");
    const got = await client.watches.get(watch.id);
    expect(got.runs.map((r) => [r.status, r.updatedAt])).toEqual([["done", "2026-10-21T12:00:00.000Z"]]);
    expect(got.draftWaitRunId).toBeNull();
    expect((await client.drafts.get("WT-1")).completedAt).toBeNull();
  });

  it("returns 409 for a run that holds its draft while it waits for a wakeup or a question, or is not waiting", async () => {
    const { client, watch, run } = await withRun();
    await client.drafts.open("WT-1", { runId: run.id, members: [{ key: "WT-1", updatedAt: "2026-10-20T10:00:00.000Z" }] });
    const blocked = { status: 409, body: { error: "the watch has a queued, running, waiting or interrupted run" } };
    // A running run holds the draft.
    expect((await client.watches.get(watch.id)).draftWaitRunId).toBeNull();
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject(blocked);
    // The run waits for the answer to its question.
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
    // The answer waits for its run: the wakeup has no ack.
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    expect((await client.watches.get(watch.id)).draftWaitRunId).toBeNull();
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject(blocked);
    expect((await client.watches.get(watch.id)).runs.map((r) => r.status)).toEqual(["waiting"]);
  });

  it("returns 409 while the watch has unfiled extractions, also one that the runner files", async () => {
    const { client, watch, run } = await withRun();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    const first = await client.extractions.record({ runId: run.id, title: "First", team: "WT" });
    const second = await client.extractions.record({ runId: run.id, title: "Second", team: "NS" });
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "the watch has 2 unfiled extractions" },
    });

    await client.extractions.drop(first.id);
    await client.extractions.file(second.id);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "the watch has 1 unfiled extraction" },
    });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();

    await client.extractions.link(second.id, { issue: "WT-200" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("returns 409 while a run of the watch has an open question, and 200 once it is answered", async () => {
    const { client, watch, run } = await withRun();
    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a run of the watch has an open question" },
    });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();

    // An open question of a run in another watch does not block.
    const otherRun = await agentRun(client, "WT-2");
    await client.questions.create(questionInput(otherRun.id));
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    // The runner gives the answer to the agent and acks its wakeup.
    const [wakeup] = (await client.wakeups.pending()).filter((w) => w.runId === run.id);
    await client.wakeups.ack(wakeup!.id);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("tells when the latest run ended with no Agent SDK session ID", async () => {
    const { client, watch, run } = await withRun();
    // Queued, then running: the agent starts or works.
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(false);
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(true);
    // A run with an Agent SDK session ID resumes on a message.
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(false);
    // A failed run whose agent never started.
    const other = await client.watches.create({ issue: "WT-2" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(false);
    await client.runs.update(other.run.id, { status: "failed", error: "claim failed" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(true);
  });

  it("returns 409 while a message waits for a new run because the latest run did not start", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    await client.watches.addMessage(watch.id, { text: "Use SQLite." });
    expect(await client.wakeups.pending()).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a message waits for the agent" },
    });

    // A new run reads the message: it gets the wakeup when its agent gets a session, and the runner acks it.
    const next = await client.runs.create({ watchId: watch.id, kind: "scoping" });
    await client.runs.update(next.id, { status: "running" });
    await client.runs.heartbeat(next.id);
    await client.runs.update(next.id, { sdkSessionId: "sdk-1" });
    const [wakeup] = await client.wakeups.pending();
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(next.id, { status: "done" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("returns 409 while a message waits for the agent, and 200 once the runner acks its wakeup", async () => {
    const { client, watch, run } = await withRun();
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a message waits for the agent" },
    });

    // A message that waits in another watch does not block.
    const other = await agentRun(client, "WT-2");
    await client.watches.addMessage(other.watchId, { text: "Wait." });
    const [mine] = (await client.wakeups.pending()).filter((w) => w.runId === run.id);
    await client.wakeups.ack(mine!.id);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("opens a done watch again when one of its runs asks a question", async () => {
    const { client, watch, run } = await withRun();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();

    // A decision that the agent records is answered, so the watch stays done.
    const { recommendation: _, ...decision } = questionInput(run.id);
    await client.questions.record({ ...decision, runId: run.id, pick: "a", reason: "Small" });
    expect((await client.watches.get(watch.id)).doneAt).not.toBeNull();
    const question = await client.questions.create(questionInput(run.id));
    expect(question.status).toBe("open");
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
    expect((await client.watches.list()).map((w) => w.doneAt)).toEqual([null]);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
  });

  it("keeps doneAt null when a run ends", async () => {
    const { client, watch, run } = await withRun();
    expect((await client.runs.update(run.id, { status: "done" })).status).toBe("done");
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
    await syncTodo(client);
    const next = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    await client.runs.update(next.id, { status: "failed", error: "It broke." });
    const got = await client.watches.get(watch.id);
    expect(got.doneAt).toBeNull();
    expect(got.runs.map((r) => r.status)).toEqual(["done", "failed"]);
  });

  it("opens a done watch again on reopen, and the watch takes runs and messages again", async () => {
    const { client, watch, run } = await withRun();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "handoff" }))).toMatchObject({ status: 409 });

    const reopened = await client.watches.reopen(watch.id);
    expect(reopened).toMatchObject({ id: watch.id, doneAt: null });
    const got = await client.watches.get(watch.id);
    expect(got.doneAt).toBeNull();
    // The runs stay as they are.
    expect(got.runs.map((r) => r.status)).toEqual(["done"]);
    expect((await client.watches.addMessage(watch.id, { text: "One more thing" })).text).toBe("One more thing");
    expect((await client.runs.create({ watchId: watch.id, kind: "handoff" })).watchId).toBe(watch.id);
  });

  it("returns 409 for a second watch on the issue while the first is not done, and starts it once it is done", async () => {
    const { client, watch, run, db } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.create({ issue: "WT-1" }))).toMatchObject({
      status: 409,
      body: { error: `issue WT-1 already has a watch that is not done: ${watch.id}` },
    });
    expect(await db.select().from(watches)).toHaveLength(1);
    await client.watches.done(watch.id);
    expect((await client.watches.create({ issue: "WT-1" })).watch.issue).toBe("WT-1");
  });

  it("returns 409 on reopen while the issue store has no row of the issue, and opens the watch after the sync", async () => {
    const { client, watch, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect(await errorOf(client.watches.reopen(watch.id))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 is not in the issue store: it left its team, or it is not synced yet" },
    });
    await syncTodo(client);
    expect((await client.watches.reopen(watch.id)).doneAt).toBeNull();
  });

  it("returns 409 on reopen while another watch on the issue is not done", async () => {
    const { client, watch, run } = await withRun();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    const other = await client.watches.create({ issue: "WT-1" });
    expect(await errorOf(client.watches.reopen(watch.id))).toMatchObject({
      status: 409,
      body: { error: `issue WT-1 already has a watch that is not done: ${other.watch.id}` },
    });
  });

  it("stores the question of a run of a done watch and keeps the watch done while another watch on the issue is not done", async () => {
    const { client, watch, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    const other = await client.watches.create({ issue: "WT-1" });
    const question = await client.questions.create(questionInput(run.id));
    expect(question).toMatchObject({ status: "open", issue: "WT-1", watchId: watch.id });
    expect((await client.watches.get(watch.id)).doneAt).not.toBeNull();
    expect((await client.watches.get(other.watch.id)).doneAt).toBeNull();
    expect((await client.questions.list({ issue: "WT-1", status: "open" })).map((q) => q.id)).toEqual([question.id]);
  });

  it("keeps an open watch as it is on reopen", async () => {
    const { client, watch } = await withRun();
    expect((await client.watches.reopen(watch.id)).doneAt).toBeNull();
  });

  it("returns 404 for an unknown watch on reopen", async () => {
    const { client } = await setup();
    expect(await errorOf(client.watches.reopen("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });

  it("returns 404 for an unknown watch", async () => {
    const { client } = await setup();
    expect(await errorOf(client.watches.done("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });
});

describe("mark a watch done on the merge of its PR", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const mergedAt = "2026-10-28T09:00:00.000Z";

  // A watch with a PR and a running run whose agent started.
  async function withPr() {
    const t = await setup();
    const run = await agentRun(t.client, "WT-1");
    const watch = await t.client.watches.setPr(run.watchId, { prUrl: pr });
    return { ...t, watch, run };
  }

  it("starts a watch with no prMergedAt and no mergeDoneAt", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(watch).toMatchObject({ prMergedAt: null, mergeDoneAt: null });
  });

  it("sets prMergedAt, mergeDoneAt and doneAt when all the checks of Mark done pass", async () => {
    const { call, client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:05:00.000Z"));
    const { status, body } = await call("POST", `/watches/${watch.id}/merged`, { prUrl: pr, mergedAt });
    expect(status).toBe(200);
    expect(body).toEqual({
      watch: { ...watch, prMergedAt: mergedAt, mergeDoneAt: "2026-10-28T09:05:00.000Z", doneAt: "2026-10-28T09:05:00.000Z" },
      blocked: null,
    });
    expect(await client.watches.get(watch.id)).toMatchObject(body.watch);
    expect(await client.inProgress.list()).toEqual([]);
  });

  it("sets prMergedAt and keeps the watch open with the reason of each check of Mark done that fails", async () => {
    const { client, db, watch, run } = await withPr();
    const blocked = async () => (await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).blocked;

    expect(await blocked()).toBe("the watch has a queued, running, waiting or interrupted run");
    expect(await client.watches.get(watch.id)).toMatchObject({ prMergedAt: mergedAt, mergeDoneAt: null, doneAt: null });

    const question = await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    expect(await blocked()).toBe("a run of the watch has an open question");
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    await client.runs.update(run.id, { status: "done" });
    expect(await blocked()).toBe("an answer waits for its run");
    expect(await client.watches.get(watch.id)).toMatchObject({ prMergedAt: mergedAt, mergeDoneAt: null, doneAt: null });
    for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);

    // No route starts a review run yet, so the test writes it to the store, in the watch.
    const at = new Date().toISOString();
    const [reviewer] = await db
      .insert(runs)
      .values({ id: randomUUID(), watchId: watch.id, issue: watch.issue, kind: "review", status: "done", sdkSessionId: "sdk-review", createdAt: at, updatedAt: at })
      .returning({ id: runs.id });
    const review = await client.reviews.create(reviewInput(reviewer!.id));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    expect(await blocked()).toBe("a review of the watch has an open finding");
    await client.findings.answer(finding.id, { ...answerInput(run.id), triage: "answer" });
    expect(await blocked()).toBe("an answer waits for its run");
    for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);

    await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect(await blocked()).toBe("a message waits for the agent");
    for (const w of await client.wakeups.pending()) await client.wakeups.ack(w.id);

    await client.extractions.record({ runId: run.id, title: "Retry the sync", team: "WT" });
    expect(await blocked()).toBe("the watch has 1 unfiled extraction");
    expect(await client.watches.get(watch.id)).toMatchObject({ prMergedAt: mergedAt, mergeDoneAt: null, doneAt: null });
  });

  // The unfiled check is last: the runner files the leftover extractions only when the other checks passed.
  it("returns the block of another check before the unfiled extractions", async () => {
    const { client, watch, run } = await withPr();
    await client.extractions.record({ runId: run.id, title: "Retry the sync", team: "WT" });
    expect((await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).blocked).toBe(
      "the watch has a queued, running, waiting or interrupted run",
    );
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).blocked).toBe(
      "the watch has 1 unfiled extraction",
    );
  });

  it("marks the watch done on a later call once the check passes, and keeps the first prMergedAt", async () => {
    const { client, watch, run } = await withPr();
    const first = await client.watches.merged(watch.id, { prUrl: pr, mergedAt });
    expect(first.blocked).not.toBeNull();
    await client.runs.update(run.id, { status: "done" });
    const later = await client.watches.merged(watch.id, { prUrl: pr, mergedAt: "2026-10-28T10:00:00.000Z" });
    expect(later.blocked).toBeNull();
    expect(later.watch.prMergedAt).toBe(mergedAt);
    expect(later.watch.mergeDoneAt).not.toBeNull();
    expect(later.watch.doneAt).toBe(later.watch.mergeDoneAt);
  });

  it("writes nothing when the merge marked the watch done once, also after the user reopened it", async () => {
    const { client, watch, run } = await withPr();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    const done = (await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).watch;
    expect(await client.watches.merged(watch.id, { prUrl: pr, mergedAt: "2026-10-28T10:00:00.000Z" })).toEqual({ watch: done, blocked: null });

    const reopened = await client.watches.reopen(watch.id);
    expect(reopened).toMatchObject({ doneAt: null, prMergedAt: mergedAt, mergeDoneAt: done.mergeDoneAt });
    expect(await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).toEqual({ watch: reopened, blocked: null });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("sets only prMergedAt on a watch that the user marked done, and keeps the first one", async () => {
    const { client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done" });
    const done = await client.watches.done(watch.id);
    expect(await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).toEqual({
      watch: { ...done, prMergedAt: mergedAt },
      blocked: null,
    });
    const again = await client.watches.merged(watch.id, { prUrl: pr, mergedAt: "2026-10-28T10:00:00.000Z" });
    expect(again).toEqual({ watch: { ...done, prMergedAt: mergedAt }, blocked: null });
  });

  it("returns 404 for an unknown watch, and 400 without a mergedAt or a PR URL", async () => {
    const { call, watch } = await withPr();
    expect(await call("POST", "/watches/missing/merged", { prUrl: pr, mergedAt })).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
    expect((await call("POST", `/watches/${watch.id}/merged`, {})).status).toBe(400);
    expect((await call("POST", `/watches/${watch.id}/merged`, { prUrl: pr, mergedAt: "yesterday" })).status).toBe(400);
    expect((await call("POST", `/watches/${watch.id}/merged`, { mergedAt })).status).toBe(400);
    expect((await call("POST", `/watches/${watch.id}/merged`, { prUrl: "https://example.com/9", mergedAt })).status).toBe(400);
  });

  it("rejects a mergedAt in the year 0000, which Postgres does not store, and leaves the watch open", async () => {
    const { call, client, watch, run } = await withPr();
    // The run is done: a merge with a valid mergedAt ends the watch.
    await client.runs.update(run.id, { status: "done" });
    expect((await call("POST", `/watches/${watch.id}/merged`, { prUrl: pr, mergedAt: "0000-01-01T00:00:00Z" })).status).toBe(400);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr, prMergedAt: null, mergeDoneAt: null, doneAt: null });
  });

  it("clears prMergedAt and mergeDoneAt on a new PR, so the merge of the new PR can end the watch", async () => {
    const { client, watch, run } = await withPr();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    await client.watches.merged(watch.id, { prUrl: pr, mergedAt });
    await client.watches.reopen(watch.id);
    // The same PR again keeps them.
    expect(await client.watches.setPr(watch.id, { prUrl: pr })).toMatchObject({ prMergedAt: mergedAt });
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    expect(await client.watches.setPr(watch.id, { prUrl: other })).toMatchObject({
      prUrl: other,
      prMergedAt: null,
      mergeDoneAt: null,
    });
    const merged = await client.watches.merged(watch.id, { prUrl: other, mergedAt: "2026-10-28T10:00:00.000Z" });
    expect(merged.watch).toMatchObject({ prMergedAt: "2026-10-28T10:00:00.000Z", doneAt: merged.watch.mergeDoneAt });
    expect(merged.watch.mergeDoneAt).not.toBeNull();
  });

  it("keeps prMergedAt and mergeDoneAt on a new URL of the same PR", async () => {
    const { client, watch, run } = await withPr();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    const done = (await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).watch;
    await client.watches.reopen(watch.id);
    const renamed = "https://github.com/buzdyk/tower/pull/9";
    expect(await client.watches.setPr(watch.id, { prUrl: renamed })).toMatchObject({
      prUrl: renamed,
      prMergedAt: mergedAt,
      mergeDoneAt: done.mergeDoneAt,
      doneAt: null,
    });
  });

  // The runner read the list while the watch had the PR pr, and a run gave the watch a new PR before the call.
  it("writes nothing when the merged PR is not the PR of the watch", async () => {
    const { client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done" });
    const other = await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    expect(await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).toEqual({ watch: other, blocked: null });
    expect(await client.watches.get(watch.id)).toMatchObject({ prMergedAt: null, mergeDoneAt: null, doneAt: null });
  });

  it("takes the merge of the PR of the watch at the URL of a renamed repo", async () => {
    const { client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done" });
    const renamed = "https://github.com/buzdyk/tower/pull/9";
    const { watch: done } = await client.watches.merged(watch.id, { prUrl: renamed, mergedAt });
    expect(done).toMatchObject({ prUrl: pr, prMergedAt: mergedAt });
    expect(done.mergeDoneAt).not.toBeNull();
  });
});

describe("store the merge verdict of a watch", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const headSha = "c".repeat(40);
  afterEach(() => vi.useRealTimers());

  it("starts a watch with no merge verdict", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(watch.mergeVerdict).toBeNull();
  });

  it("stores the verdict with the time of the call, and a new verdict replaces it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T10:00:00.000Z"));
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    const reasons = ["checks failed: test (failure)", "the PR touches hold paths: watchtower.yaml"];
    const held = await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "hold", reasons, headSha });
    expect(held.mergeVerdict).toEqual({ decision: "hold", reasons, headSha, at: "2026-10-31T10:00:00.000Z" });
    expect((await client.watches.get(watch.id)).mergeVerdict).toEqual(held.mergeVerdict);
    vi.setSystemTime(new Date("2026-10-31T10:01:00.000Z"));
    const merge = await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "merge", reasons: [], headSha });
    expect(merge.mergeVerdict).toEqual({ decision: "merge", reasons: [], headSha, at: "2026-10-31T10:01:00.000Z" });
    expect((await client.inProgress.list()).find((w) => w.id === watch.id)?.mergeVerdict).toEqual(merge.mergeVerdict);
  });

  it("refuses a body that is not a verdict", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    for (const body of [
      { prUrl: pr, decision: "maybe", reasons: [], headSha },
      { prUrl: pr, decision: "hold", reasons: [""], headSha },
      { prUrl: pr, decision: "hold", reasons: ["x"], headSha: "abc1234" },
      { prUrl: pr, decision: "hold", headSha },
      { decision: "hold", reasons: ["x"], headSha },
      { prUrl: "https://example.com/pull/9", decision: "hold", reasons: ["x"], headSha },
    ]) {
      expect((await call("PUT", `/watches/${watch.id}/merge-verdict`, body)).status).toBe(400);
    }
    expect((await client.watches.get(watch.id)).mergeVerdict).toBeNull();
  });

  it("returns 404 for an unknown watch", async () => {
    const { client } = await setup();
    expect(await errorOf(client.watches.mergeVerdict("missing", { prUrl: pr, decision: "wait", reasons: ["x"], headSha }))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });

  it("clears the verdict on a new PR, and keeps it on a new URL of the same PR", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "wait", reasons: ["checks pending: test"], headSha });
    const renamed = await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/tower/pull/9" });
    expect(renamed.mergeVerdict).toMatchObject({ decision: "wait" });
    const other = await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    expect(other.mergeVerdict).toBeNull();
  });

  it("writes no verdict of a PR that is not the PR of the watch, and returns the watch", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    const none = await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "merge", reasons: [], headSha });
    expect(none).toMatchObject({ prUrl: null, mergeVerdict: null });
    // The user sets PR 11 while the check of PR 9 runs.
    await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    const other = await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "merge", reasons: [], headSha });
    expect(other).toMatchObject({ prUrl: "https://github.com/buzdyk/watchtower/pull/11", mergeVerdict: null });
    expect((await client.watches.get(watch.id)).mergeVerdict).toBeNull();
    // A new URL of the same PR writes.
    const renamed = await client.watches.mergeVerdict(watch.id, { prUrl: "https://github.com/buzdyk/tower/pull/11", decision: "wait", reasons: ["x"], headSha });
    expect(renamed.mergeVerdict).toMatchObject({ decision: "wait" });
  });
});

describe("link an issue to a watch", () => {
  it("links the issue to a watch without one, and its runs take the issue", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const { watch, run } = await scopingWatchWithoutIssue(client, db, "Find the issue about the sync");
    await client.runs.update(run.id, { status: "running" });

    const linked = await client.watches.link(watch.id, { issue: "WT-7" });
    expect(linked).toEqual({ ...watch, issue: "WT-7" });
    expect(await client.runs.get(run.id)).toMatchObject({ issue: "WT-7", status: "running" });
    expect((await client.watches.list({ issue: "WT-7" })).map((w) => w.id)).toEqual([watch.id]);
    expect((await client.runs.list({ issue: "WT-7" })).map((r) => r.id)).toEqual([run.id]);
    // A run of the watch can now ask a question on the issue.
    expect(await client.questions.create(questionInput(run.id))).toMatchObject({ issue: "WT-7" });
    // The next run takes the issue too, and can be an implementation run.
    await client.runs.update(run.id, { status: "done" });
    expect(await client.runs.create({ watchId: watch.id, kind: "implementation" })).toMatchObject({ issue: "WT-7" });
  });

  // A link keeps updatedAt of a finished run: the run card and the inbox show it as the end of the run.
  it("keeps the end time of a stopped and of a done run of a chat when an issue is linked later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
    const done = await agentRun(client, null);
    vi.setSystemTime(new Date("2026-10-20T09:02:00.000Z"));
    const ended = await client.runs.update(done.id, { status: "done" });
    const run = await client.runs.create({ watchId: done.watchId, kind: "chat", prompt: "Go on" });
    await client.runs.update(run.id, { status: "running" });
    vi.setSystemTime(new Date("2026-10-20T09:05:00.000Z"));
    const stopped = await client.runs.stop(run.id);
    expect(stopped).toMatchObject({ status: "failed", stoppedAt: "2026-10-20T09:05:00.000Z", updatedAt: "2026-10-20T09:05:00.000Z" });

    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
    await client.watches.link(done.watchId, { issue: "WT-7" });
    expect(await client.runs.get(run.id)).toEqual({ ...stopped, issue: "WT-7" });
    expect(await client.runs.get(done.id)).toEqual({ ...ended, issue: "WT-7" });
  });

  // A question of a chat has no issue until the link.
  it("gives the issue to each question of the watch without an issue, and to no other question", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const run = await agentRun(client, null);
    const asked = await client.questions.create(questionInput(run.id));
    const decided = await client.questions.record({ ...decisionInput(run.id), toolCallId: "toolu_d" });
    expect([asked.issue, decided.issue]).toEqual([null, null]);
    await client.runs.update(run.id, { status: "done" });
    const { run: otherRun } = await scopingWatchWithoutIssue(client, db);
    const other = await client.questions.create(questionInput(otherRun.id));

    await client.watches.link(run.watchId, { issue: "WT-7" });
    expect(await client.questions.get(asked.id)).toEqual({ ...asked, issue: "WT-7" });
    expect(await client.questions.get(decided.id)).toEqual({ ...decided, issue: "WT-7" });
    expect((await client.questions.list({ issue: "WT-7" })).map((q) => q.id).sort()).toEqual([asked.id, decided.id].sort());
    expect((await client.questions.get(other.id)).issue).toBeNull();
  });

  it("gives the watch as it is for the same issue again", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const { watch } = await client.watches.create({ prompt: "Explore" });
    const linked = await client.watches.link(watch.id, { issue: "WT-7" });
    expect(await client.watches.link(watch.id, { issue: "WT-7" })).toEqual(linked);
    // Also when the issue closed after the link.
    await client.issues.upsert([
      issueInput({ key: "WT-7", status: "Done", closedAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    expect(await client.issues.get("WT-7")).toMatchObject({ status: "Done" });
    expect(await client.watches.link(watch.id, { issue: "WT-7" })).toEqual(linked);
  });

  it("returns 409 when the watch already has another issue", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: "the watch already has issue WT-1" },
    });
    expect((await client.watches.get(watch.id)).issue).toBe("WT-1");
  });

  it("returns 409 when another watch on the issue is not done, and links once that watch is done", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const first = await client.watches.create({ issue: "WT-7" });
    await client.runs.update(first.run.id, { status: "done" });
    const { watch, run } = await client.watches.create({ prompt: "Explore" });

    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: `issue WT-7 already has a watch that is not done: ${first.watch.id}` },
    });
    expect(await client.runs.get(run.id)).toMatchObject({ issue: null });

    await client.watches.done(first.watch.id);
    expect(await client.watches.link(watch.id, { issue: "WT-7" })).toMatchObject({ issue: "WT-7" });
  });

  it("returns 409 when the issue has an active run and no open watch", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const first = await client.watches.create({ issue: "WT-7" });
    await client.runs.update(first.run.id, { status: "done" });
    await client.watches.done(first.watch.id);
    // A run from before watches: it is active, and its watch is done.
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, first.run.id));
    const { watch, run } = await client.watches.create({ prompt: "Explore" });

    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-7 already has a queued, running, waiting or interrupted run" },
    });
    expect(await client.runs.get(run.id)).toMatchObject({ issue: null });
    expect((await client.watches.get(watch.id)).issue).toBeNull();
  });

  it("returns 409 when the watch is done", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7" })]);
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
  });

  it("returns 404 for an issue that is not in the issue store, and the watch and its runs keep no issue", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 404,
      body: { error: "issue WT-7 is not synced or does not exist" },
    });
    expect((await client.watches.get(watch.id)).issue).toBeNull();
    expect(await client.runs.get(run.id)).toMatchObject({ issue: null });
  });

  it("returns 409 for an issue with a close time", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7", status: "Todo", closedAt: "2026-10-02T00:00:00.000Z" })]);
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    const question = await client.questions.create(questionInput(run.id));
    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-7 is closed" },
    });
    expect((await client.watches.get(watch.id)).issue).toBeNull();
    expect(await client.runs.get(run.id)).toMatchObject({ issue: null });
    expect((await client.questions.get(question.id)).issue).toBeNull();
  });

  it("returns 409 for an issue with a closed status and no close time", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7", status: "Canceled", closedAt: null })]);
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    expect(await errorOf(client.watches.link(watch.id, { issue: "WT-7" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-7 is closed" },
    });
    expect((await client.watches.get(watch.id)).issue).toBeNull();
    expect(await client.runs.get(run.id)).toMatchObject({ issue: null });
  });

  it("makes an open sighting of the issue watched by the watch", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    await client.issues.upsert([issueInput({ key: "WT-7", status: "Backlog", updatedAt: "2099-01-01T00:00:00.000Z" })]);
    const [sighting] = await client.sightings.list({ status: "open" });
    expect(sighting).toMatchObject({ issue: "WT-7" });

    const { watch } = await client.watches.create({ prompt: "Explore" });
    await client.watches.link(watch.id, { issue: "WT-7" });
    expect(await client.sightings.list()).toMatchObject([{ issue: "WT-7", status: "watched", watchId: watch.id }]);
  });

  it("returns 400 on a key that is not an issue key, and 404 for an unknown watch", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ prompt: "Explore" });
    expect((await call("POST", `/watches/${watch.id}/issue`, { issue: "not a key" })).status).toBe(400);
    expect(await errorOf(client.watches.link("missing", { issue: "WT-7" }))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });
});

describe("set the PR of a watch", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";

  it("sets the PR and its time, and the watch gives it", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(watch).toMatchObject({ prUrl: null, prOpenedAt: null });

    const set = await client.watches.setPr(watch.id, { prUrl: pr });
    expect(set).toMatchObject({ id: watch.id, prUrl: pr });
    expect(set.prOpenedAt).not.toBeNull();
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr, prOpenedAt: set.prOpenedAt });
    expect((await client.inProgress.list())[0]).toMatchObject({ prUrl: pr });
  });

  it("keeps the time for the same PR again, and replaces the PR and its time for another", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    vi.setSystemTime(new Date("2026-10-26T11:00:00.000Z"));
    expect(await client.watches.setPr(watch.id, { prUrl: pr })).toMatchObject({ prOpenedAt: "2026-10-26T10:00:00.000Z" });
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    expect(await client.watches.setPr(watch.id, { prUrl: other })).toMatchObject({
      prUrl: other,
      prOpenedAt: "2026-10-26T11:00:00.000Z",
    });
  });

  it("writes openedAt as the time of a new PR, and keeps the time for the same PR again with or without openedAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T10:00:00.000Z"));
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    const openedAt = "2026-10-20T08:30:00.000Z";
    expect(await client.watches.setPr(watch.id, { prUrl: pr, openedAt })).toMatchObject({ prUrl: pr, prOpenedAt: openedAt });
    vi.setSystemTime(new Date("2026-10-26T11:00:00.000Z"));
    expect(await client.watches.setPr(watch.id, { prUrl: pr })).toMatchObject({ prOpenedAt: openedAt });
    expect(await client.watches.setPr(watch.id, { prUrl: pr, openedAt: "2026-10-21T08:30:00.000Z" })).toMatchObject({
      prOpenedAt: openedAt,
    });
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr, prOpenedAt: openedAt });
  });

  it("rejects an openedAt that is not a timestamp", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect((await call("POST", `/watches/${watch.id}/pr`, { prUrl: pr, openedAt: "yesterday" })).status).toBe(400);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: null, prOpenedAt: null });
  });

  it("rejects an openedAt in the year 0000, which Postgres does not store", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect((await call("POST", `/watches/${watch.id}/pr`, { prUrl: pr, openedAt: "0000-01-01T00:00:00Z" })).status).toBe(400);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: null, prOpenedAt: null });
  });

  it("sets the PR of a done watch, and the Done list gives it", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    await client.watches.setPr(watch.id, { prUrl: pr });
    expect(await client.done.list()).toMatchObject([{ kind: "watch", watch: { id: watch.id, prUrl: pr } }]);
  });

  it("rejects a PR that is not a URL, and a watch that does not exist", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    const invalid = await call("POST", `/watches/${watch.id}/pr`, { prUrl: "not a url" });
    expect(invalid.status).toBe(400);
    expect((await call("POST", "/watches/nope/pr", { prUrl: pr })).status).toBe(404);
  });

  // The runner compares PRs by their /pull/<n> part, so any other URL makes each run fail.
  it.each([
    ["a branch URL", "https://github.com/buzdyk/watchtower/tree/wt-372"],
    ["a repo URL", "https://github.com/buzdyk/watchtower"],
    ["a PR URL with a path after the number", "https://github.com/buzdyk/watchtower/pull/9/files"],
    ["a PR URL of another host", "https://gitlab.com/buzdyk/watchtower/pull/9"],
    ["a PR URL over http", "http://github.com/buzdyk/watchtower/pull/9"],
    ["a PR number with a leading zero", "https://github.com/buzdyk/watchtower/pull/09"],
    ["PR number 0", "https://github.com/buzdyk/watchtower/pull/0"],
    ["text before a PR URL", "see https://github.com/buzdyk/watchtower/pull/9"],
    ["a PR URL with an extra path segment", "https://github.com/buzdyk/watchtower/tree/main/pull/9"],
    ["a query in the repo of a PR URL", "https://github.com/buzdyk/watchtower?x=/pull/9"],
    ["a fragment in the repo of a PR URL", "https://github.com/buzdyk/watchtower#/pull/9"],
  ])("rejects %s with a 400 and keeps the PR", async (_, url) => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    const res = await call("POST", `/watches/${watch.id}/pr`, { prUrl: url });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("not a GitHub pull request URL");
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr });
  });
});

describe("start a run in a watch", () => {
  // A watch on WT-1 whose scoping run ended, with the issue in the status.
  async function scoped(status = "Todo") {
    const ctx = await setup();
    await ctx.client.issues.upsert([issueInput({ status })]);
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1" });
    await ctx.client.runs.update(run.id, { status: "done" });
    return { ...ctx, watch };
  }

  it("queues a run of the kind on a watch with an issue in Todo, with the prompt as its first user message", async () => {
    const { call, client, watch } = await scoped();
    const { status, body } = await call("POST", `/watches/${watch.id}/runs`, { kind: "implementation", prompt: "Keep it small" });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: watch.id,
      issue: "WT-1",
      kind: "implementation",
      prompt: "Keep it small",
      status: "queued",
      fromSighting: false,
    });
    const got = await client.watches.get(watch.id);
    expect(got.issueStatus).toBe("Todo");
    expect(got.runs.map((r) => r.kind)).toEqual(["scoping", "implementation"]);
    // No message: the prompt is empty, and the run starts from the issue only.
    await client.runs.update(body.id, { status: "done" });
    expect(await client.watches.startRun(watch.id, { kind: "implementation" })).toMatchObject({ prompt: "", status: "queued" });
  });

  // A dev run that failed leaves its issue in In Progress.
  it("queues an implementation run on a watch whose issue is In Progress after a failed dev run", async () => {
    const { client, watch } = await scoped("In Progress");
    const failed = await client.watches.startRun(watch.id, { kind: "implementation", prompt: "" });
    await client.runs.update(failed.id, { status: "failed" });
    const got = await client.watches.startRun(watch.id, { kind: "implementation", prompt: "Again" });
    expect(got).toMatchObject({ watchId: watch.id, kind: "implementation", prompt: "Again", status: "queued" });
    expect((await client.watches.get(watch.id)).runs.map((r) => [r.kind, r.status])).toEqual([
      ["scoping", "done"],
      ["implementation", "failed"],
      ["implementation", "queued"],
    ]);
  });

  it("returns 409 for an implementation run when the issue is not in Todo or In Progress or not synced, and not for a scoping run", async () => {
    const { client, watch } = await scoped("Scoping");
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "implementation", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 is Scoping: a dev run needs Todo or In Progress" },
    });
    expect(await client.watches.startRun(watch.id, { kind: "scoping", prompt: "Go on" })).toMatchObject({ kind: "scoping" });
    const other = await setup();
    const { watch: unsynced, run } = await other.client.watches.create({ issue: "WT-2" });
    await other.client.runs.update(run.id, { status: "done" });
    expect(await errorOf(other.client.watches.startRun(unsynced.id, { kind: "implementation", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-2 is not synced: a dev run needs Todo or In Progress" },
    });
    expect((await other.client.watches.get(unsynced.id)).issueStatus).toBeNull();
  });

  it("returns 409 for an implementation run when the issue has an empty status", async () => {
    const { client, watch } = await scoped("");
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "implementation", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 is unknown: a dev run needs Todo or In Progress" },
    });
  });

  it("returns 409 for an implementation run in a watch without an issue from before chats", async () => {
    const { client, db } = await setup();
    const { watch, run } = await scopingWatchWithoutIssue(client, db);
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "implementation", prompt: "Build it" }))).toMatchObject({
      status: 409,
      body: { error: "a dev run needs a watch with an issue" },
    });
    expect((await client.watches.get(watch.id)).issueStatus).toBeNull();
  });

  it("returns 409 while a run of the watch is queued or running", async () => {
    const { client, watch } = await scoped();
    const run = await client.watches.startRun(watch.id, { kind: "implementation", prompt: "" });
    for (const status of ["queued", "running"] as const) {
      if (status === "running") await client.runs.update(run.id, { status });
      expect(await errorOf(client.watches.startRun(watch.id, { kind: "implementation", prompt: "" }))).toMatchObject({
        status: 409,
        body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
      });
    }
  });

  it("returns 409 on a done watch", async () => {
    const { client, watch } = await scoped();
    await client.watches.done(watch.id);
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "implementation", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
  });

  // The done check comes before the scoping check: a done watch says that it is done, also when the issue
  // has not passed scoping.
  it("returns 409 'the watch is done' on a done watch whose issue is in Scoping", async () => {
    const { call, client, watch } = await scoped("Scoping");
    await client.watches.done(watch.id);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "implementation", prompt: "" })).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
  });

  it("returns 404 for an unknown watch, and 400 on a kind that the user cannot start", async () => {
    const { call, watch } = await scoped();
    expect((await call("POST", "/watches/missing/runs", { kind: "implementation", prompt: "" })).status).toBe(404);
    expect((await call("POST", `/watches/${watch.id}/runs`, { kind: "review", prompt: "" })).status).toBe(400);
  });
});

describe("the status gate of a dev run", () => {
  const refused = (issue: string, status: string) => ({
    status: 409,
    body: { error: `issue ${issue} is ${status}: a dev run needs Todo or In Progress` },
  });

  // A watch on WT-1 whose scoping run ended, with the issue in the status, or not synced for null.
  async function scopedWatch(status: string | null) {
    const ctx = await setup();
    if (status !== null) await ctx.client.issues.upsert([issueInput({ status })]);
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1" });
    await ctx.client.runs.update(run.id, { status: "done" });
    return { ...ctx, watch };
  }

  for (const route of ["POST /watches/:id/runs", "POST /runs"] as const) {
    const start = (call: Awaited<ReturnType<typeof setup>>["call"], watchId: string, kind = "implementation") =>
      route === "POST /runs"
        ? call("POST", "/runs", { watchId, kind })
        : call("POST", `/watches/${watchId}/runs`, { kind, prompt: "" });

    for (const status of ["Todo", "In Progress"]) {
      it(`${route} queues a dev run on an issue in ${status}`, async () => {
        const { call, watch } = await scopedWatch(status);
        expect(await start(call, watch.id)).toMatchObject({ status: 201, body: { kind: "implementation", status: "queued" } });
      });
    }

    for (const [status, shown] of [["Scoping", "Scoping"], [null, "not synced"]] as const) {
      it(`${route} returns 409 for a dev run on an issue that is ${shown}, and writes no run`, async () => {
        const { call, client, watch } = await scopedWatch(status);
        expect(await start(call, watch.id)).toEqual(refused("WT-1", shown));
        expect((await client.watches.get(watch.id)).runs.map((r) => r.kind)).toEqual(["scoping"]);
      });
    }
  }

  // The check of the chat comes before the check of the status, on both routes.
  it("POST /runs and POST /watches/:id/runs return 400 for a dev run in a chat on an issue in Scoping", async () => {
    const { call, client } = await setup();
    await client.issues.upsert([issueInput({ status: "Scoping" })]);
    const { watch, run } = await client.watches.create({ prompt: "Look", kind: "chat" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.link(watch.id, { issue: "WT-1" });
    const chatOnly = { status: 400, body: { error: "a chat takes only chat runs, not an implementation run" } };
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "implementation" })).toMatchObject(chatOnly);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "implementation", prompt: "" })).toMatchObject(chatOnly);
  });

  it("POST /runs starts a scoping, handoff or merge run on an issue that is not synced", async () => {
    const { client, watch } = await scopedWatch(null);
    for (const kind of ["scoping", "handoff", "merge"] as const) {
      const run = await client.runs.create({ watchId: watch.id, kind, prompt: "Go on" });
      expect(run).toMatchObject({ kind, status: "queued" });
      await client.runs.update(run.id, { status: "done" });
    }
  });

  for (const status of ["Todo", "In Progress"]) {
    it(`POST /watches starts a watch with a dev run on an issue in ${status}`, async () => {
      const { call, client } = await setup();
      await client.issues.upsert([issueInput({ status })]);
      expect(await call("POST", "/watches", { issue: "WT-1", kind: "implementation" })).toMatchObject({
        status: 201,
        body: { watch: { issue: "WT-1" }, run: { kind: "implementation", status: "queued" } },
      });
    });
  }

  for (const [status, shown] of [["Scoping", "Scoping"], [null, "not synced"]] as const) {
    it(`POST /watches returns 409 for a dev run on an issue that is ${shown}, and writes no watch and no run`, async () => {
      const { call, client } = await setup();
      if (status !== null) await client.issues.upsert([issueInput({ status })]);
      expect(await call("POST", "/watches", { issue: "WT-1", kind: "implementation" })).toEqual(refused("WT-1", shown));
      expect(await client.watches.list()).toEqual([]);
      expect(await client.runs.list()).toEqual([]);
    });
  }

  it("POST /watches starts a scoping, handoff or merge run on an issue that is not synced, and a chat", async () => {
    const { client } = await setup();
    for (const [i, kind] of (["scoping", "handoff", "merge"] as const).entries()) {
      const { run } = await client.watches.create({ issue: `WT-${i + 1}`, kind });
      expect(run).toMatchObject({ kind, status: "queued" });
    }
    expect((await client.watches.create({ prompt: "Look", kind: "chat" })).run).toMatchObject({ kind: "chat" });
  });
});

describe("the closed gate of a scoping run", () => {
  const closed = { status: 409, body: { error: "issue WT-1 is closed" } };
  // The closed issues: a status in CLOSED_STATUSES, or a close time.
  const closings = [
    ["Done", { status: "Done", closedAt: "2026-10-02T00:00:00.000Z" }],
    ["Canceled", { status: "Canceled", closedAt: null }],
    ["Duplicate", { status: "Duplicate", closedAt: null }],
    ["a close time", { status: "Scoping", closedAt: "2026-10-02T00:00:00.000Z" }],
  ] as const;

  for (const [name, closing] of closings) {
    it(`POST /watches returns 409 for a scoping run on an issue that is closed by ${name}, and writes no watch and no run`, async () => {
      const { call, client } = await setup();
      await client.issues.upsert([issueInput(closing)]);
      expect(await call("POST", "/watches", { issue: "WT-1", kind: "scoping" })).toEqual(closed);
      // The default kind of a watch with an issue is scoping.
      expect(await call("POST", "/watches", { issue: "WT-1" })).toEqual(closed);
      expect(await client.watches.list()).toEqual([]);
      expect(await client.runs.list()).toEqual([]);
    });
  }

  for (const [status, shown] of [["Scoping", "open"], [null, "not synced"]] as const) {
    it(`POST /watches starts a scoping run on an issue that is ${shown}`, async () => {
      const { call, client } = await setup();
      if (status !== null) await client.issues.upsert([issueInput({ status })]);
      expect(await call("POST", "/watches", { issue: "WT-1", kind: "scoping" })).toMatchObject({
        status: 201,
        body: { watch: { issue: "WT-1" }, run: { kind: "scoping", status: "queued" } },
      });
    });
  }

  // A watch on WT-1 whose scoping run ended. The sync then writes the issue with the closing, or the issue is not
  // synced for null.
  async function scopedWatch(closing: { status: string; closedAt: string | null } | "open" | null) {
    const ctx = await setup();
    if (closing !== null) await ctx.client.issues.upsert([issueInput({ status: "Scoping" })]);
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1", kind: "scoping" });
    await ctx.client.runs.update(run.id, { status: "done" });
    if (closing !== null && closing !== "open") {
      await ctx.client.issues.upsert([issueInput({ ...closing, updatedAt: "2026-10-03T00:00:00.000Z" })]);
    }
    return { ...ctx, watch };
  }

  for (const route of ["POST /watches/:id/runs", "POST /runs"] as const) {
    const start = (call: Awaited<ReturnType<typeof setup>>["call"], watchId: string) =>
      route === "POST /runs"
        ? call("POST", "/runs", { watchId, kind: "scoping", prompt: "Again" })
        : call("POST", `/watches/${watchId}/runs`, { kind: "scoping", prompt: "Again" });

    for (const [name, closing] of closings) {
      it(`${route} returns 409 for a scoping run on an issue that is closed by ${name}, and writes no run`, async () => {
        const { call, client, watch } = await scopedWatch(closing);
        expect(await start(call, watch.id)).toEqual(closed);
        expect((await client.watches.get(watch.id)).runs.map((r) => r.status)).toEqual(["done"]);
      });
    }

    for (const [closing, shown] of [["open", "open"], [null, "not synced"]] as const) {
      it(`${route} queues a scoping run on an issue that is ${shown}`, async () => {
        const { call, watch } = await scopedWatch(closing);
        expect(await start(call, watch.id)).toMatchObject({ status: 201, body: { kind: "scoping", status: "queued" } });
      });
    }
  }

  // The checks of a done watch and of a chat come before the closed check, on both routes.
  it("POST /runs and POST /watches/:id/runs return 409 'the watch is done' for a scoping run on a done watch whose issue is Done", async () => {
    const { call, client, watch } = await scopedWatch({ status: "Done", closedAt: "2026-10-02T00:00:00.000Z" });
    await client.watches.done(watch.id);
    const done = { status: 409, body: { error: "the watch is done" } };
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "Again" })).toEqual(done);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" })).toEqual(done);
  });

  it("POST /runs and POST /watches/:id/runs return 400 for a scoping run in a chat whose issue is Done", async () => {
    const { call, client } = await setup();
    await client.issues.upsert([issueInput({ status: "Scoping" })]);
    const { watch, run } = await client.watches.create({ prompt: "Look", kind: "chat" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.link(watch.id, { issue: "WT-1" });
    await client.issues.upsert([
      issueInput({ status: "Done", closedAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);
    const chatOnly = { status: 400, body: { error: "a chat takes only chat runs, not a scoping run" } };
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "Again" })).toMatchObject(chatOnly);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" })).toMatchObject(chatOnly);
  });
});
