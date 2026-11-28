import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wakeups } from "../src/db/schema.ts";
import { END_RUNNER, issueInput, setup, syncTodo, TOKEN, prefixTeam } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

type Client = Awaited<ReturnType<typeof setup>>["client"];

// The runner claims the run and starts its agent.
async function start(client: Client, runId: string) {
  await client.runs.update(runId, { status: "running" });
  return client.runs.heartbeat(runId);
}

// A watch on the issue (WT-1 by default) whose first run started its agent and is in the given state.
async function watchWithRun(
  client: Client,
  state: { status: "running" | "waiting" | "done" | "failed"; sdkSessionId: string | null },
  issue = "WT-1",
) {
  await syncTodo(client, issue);
  const { watch, run } = await client.watches.create({ issue, kind: "dev" }, { team: prefixTeam(issue) });
  await start(client, run.id);
  // The run is running already: a second change to running is a 409.
  const { status, ...rest } = state;
  return { watch, run: await client.runs.update(run.id, status === "running" ? rest : { ...state, runner: END_RUNNER }) };
}

describe("watch messages", () => {
  it("stores a user message and makes a chat-reply wakeup when the latest run waits", async () => {
    const { call, client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "waiting", sdkSessionId: "sdk-1" });

    const { status, body } = await call("POST", `/watches/${watch.id}/messages`, { text: "Use SQLite." });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: watch.id, author: "user", runId: null, text: "Use SQLite." });

    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: run.id, refId: body.id }),
    ]);
  });

  it("stores a user message and makes a chat-reply wakeup while the agent works", async () => {
    const { client } = await setup();
    // The runner keeps the wakeup until the turn ends.
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });

    const message = await client.watches.addMessage(watch.id, { text: "Also check the logs." });
    expect(await client.watches.messages(watch.id)).toEqual([message]);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: run.id, refId: message.id }),
    ]);
  });

  it("makes the chat-reply wakeup of a message only when the agent of the run gets its SDK session ID", async () => {
    const { client } = await setup();
    // The agent started and has no session yet: a run that fails now could not resume.
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: null });
    const message = await client.watches.addMessage(watch.id, { text: "Also check the logs." });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);

    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: run.id, refId: message.id }),
    ]);
  });

  it("makes no new wakeup for a returned message when its run sets its session ID again", async () => {
    const { client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id, { delivered: false });

    // Only the first session ID of the run gives it the messages that wait.
    await client.runs.update(run.id, { sdkSessionId: "sdk-1b" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
  });

  it("keeps a message that waits when the run fails before its agent gets an SDK session ID", async () => {
    const { client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: null });
    const message = await client.watches.addMessage(watch.id, { text: "Also check the logs." });
    await client.runs.update(run.id, { status: "failed", error: "boom" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await client.watches.get(watch.id)).toMatchObject({ messageWaits: true, latestRunUnstarted: true });

    // Run again: the new run gets the message when its agent gets a session.
    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
    await start(client, next.id);
    await client.runs.update(next.id, { sdkSessionId: "sdk-2" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: message.id }),
    ]);
  });

  it("resumes a done or failed latest run only when it has an SDK session ID", async () => {
    const { client } = await setup();
    const failed = await watchWithRun(client, { status: "failed", sdkSessionId: "sdk-1" });
    const message = await client.watches.addMessage(failed.watch.id, { text: "Try again." });

    const done = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-2" }, "WT-3");
    const toDone = await client.watches.addMessage(done.watch.id, { text: "One more thing." });

    const lost = await watchWithRun(client, { status: "failed", sdkSessionId: null }, "WT-2");
    await client.watches.addMessage(lost.watch.id, { text: "Try again." });

    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: failed.run.id, refId: message.id }),
      expect.objectContaining({ reason: "chat-reply", runId: done.run.id, refId: toDone.id }),
    ]);
  });

  it("resumes the latest run, not an older run", async () => {
    const { client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
    await start(client, next.id);
    await client.runs.update(next.id, { status: "waiting", sdkSessionId: "sdk-2" });

    await client.watches.addMessage(watch.id, { text: "Go on." });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.runId)).toEqual([next.id]);
  });

  it("stores a user message without a wakeup while the agent of the latest run has not started", async () => {
    const { client } = await setup();
    // An earlier run that could resume. The message goes to the latest run, not to it.
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    const latest = await client.runs.create({ watchId: watch.id, kind: "dev" });
    expect(latest.status).toBe("queued");
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    expect(await client.watches.messages(watch.id)).toEqual([message]);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("makes a chat-reply wakeup for a message from the start of the run when its agent gets a session", async () => {
    const { client, db } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-91", prompt: "Look into the logs" }, { team: "WT" });
    // A message before the run, to the earlier run, keeps its one wakeup.
    const earlier = await client.runs.claim({ team: "WT" });
    await client.runs.update(earlier!.id, { sdkSessionId: "sdk-1" });
    const before = await client.watches.addMessage(watch.id, { text: "First." });
    await client.runs.update(earlier!.id, { status: "done" });
    const next = await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on." });

    const run = await client.runs.claim({ team: "WT" });
    expect(run?.id).toBe(next.id);
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.refId)).toEqual([before.id]);

    // The heartbeat comes before the session: it makes no wakeup.
    await client.runs.heartbeat(next.id);
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.refId)).toEqual([before.id]);
    await client.runs.update(next.id, { sdkSessionId: "sdk-2" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: earlier!.id, refId: before.id }),
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: message.id }),
    ]);
  });

  it("gives a message to a run that failed before its agent started to the next run that starts", async () => {
    const { client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-92", prompt: "Look into the logs" }, { team: "WT" });
    const message = await client.watches.addMessage(watch.id, { text: "And the API." });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);

    const next = await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Again." });
    await start(client, next.id);
    await client.runs.update(next.id, { sdkSessionId: "sdk-1" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: message.id }),
    ]);
  });

  it("keeps a message that the runner gives back waiting, and gives it to the next run with a session", async () => {
    const { call, client, db } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    const message = await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const stored = async () => (await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id)))[0];

    // The run could not run again. The message does not go to the same run again.
    expect(await call("POST", `/wakeups/${wakeup!.id}/ack`, { delivered: false })).toMatchObject({ status: 200 });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    // A second ack changes nothing: the message still waits.
    const first = await stored();
    await client.wakeups.ack(wakeup!.id);
    expect(await stored()).toEqual(first);
    expect(first).toMatchObject({ delivered: false });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);

    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
    await start(client, next.id);
    await client.runs.update(next.id, { sdkSessionId: "sdk-2" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: message.id }),
    ]);
  });

  it("gives a message that the runner gives back to the latest run when it has a session", async () => {
    const { client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    const message = await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    // A later run with a session comes before the runner gives the message back.
    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
    await start(client, next.id);
    await client.runs.update(next.id, { status: "waiting", sdkSessionId: "sdk-2" });

    await client.wakeups.ack(wakeup!.id, { delivered: false });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: next.id, refId: message.id }),
    ]);
    expect(wakeup!.runId).toBe(run.id);
  });

  it("gives a message that waits to the latest run with the next message", async () => {
    const { client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    const first = await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id, { delivered: false });

    const second = await client.watches.addMessage(watch.id, { text: "And another." });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.refId)).toEqual([first.id, second.id]);
  });

  it("delivers a chat message on an ack with no body", async () => {
    const { client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
  });

  it("reads an ack body with a non-JSON content type", async () => {
    const { app, client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const res = await app.request(`/wakeups/${wakeup!.id}/ack`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: JSON.stringify({ delivered: false }),
    });
    expect(res.status).toBe(200);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
  });

  it("refuses an ack with a body that is not valid", async () => {
    const { app, call, client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const plain = await app.request(`/wakeups/${wakeup!.id}/ack`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: "{delivered",
    });
    expect(plain.status).toBe(400);
    expect(await call("POST", `/wakeups/${wakeup!.id}/ack`, "{delivered")).toMatchObject({
      status: 400,
      body: { error: "invalid JSON" },
    });
    expect(await call("POST", `/wakeups/${wakeup!.id}/ack`, { delivered: "no" })).toMatchObject({ status: 400 });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.id)).toEqual([wakeup!.id]);
  });

  it("makes no wakeup when the agent of a run that is not the latest starts", async () => {
    const { client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-93", prompt: "Look into the logs" }, { team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "boom" });
    await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Again." });
    await client.watches.addMessage(watch.id, { text: "And the API." });
    await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("returns 409 for a message to a watch that is done", async () => {
    const { client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.done(watch.id);

    expect(await errorOf(client.watches.addMessage(watch.id, { text: "One more thing." }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
    expect(await client.watches.messages(watch.id)).toEqual([]);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("lists the messages of the user and of all runs in one timeline, in createdAt order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, db } = await setup();
    vi.setSystemTime(new Date("2026-10-21T10:00:00.000Z"));
    const { watch, run } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    vi.setSystemTime(new Date("2026-10-21T10:01:00.000Z"));
    await client.runs.addMessage(run.id, { text: "First run." });
    vi.setSystemTime(new Date("2026-10-21T10:02:00.000Z"));
    await client.watches.addMessage(watch.id, { text: "Thanks." });
    vi.setSystemTime(new Date("2026-10-21T10:03:00.000Z"));
    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
    vi.setSystemTime(new Date("2026-10-21T10:04:00.000Z"));
    await client.runs.addMessage(next.id, { text: "Second run." });
    // A message of another watch does not show.
    const other = await client.watches.create({ issue: "WT-94", prompt: "Other" }, { team: "WT" });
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
    const { call, client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });
    const { status, body } = await call("POST", `/runs/${run.id}/messages`, { text: "Reading the spec." });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: watch.id, author: "agent", runId: run.id, text: "Reading the spec.", subagent: null });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  // Postgres does not store U+0000 in text.
  it("stores an agent message whose text has a NUL character, without the character", async () => {
    const { call, client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });
    const { status, body } = await call("POST", `/runs/${run.id}/messages`, { text: "a\u0000b" });
    expect(status).toBe(201);
    expect(body.text).toBe("ab");
    expect((await client.watches.messages(watch.id)).map((m) => m.text)).toEqual(["ab"]);
  });

  it("stores the subagent of an agent message, and the list returns it", async () => {
    const { call, client } = await setup();
    const { watch, run } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });
    const subagent = { id: "toolu_1", label: "Grill: State" };
    const { status, body } = await call("POST", `/runs/${run.id}/messages`, { text: "Reading the diff.", subagent });
    expect(status).toBe(201);
    expect(body).toMatchObject({ author: "agent", text: "Reading the diff.", subagent });
    const main = await client.runs.addMessage(run.id, { text: "The grills are done." });
    expect(main.subagent).toBeNull();
    const user = await client.watches.addMessage(watch.id, { text: "Thanks." });
    expect(user.subagent).toBeNull();

    expect((await client.watches.messages(watch.id)).map((m) => [m.text, m.subagent])).toEqual([
      ["Reading the diff.", subagent],
      ["The grills are done.", null],
      ["Thanks.", null],
    ]);
  });

  it("rejects a subagent without an ID or a label", async () => {
    const { call, client } = await setup();
    const { run } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });
    const post = (subagent: unknown) => call("POST", `/runs/${run.id}/messages`, { text: "x", subagent });
    expect((await post({ id: "", label: "Grill" })).status).toBe(400);
    expect((await post({ id: "toolu_1", label: "" })).status).toBe(400);
  });

  it("does not take a subagent on a user message", async () => {
    const { call, client } = await setup();
    const { watch } = await watchWithRun(client, { status: "running", sdkSessionId: "sdk-1" });
    const subagent = { id: "toolu_1", label: "Grill" };
    const { body } = await call("POST", `/watches/${watch.id}/messages`, { text: "Hi.", subagent });
    expect(body.subagent).toBeNull();
  });

  it("rejects an empty message, and a message for an unknown watch or run", async () => {
    const { call, client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-95", prompt: "Look" }, { team: "WT" });
    expect((await call("POST", `/watches/${watch.id}/messages`, { text: "  " })).status).toBe(400);
    expect((await call("POST", `/runs/${run.id}/messages`, { text: "" })).status).toBe(400);
    expect((await call("POST", "/watches/missing/messages", { text: "x" })).status).toBe(404);
    expect((await call("GET", "/watches/missing/messages")).status).toBe(404);
    expect((await call("POST", "/runs/missing/messages", { text: "x" })).status).toBe(404);
  });
});

// No run starts a turn on a closed issue (WT-674, WT-717), so only a chat-reply wakeup with no ack counts (WT-898).
describe("messageWaits of a watch whose issue is closed in the store", () => {
  // Writes WT-1 with the status, a newer version than the one before.
  let version = 1;
  async function syncIssue(client: Client, status: string, closedAt: string | null = null) {
    version += 1;
    await client.issues.upsert([issueInput({ status, closedAt, updatedAt: `2026-10-${String(version).padStart(2, "0")}T00:00:00.000Z` })]);
  }

  // A watch on WT-1 whose latest run failed at the claim before its agent started: a message to it waits for no run.
  async function messageForNoRun(client: Client) {
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "issue WT-1 is Done" });
    const message = await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    return { watch, run, message };
  }

  const waits = async (client: Client, watchId: string) => (await client.watches.get(watchId)).messageWaits;

  it("counts a message with no wakeup while the store has the issue open, also before the sync of the close", async () => {
    const { client } = await setup();
    const { watch } = await messageForNoRun(client);
    expect(await waits(client, watch.id)).toBe(true);
    expect((await client.inProgress.list()).find((w) => w.id === watch.id)).toMatchObject({ messageWaits: true });
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409, body: { error: "a message waits for the agent" } });
  });

  it("counts a message with no wakeup when the issue is not in the store", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect(await waits(client, watch.id)).toBe(true);
  });

  it("does not count a message with no wakeup once the store has the issue closed, and Mark done runs", async () => {
    const { client } = await setup();
    const { watch, message } = await messageForNoRun(client);
    await syncIssue(client, "Done", "2026-10-20T00:00:00.000Z");
    expect(await waits(client, watch.id)).toBe(false);
    expect((await client.inProgress.list()).find((w) => w.id === watch.id)).toMatchObject({ messageWaits: false });
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
    // The message stays: it is not withdrawn.
    expect(await client.watches.messages(watch.id)).toEqual([message]);
  });

  it("does not count a message with no wakeup on a closed status with no closedAt, or a closedAt with another status", async () => {
    const { client } = await setup();
    const { watch } = await messageForNoRun(client);
    await syncIssue(client, "Canceled");
    expect(await waits(client, watch.id)).toBe(false);
    await syncIssue(client, "Released", "2026-10-21T00:00:00.000Z");
    expect(await waits(client, watch.id)).toBe(false);
  });

  it("still counts a chat-reply wakeup with no ack while the store has the issue closed", async () => {
    const { client } = await setup();
    const { watch } = await watchWithRun(client, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    await syncIssue(client, "Done", "2026-10-20T00:00:00.000Z");
    expect(await waits(client, watch.id)).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409, body: { error: "a message waits for the agent" } });

    // The runner gives the message back: no run reads it, and it does not block.
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id, { delivered: false });
    expect(await waits(client, watch.id)).toBe(false);
    expect((await client.watches.done(watch.id)).doneAt).not.toBeNull();
  });

  it("counts the message again when a sync writes the issue open after a reopen in Linear", async () => {
    const { client } = await setup();
    const { watch } = await messageForNoRun(client);
    await syncIssue(client, "Done", "2026-10-20T00:00:00.000Z");
    expect(await waits(client, watch.id)).toBe(false);
    await syncIssue(client, "Todo");
    expect(await waits(client, watch.id)).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409, body: { error: "a message waits for the agent" } });
  });
});
