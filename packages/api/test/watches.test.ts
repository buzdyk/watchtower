import { afterEach, describe, expect, it, vi } from "vitest";
import { questionInput, setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

describe("watches", () => {
  it("starts a watch without an issue from a prompt, with a scoping run", async () => {
    const { call } = setup();
    const { status, body } = await call("POST", "/watches", { prompt: "Look into the runner logs", issue: null });
    expect(status).toBe(201);
    expect(body.watch).toMatchObject({ issue: null });
    expect(body.watch.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.run).toMatchObject({
      watchId: body.watch.id,
      issue: null,
      kind: "scoping",
      prompt: "Look into the runner logs",
      status: "queued",
    });
  });

  it("starts a watch on an issue without a prompt, with a scoping run", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "scoping", prompt: "" });
  });

  it("starts a watch on an issue with a prompt, with a scoping run", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Keep it small", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ issue: "WT-1", kind: "scoping", prompt: "Keep it small" });
  });

  it("returns 400 on the prompt without an issue key and a prompt", async () => {
    const { call, client } = setup();
    const { status, body } = await call("POST", "/watches", { prompt: "  ", issue: null });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "prompt", message: "write a prompt, or give an issue key" }]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("starts a watch on an issue with an implementation run, and not without an issue", async () => {
    const { call, client } = setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    expect(run).toMatchObject({ issue: "WT-1", kind: "implementation" });

    const { status, body } = await call("POST", "/watches", { prompt: "Build it", kind: "implementation" });
    expect(status).toBe(400);
    expect(body.error).toBe("an implementation run needs a watch with an issue");
    // The transaction leaves no watch without its run.
    expect(await client.watches.list()).toHaveLength(1);
  });

  it("gives each run of a watch its session, or null before the runner starts one", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    const dev = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    const session = await client.sessions.create({ issue: "WT-1", kind: "implementation", summary: "Writing the tests" });
    await client.runs.update(dev.id, { status: "running", sessionId: session.id });
    expect((await client.watches.get(watch.id)).runs.map((r) => r.session)).toEqual([
      null,
      { id: session.id, status: "running", summary: "Writing the tests", lastHeartbeatAt: session.lastHeartbeatAt },
    ]);
  });

  it("gets a watch with its runs, oldest first, and lists watches by issue, newest first", async () => {
    const { client } = setup();
    const first = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(first.run.id, { status: "done" });
    const dev = await client.runs.create({ watchId: first.watch.id, kind: "implementation" });
    const other = await client.watches.create({ prompt: "Explore" });
    await client.runs.update(dev.id, { status: "done" });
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
    const { client } = setup();
    expect(await errorOf(client.watches.get("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });

  it("allows one queued or running run per watch, with or without an issue", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued or running run" },
    });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" })).status).toBe("queued");
    // A second watch on the same issue does not start a second active run for the issue.
    await client.watches.create({ issue: "WT-1" });
    expect(await errorOf(client.watches.create({ issue: "WT-1" }))).toMatchObject({ status: 409 });
    expect(await client.watches.list({ issue: "WT-1" })).toHaveLength(1);
  });
});

