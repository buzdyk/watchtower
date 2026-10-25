import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionInput, setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

// A watch on the issue (WT-1 by default) whose first run has a session in the given state.
async function watchWithSession(
  client: ReturnType<typeof setup>["client"],
  session: { status: "running" | "waiting" | "done" | "failed"; sdkSessionId: string | null },
  issue = "WT-1",
) {
  const { watch, run } = await client.watches.create({ issue, kind: "implementation" });
  const created = await client.sessions.create(sessionInput);
  await client.sessions.update(created.id, session);
  await client.runs.update(run.id, { sessionId: created.id });
  return { watch, run, sessionId: created.id };
}

describe("watch messages", () => {
  it("stores a user message and makes a chat-reply wakeup when the latest run waits", async () => {
    const { call, client } = setup();
    const { watch, sessionId } = await watchWithSession(client, { status: "waiting", sdkSessionId: "sdk-1" });

    const { status, body } = await call("POST", `/watches/${watch.id}/messages`, { text: "Use SQLite." });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: watch.id, author: "user", runId: null, text: "Use SQLite." });

    expect(await client.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", sessionId, refId: body.id }),
    ]);
  });

  it("stores a user message and makes a chat-reply wakeup while the agent works", async () => {
    const { client } = setup();
    // The runner has not stored the SDK session ID yet. It keeps the wakeup until the turn ends.
    const { watch, sessionId } = await watchWithSession(client, { status: "running", sdkSessionId: null });

    const message = await client.watches.addMessage(watch.id, { text: "Also check the logs." });
    expect(await client.watches.messages(watch.id)).toEqual([message]);
    expect(await client.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", sessionId, refId: message.id }),
    ]);
  });

  it("resumes a done or failed latest run only when its session has an SDK session ID", async () => {
    const { client } = setup();
    const failed = await watchWithSession(client, { status: "failed", sdkSessionId: "sdk-1" });
    await client.runs.update(failed.run.id, { status: "failed", error: "boom" });
    const message = await client.watches.addMessage(failed.watch.id, { text: "Try again." });

    const done = await watchWithSession(client, { status: "done", sdkSessionId: "sdk-2" }, "WT-3");
    await client.runs.update(done.run.id, { status: "done" });
    const toDone = await client.watches.addMessage(done.watch.id, { text: "One more thing." });

    const { watch, run } = await client.watches.create({ issue: "WT-2", kind: "implementation" });
    const lost = await client.sessions.create(sessionInput);
    await client.sessions.update(lost.id, { status: "failed" });
    await client.runs.update(run.id, { sessionId: lost.id, status: "failed" });
    await client.watches.addMessage(watch.id, { text: "Try again." });

    expect(await client.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", sessionId: failed.sessionId, refId: message.id }),
      expect.objectContaining({ reason: "chat-reply", sessionId: done.sessionId, refId: toDone.id }),
    ]);
  });

  it("resumes the session of the latest run, not of an older run", async () => {
    const { client } = setup();
    const { watch, run } = await watchWithSession(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    const next = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    const session = await client.sessions.create(sessionInput);
    await client.sessions.update(session.id, { status: "waiting", sdkSessionId: "sdk-2" });
    await client.runs.update(next.id, { sessionId: session.id });

    await client.watches.addMessage(watch.id, { text: "Go on." });
    expect((await client.wakeups.pending()).map((w) => w.sessionId)).toEqual([session.id]);
  });

  it("stores a user message without a wakeup while the latest run has no session", async () => {
    const { client } = setup();
    // An earlier run whose session could resume. The message goes to the latest run, not to it.
    const { watch, run } = await watchWithSession(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    const latest = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    expect(latest.status).toBe("queued");
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    expect(await client.watches.messages(watch.id)).toEqual([message]);
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("makes a chat-reply wakeup for a message from the start of the run when its session attaches", async () => {
    const { client } = setup();
    const { watch } = await client.watches.create({ prompt: "Look into the logs", issue: null });
    // A message before the run, to the earlier session, keeps its one wakeup.
    const earlier = await client.runs.claim();
    const old = await client.sessions.create(sessionInput);
    await client.runs.update(earlier!.id, { sessionId: old.id });
    const before = await client.watches.addMessage(watch.id, { text: "First." });
    await client.runs.update(earlier!.id, { status: "done" });
    const next = await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on." });

    const run = await client.runs.claim();
    expect(run?.id).toBe(next.id);
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    expect((await client.wakeups.pending()).map((w) => w.refId)).toEqual([before.id]);

    const session = await client.sessions.create(sessionInput);
    await client.runs.update(next.id, { sessionId: session.id });
    // A second update of the run makes no second wakeup.
    await client.runs.update(next.id, { sessionId: session.id, worktree: null });
    expect(await client.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", sessionId: old.id, refId: before.id }),
      expect.objectContaining({ reason: "chat-reply", sessionId: session.id, refId: message.id }),
    ]);
  });

  it("gives a message to a run that failed before its attach to the next run that attaches", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs", issue: null });
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    expect(await client.wakeups.pending()).toEqual([]);

    const next = await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Again." });
    const session = await client.sessions.create(sessionInput);
    await client.runs.update(next.id, { sessionId: session.id });
    expect(await client.wakeups.pending()).toEqual([
      expect.objectContaining({ reason: "chat-reply", sessionId: session.id, refId: message.id }),
    ]);
  });

  it("makes no wakeup when a session attaches to a run that is not the latest", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs", issue: null });
    await client.runs.update(run.id, { status: "failed", error: "boom" });
    await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Again." });
    await client.watches.addMessage(watch.id, { text: "And the API." });
    const session = await client.sessions.create(sessionInput);
    await client.runs.update(run.id, { sessionId: session.id });
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("returns 409 for a message to a watch that is done", async () => {
    const { client } = setup();
    const { watch, run } = await watchWithSession(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);

    expect(await errorOf(client.watches.addMessage(watch.id, { text: "One more thing." }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
    expect(await client.watches.messages(watch.id)).toEqual([]);
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("lists the messages of the user and of all runs in one timeline, in createdAt order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = setup();
    vi.setSystemTime(new Date("2026-10-21T10:00:00.000Z"));
    const { watch, run } = await watchWithSession(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.runs.update(run.id, { status: "done" });
    vi.setSystemTime(new Date("2026-10-21T10:01:00.000Z"));
    await client.runs.addMessage(run.id, { text: "First run." });
    vi.setSystemTime(new Date("2026-10-21T10:02:00.000Z"));
    await client.watches.addMessage(watch.id, { text: "Thanks." });
    vi.setSystemTime(new Date("2026-10-21T10:03:00.000Z"));
    const next = await client.runs.create({ watchId: watch.id, kind: "implementation" });
    vi.setSystemTime(new Date("2026-10-21T10:04:00.000Z"));
    await client.runs.addMessage(next.id, { text: "Second run." });
    // A message of another watch does not show.
    const other = await client.watches.create({ prompt: "Other", issue: null });
    await client.runs.addMessage(other.run.id, { text: "Other run." });

    expect(
      (await client.watches.messages(watch.id)).map((m) => ({ author: m.author, runId: m.runId, text: m.text })),
    ).toEqual([
      { author: "agent", runId: run.id, text: "First run." },
      { author: "user", runId: null, text: "Thanks." },
      { author: "agent", runId: next.id, text: "Second run." },
    ]);
  });

  it("stores an agent message on the watch of its run, without a wakeup", async () => {
    const { call, client } = setup();
    const { watch, run } = await watchWithSession(client, { status: "running", sdkSessionId: "sdk-1" });
    const { status, body } = await call("POST", `/runs/${run.id}/messages`, { text: "Reading the spec." });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: watch.id, author: "agent", runId: run.id, text: "Reading the spec." });
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("rejects an empty message, and a message for an unknown watch or run", async () => {
    const { call, client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Look", issue: null });
    expect((await call("POST", `/watches/${watch.id}/messages`, { text: "  " })).status).toBe(400);
    expect((await call("POST", `/runs/${run.id}/messages`, { text: "" })).status).toBe(400);
    expect((await call("POST", "/watches/missing/messages", { text: "x" })).status).toBe(404);
    expect((await call("GET", "/watches/missing/messages")).status).toBe(404);
    expect((await call("POST", "/runs/missing/messages", { text: "x" })).status).toBe(404);
  });
});