describe("mark a watch done", () => {
  // A watch with a run that has a session, so that its agent can record extractions.
  async function withSession() {
    const t = setup();
    const { watch, run } = await t.client.watches.create({ issue: "WT-1" });
    const session = await t.client.sessions.create({ issue: "WT-1", kind: "scoping" });
    await t.client.runs.update(run.id, { sessionId: session.id, status: "running" });
    return { ...t, watch, run, session };
  }

  it("starts a watch with no doneAt", async () => {
    const { client } = setup();
    const { watch } = await client.watches.create({ prompt: "Explore" });
    expect(watch.doneAt).toBeNull();
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("sets doneAt when no run is queued or running and no extraction is unfiled", async () => {
    const { call, client, watch, run, session } = await withSession();
    const filed = await client.extractions.record({ sessionId: session.id, title: "Filed", team: "WT" });
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ sessionId: session.id, title: "Dropped", team: "WT" });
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

  it("returns 409 while a run of the watch is running or queued", async () => {
    const { client, watch, run } = await withSession();
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "the watch has a queued or running run" },
    });
    await client.runs.update(run.id, { status: "failed" });
    await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("returns 409 while the watch has unfiled extractions, also one that the runner files", async () => {
    const { client, watch, run, session } = await withSession();
    const first = await client.extractions.record({ sessionId: session.id, title: "First", team: "WT" });
    const second = await client.extractions.record({ sessionId: session.id, title: "Second", team: "NS" });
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

  it("returns 409 while a session of the watch has an open question, and 200 once it is answered", async () => {
    const { client, watch, run, session } = await withSession();
    const question = await client.questions.create(questionInput(session.id));
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a session of the watch has an open question" },
    });
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();

    // A question without a session, and an open question of a session in another watch, do not block.
    await client.questions.create({ ...questionInput(session.id), sessionId: null });
    const { run: otherRun } = await client.watches.create({ issue: "WT-2" });
    const otherSession = await client.sessions.create({ issue: "WT-2", kind: "scoping" });
    await client.runs.update(otherRun.id, { sessionId: otherSession.id });
    await client.questions.create({ ...questionInput(otherSession.id), issue: "WT-2" });
    await client.questions.answer(question.id, { optionKey: "a", text: null });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("tells when the latest run ended with no Agent SDK session", async () => {
    const { client, watch, run, session } = await withSession();
    // Queued, then running: the agent starts or works.
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(false);
    await client.sessions.update(session.id, { status: "failed", summary: "no worktree" });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(true);
    // A run with an Agent SDK session resumes on a message.
    await client.sessions.update(session.id, { sdkSessionId: "sdk-1" });
    expect((await client.watches.get(watch.id)).latestRunUnstarted).toBe(false);
    // A failed run with no session at all.
    const other = await client.watches.create({ issue: "WT-2" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(false);
    await client.runs.update(other.run.id, { status: "failed", error: "claim failed" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(true);
  });

  it("returns 409 while a message waits for a new run because the latest run did not start", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    await client.watches.addMessage(watch.id, { text: "Use SQLite." });
    expect(await client.wakeups.pending()).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a message waits for the agent" },
    });

    // A new run reads the message: its session gets the wakeup, and the runner acks it.
    const next = await client.runs.create({ watchId: watch.id, kind: "scoping" });
    const session = await client.sessions.create({ issue: "WT-1", kind: "scoping" });
    await client.runs.update(next.id, { sessionId: session.id });
    const [wakeup] = await client.wakeups.pending();
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(next.id, { status: "done" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("returns 409 while a message waits for the agent, and 200 once the runner acks its wakeup", async () => {
    const { client, watch, run, session } = await withSession();
    await client.sessions.update(session.id, { status: "done", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({
      status: 409,
      body: { error: "a message waits for the agent" },
    });

    // A message that waits in another watch does not block.
    const other = await client.watches.create({ issue: "WT-2" });
    const otherSession = await client.sessions.create({ issue: "WT-2", kind: "scoping" });
    await client.runs.update(other.run.id, { sessionId: otherSession.id });
    await client.watches.addMessage(other.watch.id, { text: "Wait." });
    const [mine] = (await client.wakeups.pending()).filter((w) => w.sessionId === session.id);
    await client.wakeups.ack(mine!.id);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("opens a done watch again when one of its sessions asks a question", async () => {
    const { client, watch, run, session } = await withSession();
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();

    // A decision that the agent records is answered, so the watch stays done.
    const { recommendation: _, ...decision } = questionInput(session.id);
    await client.questions.record({ ...decision, pick: "a", reason: "Small" });
    expect((await client.watches.get(watch.id)).doneAt).not.toBeNull();
    // A question without a session is in no watch.
    await client.questions.create({ ...questionInput(session.id), sessionId: null });
    expect((await client.watches.get(watch.id)).doneAt).not.toBeNull();

    const question = await client.questions.create(questionInput(session.id));
    expect(question.status).toBe("open");
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
    expect((await client.watches.list()).map((w) => w.doneAt)).toEqual([null]);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409 });
  });

  it("keeps doneAt null when a run ends", async () => {
    const { client, watch, run } = await withSession();
    expect((await client.runs.update(run.id, { status: "done" })).status).toBe("done");
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
    const next = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    await client.runs.update(next.id, { status: "failed", error: "It broke." });
    const got = await client.watches.get(watch.id);
    expect(got.doneAt).toBeNull();
    expect(got.runs.map((r) => r.status)).toEqual(["done", "failed"]);
  });

  it("returns 404 for an unknown watch", async () => {
    const { client } = setup();
    expect(await errorOf(client.watches.done("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });
});
