import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, DONE_WAITS, INTERRUPT_LIMIT, type OpsState, Run, RUN_IS_NOT_RUNNING, type SupervisorReport } from "@watchtower/contract";
import type { Store } from "../src/db/index.ts";
import { runs, watches } from "../src/db/schema.ts";
import { addUserMessage } from "../src/routes/messages.ts";
import { issueInput, questionInput, setup, TOKEN } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

// Writes a message to an ops watch through the store: the route refuses it (WT-563).
const storeMessage = (db: Store, watchId: string, { text }: { text: string }) => addUserMessage(db, { watchId, chatId: null }, text, { actor: "user", via: null });

describe("ops", () => {
  it("makes a new watch without an issue and its queued ops run", async () => {
    const { call, client } = await setup();
    const res = await call("POST", "/ops", { action: "pull", team: "WT" });
    expect(res.status).toBe(201);
    // Run does not show the wakeup and the runner of the turn.
    expect(res.body).not.toHaveProperty("turnWakeupId");
    expect(res.body).not.toHaveProperty("turnRunner");
    const run = Run.parse(res.body);
    expect(run).toMatchObject({ kind: "ops", opsAction: "pull", status: "queued", issue: null, prompt: "", stack: null });
    const watch = await client.watches.get(run.watchId!);
    expect(watch).toMatchObject({ issue: null, doneAt: null });
    expect(watch.runs).toEqual([run]);
    expect(await client.runs.get(run.id)).toEqual(run);
  });

  it("gives 400 for any other body, and makes no run", async () => {
    const { call, client } = await setup();
    for (const body of [{}, { action: "down" }, { action: "make up" }, { action: "up", prompt: "rm -rf /" }, { action: null }, "up", []]) {
      expect((await call("POST", "/ops", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("POST", "/ops", "{not json")).status).toBe(400);
    expect(await client.runs.list()).toEqual([]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("gives 409 with the active ops run while one is queued, running, waiting or interrupted", async () => {
    const { call, client } = await setup();
    const { run: first } = await client.ops.start({ action: "runner", team: "WT" });
    const busy = async () => {
      const res = await call("POST", "/ops", { action: "up", team: "WT" });
      expect(res.status).toBe(409);
      expect(Run.parse(res.body)).toEqual(await client.runs.get(first.id));
    };
    await busy();
    await client.runs.claim({ kind: "ops", team: "WT" });
    await busy();
    await client.runs.update(first.id, { status: "waiting" });
    await busy();
    await client.runs.update(first.id, { status: "running" });
    await client.runs.interrupt(first.id, "The supervisor restarted.");
    expect((await client.runs.get(first.id)).status).toBe("interrupted");
    await busy();
    expect((await client.runs.list()).map((r) => r.id)).toEqual([first.id]);

    await client.runs.update(first.id, { status: "done" });
    expect(await client.ops.start({ action: "up", team: "WT" })).toMatchObject({ started: true, run: { opsAction: "up", status: "queued" } });
  });

  // The 409 body is a run, and its error is not the error of the request.
  it("gives the client started false and the active ops run, also when that run has an error", async () => {
    const { client } = await setup();
    const { run: first } = await client.ops.start({ action: "runner", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.interrupt(first.id, "The supervisor restarted.");
    const result = await client.ops.start({ action: "up", team: "WT" });
    expect(result).toEqual({ started: false, run: await client.runs.get(first.id) });
    expect(result.run).toMatchObject({ id: first.id, status: "interrupted", error: "The supervisor restarted." });
  });

  // Each ops run has its own watch and no issue, so the check of the watch and of the issue does not see B.
  // The done run ends its watch, so the test opens the watch again, as a watch that the user opened again.
  it("does not resume a done ops run while another ops run of its team is active", async () => {
    const { call, client, db } = await setup();
    const { run: a } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(a.id, { sdkSessionId: "s1" });
    await client.runs.update(a.id, { status: "done" });
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, a.watchId!));
    const { run: b } = await client.ops.start({ action: "up", team: "WT" });
    // The 409 names the active ops run in its error, also when that run has an error of its own.
    await client.runs.update(b.id, { error: "The supervisor restarted." });
    const busy = `another ops run is active: ${b.id}`;
    for (const status of ["running", "queued"]) {
      expect(await call("PATCH", `/runs/${a.id}`, { status }), status).toMatchObject({ status: 409, body: { error: busy } });
    }
    // Only a running run can wait.
    expect(await call("PATCH", `/runs/${a.id}`, { status: "waiting" })).toEqual({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    await expect(client.runs.update(a.id, { status: "running" })).rejects.toThrow(busy);
    expect((await client.runs.get(a.id)).status).toBe("done");
    // A change that does not make the run active is not stopped.
    expect((await call("PATCH", `/runs/${a.id}`, { status: "failed", error: "gone" })).status).toBe(200);

    await client.runs.update(b.id, { status: "done" });
    expect(await client.runs.update(a.id, { status: "running" })).toMatchObject({ id: a.id, status: "running" });
  });

  it("does not take an ops run in POST /runs, POST /watches/:id/runs or POST /watches", async () => {
    const { call, client, db } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-99", prompt: "Look into the logs" }, { team: "WT" });
    // A watch with an issue and no active run takes a new run of each start kind: only the schema stops ops.
    const { watch: idle, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const { run: opsRun } = await client.ops.start({ action: "pull", team: "WT" });
    // The schema error on kind, not the 400 of a check after the schema.
    const badKind = { status: 400, body: { error: "validation failed", issues: [expect.objectContaining({ path: "kind" })] } };
    for (const watchId of [watch.id, idle.id, opsRun.watchId!]) {
      expect(await call("POST", "/runs", { watchId, kind: "ops", prompt: "go" }), watchId).toMatchObject(badKind);
      expect(await call("POST", `/watches/${watchId}/runs`, { kind: "ops", prompt: "go" }), watchId).toMatchObject(badKind);
    }
    expect(await call("POST", "/watches?team=WT", { issue: "WT-2", kind: "ops" })).toMatchObject(badKind);
    expect((await client.runs.list()).filter((r) => r.kind === "ops")).toEqual([opsRun]);
  });

  // The done run ends its watch, so the test opens the watch again, as a watch that the user opened again: only
  // the ops check stops the run.
  it("does not give an ops watch another run or an issue, also after the ops run is done", async () => {
    const { call, client, db } = await setup();
    // A synced open issue: only the ops check stops the link.
    await client.issues.upsert([issueInput()]);
    const { run: opsRun } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(opsRun.id, { status: "done" });
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, opsRun.watchId!));
    for (const [kind, run] of [["scoping", "a scoping run"], ["handoff", "a handoff run"], ["answer", "an answer run"]]) {
      const notFit = { status: 400, body: { error: `an ops watch takes no other run, not ${run}` } };
      expect(await call("POST", "/runs", { watchId: opsRun.watchId, kind, prompt: "go" }), kind).toMatchObject(notFit);
      expect(await call("POST", `/watches/${opsRun.watchId}/runs`, { kind, prompt: "go" }), kind).toMatchObject(notFit);
    }
    expect(await client.runs.list()).toEqual([{ ...opsRun, status: "done", updatedAt: expect.any(String), statusAt: expect.any(String) }]);
    expect((await client.watches.get(opsRun.watchId!)).issue).toBeNull();
  });

  // The ops agent reads only the answers to its questions (ADR 0017): no run reads a message, so it would wait for good.
  it("gives 409 to a message to an ops watch, also after the ops run is done, and writes no message and no wakeup", async () => {
    const { call, client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    const refused = { status: 409, body: { error: "an ops watch takes no message" } };
    expect(await call("POST", `/watches/${run.watchId}/messages`, { text: "Also pull the tags." })).toMatchObject(refused);
    await client.runs.update(run.id, { status: "done" });
    await client.watches.reopen(run.watchId!);
    expect(await call("POST", `/watches/${run.watchId}/messages`, { text: "Did it pull?" })).toMatchObject(refused);
    expect(await client.watches.messages(run.watchId!)).toEqual([]);
    expect(await client.wakeups.pending({ kind: "ops", team: "WT" })).toEqual([]);
    expect((await client.watches.get(run.watchId!)).messageWaits).toBe(false);
  });

  it("gives the 409 of each done watch to a message to a done ops watch", async () => {
    const { call, client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
    expect(await call("POST", `/watches/${run.watchId}/messages`, { text: "Did it pull?" })).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
    expect(await client.watches.messages(run.watchId!)).toEqual([]);
  });

  it("takes a message to a watch that is not an ops watch, while an ops watch is open", async () => {
    const { client, db } = await setup();
    await client.ops.start({ action: "pull", team: "WT" });
    const { run } = await client.watches.create({ issue: "WT-100", prompt: "Look into the logs" }, { team: "WT" });
    const message = await client.watches.addMessage(run.watchId!, { text: "And the errors?" });
    expect(message).toMatchObject({ watchId: run.watchId, author: "user", text: "And the errors?" });
    expect(await client.watches.messages(run.watchId!)).toEqual([message]);
  });

  it("gives supervisor null before the first report, and the newest run of each action", async () => {
    const { client } = await setup();
    expect(await client.ops.get({ team: "WT" })).toEqual({ supervisor: null, last: { runner: null, pull: null, up: null, release: null } } satisfies OpsState);

    const { run: pull1 } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(pull1.id, { status: "done" });
    const { run: pull2 } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(pull2.id, { status: "failed", error: "not on main" });
    const { run: up } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.update(up.id, { status: "done" });
    const { run: release } = await client.ops.start({ action: "release", team: "WT" });
    const state = await client.ops.get({ team: "WT" });
    expect(state.supervisor).toBeNull();
    expect(state.last).toEqual({
      runner: null,
      pull: await client.runs.get(pull2.id),
      up: await client.runs.get(up.id),
      release: await client.runs.get(release.id),
    });
  });

  it("does not show other runs in the last ops runs", async () => {
    const { client, db } = await setup();
    await client.watches.create({ issue: "WT-101", prompt: "Look into the logs" }, { team: "WT" });
    expect((await client.ops.get({ team: "WT" })).last).toEqual({ runner: null, pull: null, up: null, release: null });
  });
});

describe("the watch of an ops run", () => {
  const inProgress = async (client: Client) => (await client.inProgress.list()).map((w) => w.id);
  const done = async (client: Client) => (await client.done.list()).flatMap((r) => (r.kind === "watch" ? [r.watch.id] : []));
  // The doneAt and the doneReason of the watch in the store, and the text of its watch-done in the feed (WT-896).
  const closeOf = async (client: Client, db: Store, watchId: string) => {
    const [row] = await db.select({ doneAt: watches.doneAt, doneReason: watches.doneReason }).from(watches).where(eq(watches.id, watchId));
    const event = (await client.feed({ limit: 100 })).events.find((e) => e.id === `watch:${watchId}-done`);
    return { ...row, text: event?.text };
  };
  const RUN_END = "Closed at the end of the run.";

  for (const status of ["done", "failed"] as const) {
    it(`is done in the write that sets the ops run ${status}`, async () => {
      const { client } = await setup();
      const { run } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      expect(await inProgress(client)).toEqual([run.watchId]);
      const ended = await client.runs.update(run.id, { status, error: status === "failed" ? "not on main" : null });
      const watch = await client.watches.get(run.watchId!);
      expect(watch.doneAt).toEqual(ended.updatedAt);
      expect(await inProgress(client)).toEqual([]);
      expect(await done(client)).toEqual([run.watchId]);
    });
  }

  it("is done when the interrupt limit fails the ops run", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      expect(await client.runs.interrupt(run.id, "The supervisor restarted.")).toMatchObject({ status: "interrupted" });
      expect(await inProgress(client)).toEqual([run.watchId]);
      for (const w of await client.wakeups.pending({ kind: "ops", team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    const failed = await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(failed).toMatchObject({ status: "failed" });
    expect((await client.watches.get(run.watchId!)).doneAt).toEqual(failed.updatedAt);
    expect(await inProgress(client)).toEqual([]);
    expect(await done(client)).toEqual([run.watchId]);
  });

  // The fail answers the open question before the check of the watch, so the question does not keep it open (WT-897).
  it("is done when the interrupt limit fails the ops run that asked a question", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const question = await client.questions.create(questionInput(run.id));
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      expect(await client.runs.interrupt(run.id, "The supervisor restarted.")).toMatchObject({ status: "interrupted" });
      for (const w of await client.wakeups.pending({ kind: "ops", team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    const failed = await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(failed).toMatchObject({ status: "failed" });
    expect(await client.questions.get(question.id)).toMatchObject({ status: "answered", answer: { answeredBy: "watchtower" } });
    expect((await client.watches.get(run.watchId!)).doneAt).toEqual(failed.updatedAt);
    expect(await inProgress(client)).toEqual([]);
  });

  // The supervisor resumes the run with the chat-reply wakeups and gives the messages to the agent: it acks the
  // wakeups after the change to running.
  const replyTurn = async (client: Client, runId: string) => {
    const replies = await client.wakeups.pending({ kind: "ops", team: "WT" });
    expect(replies).not.toEqual([]);
    for (const w of replies) expect(w).toMatchObject({ runId, reason: "chat-reply" });
    expect(await client.runs.update(runId, { status: "running" })).toMatchObject({ status: "running" });
    for (const w of replies) await client.wakeups.ack(w.id);
  };

  it("keeps the watch open while a message waits when the ops run ends", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await inProgress(client)).toEqual([run.watchId]);

    await replyTurn(client, run.id);
    const ended = await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(run.watchId!)).doneAt).toEqual(ended.updatedAt);
    expect(await done(client)).toEqual([run.watchId]);
  });

  // The close by the PATCH that ends the run: doneAt is the time of that write, and the doneReason is run-end. A later
  // PATCH to the ended run moves its updatedAt, and the feed keeps the text of the end of the run (WT-896).
  it("the PATCH that ends the ops run closes the watch at its time with the doneReason run-end, and a later PATCH keeps the text", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { cwd: "/r/.worktrees/x" });
    vi.setSystemTime(new Date("2026-10-28T09:01:00.000Z"));
    const ended = await client.runs.update(run.id, { status: "done" });
    expect(ended.updatedAt).toBe("2026-10-28T09:01:00.000Z");
    expect(await closeOf(client, db, run.watchId!)).toEqual({ doneAt: ended.updatedAt, doneReason: "run-end", text: RUN_END });
    vi.setSystemTime(new Date("2026-10-28T09:05:00.000Z"));
    const moved = await client.runs.update(run.id, { cwd: null });
    expect(moved.updatedAt).toBe("2026-10-28T09:05:00.000Z");
    expect(await closeOf(client, db, run.watchId!)).toEqual({ doneAt: ended.updatedAt, doneReason: "run-end", text: RUN_END });
  });

  // The runner pattern: a failed ack is sent again on a later poll, also after the end of the turn.
  it("is done when the ack of the chat-reply wakeup comes after the end of the ops run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    vi.setSystemTime(new Date("2026-10-28T09:01:00.000Z"));
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done" });
    const [reply] = await client.wakeups.pending({ kind: "ops", team: "WT" });
    vi.setSystemTime(new Date("2026-10-28T09:02:00.000Z"));
    await client.runs.update(run.id, { status: "running" });
    vi.setSystemTime(new Date("2026-10-28T09:03:00.000Z"));
    const ended = await client.runs.update(run.id, { status: "done" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();

    vi.setSystemTime(new Date("2026-10-28T09:04:00.000Z"));
    await client.wakeups.ack(reply!.id);
    expect(ended.updatedAt).toBe("2026-10-28T09:03:00.000Z");
    expect(await closeOf(client, db, run.watchId!)).toEqual({ doneAt: "2026-10-28T09:04:00.000Z", doneReason: "run-end", text: RUN_END });
    expect(await inProgress(client)).toEqual([]);
    expect(await done(client)).toEqual([run.watchId]);
  });

  // An ack before the change to running is not the order of the runner, but the turn has not got the message:
  // the last heartbeat of the run is from before the wakeup.
  it("stays open when the chat-reply wakeup is acked before a turn of the ended ops run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.heartbeat(run.id);
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    vi.setSystemTime(new Date("2026-10-28T09:01:00.000Z"));
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done" });
    const [reply] = await client.wakeups.pending({ kind: "ops", team: "WT" });
    await client.wakeups.ack(reply!.id);
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await client.runs.update(run.id, { status: "running" })).toMatchObject({ status: "running" });
  });

  // The ack that gives the message back does not end the watch: the user marks it done.
  it("can be marked done when the chat-reply wakeup is given back after the end of the ops run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { call, client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    vi.setSystemTime(new Date("2026-10-28T09:01:00.000Z"));
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done" });
    const [reply] = await client.wakeups.pending({ kind: "ops", team: "WT" });
    await client.wakeups.ack(reply!.id, { delivered: false });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: null, messageWaits: false });
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject({ status: 200, body: { doneAt: expect.any(String) } });
  });

  // The route reads no body: a JSON content type with no body or an empty body gives the result of a call with
  // neither (WT-579). The call helper sets the header only with a body, so the test builds the request itself.
  const requests: [string, RequestInit][] = [
    ["no content type and no body", {}],
    ["a JSON content type and no body", { headers: { "content-type": "application/json" } }],
    ["a JSON content type and an empty body", { headers: { "content-type": "application/json" }, body: "" }],
  ];
  for (const [name, init] of requests) {
    it(`gives the same result to a mark done with ${name}`, async () => {
      const { app, client, db } = await setup();
      const markDone = async (watchId: string) => {
        const res = await app.request(`/watches/${watchId}/done`, {
          ...init,
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers as Record<string, string> | undefined) },
        });
        return { status: res.status, body: (await res.json()) as any };
      };
      expect(await markDone("no-such-watch")).toMatchObject({ status: 404 });
      const { run } = await client.ops.start({ action: "pull", team: "WT" });
      expect(await markDone(run.watchId!)).toMatchObject({ status: 409 });
      await db.update(runs).set({ status: "done" }).where(eq(runs.id, run.id));
      expect(await markDone(run.watchId!)).toMatchObject({ status: 200, body: { id: run.watchId, doneAt: expect.any(String) } });
    });
  }

  // The message that the supervisor gave back has no wakeup, and no run reads it: it does not keep the watch open.
  it("is done when the interrupt limit fails the ops run after a message was given back", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    await storeMessage(db, run.watchId!, { text: "Also restart the web." });
    const [reply] = await client.wakeups.pending({ kind: "ops", team: "WT" });
    await client.wakeups.ack(reply!.id, { delivered: false });
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      await client.runs.interrupt(run.id, "The supervisor restarted.");
      for (const w of await client.wakeups.pending({ kind: "ops", team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    const failed = await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(failed).toMatchObject({ status: "failed" });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: failed.updatedAt, messageWaits: false });
    expect(await done(client)).toEqual([run.watchId]);
  });

  it("stays open while the ops run is queued, running, waiting or interrupted", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "runner", team: "WT" });
    expect(await inProgress(client)).toEqual([run.watchId]);
    await client.runs.claim({ kind: "ops", team: "WT" });
    expect(await inProgress(client)).toEqual([run.watchId]);
    await client.runs.update(run.id, { status: "waiting" });
    expect(await inProgress(client)).toEqual([run.watchId]);
    await client.runs.update(run.id, { status: "running" });
    await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(await inProgress(client)).toEqual([run.watchId]);
    await client.runs.update(run.id, { status: "queued" });
    expect(await inProgress(client)).toEqual([run.watchId]);
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await done(client)).toEqual([]);
  });

  it("does not end the watch of a run of another kind", async () => {
    const { client, db } = await setup();
    const { run: chat } = await client.watches.create({ issue: "WT-102", prompt: "Look into the logs" }, { team: "WT" });
    const { run: dev } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(chat.id, { status: "done" });
    await client.runs.update(dev.id, { status: "failed", error: "gone" });
    expect((await inProgress(client)).sort()).toEqual([chat.watchId, dev.watchId].sort());
    expect(await done(client)).toEqual([]);
  });

  it("does not end a reopened ops watch on a repeat end or a status-less PATCH", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "not on main" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();
    expect((await client.watches.reopen(run.watchId!)).doneAt).toBeNull();
    await client.runs.update(run.id, { status: "failed", error: "still not on main" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    await client.runs.update(run.id, { error: "z" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
    expect(await inProgress(client)).toEqual([run.watchId]);
  });

  it("keeps the doneAt of a done watch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    vi.setSystemTime(new Date("2026-10-28T09:05:00.000Z"));
    await client.runs.update(run.id, { status: "failed", error: "gone" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBe("2026-10-28T09:00:00.000Z");
  });

  // The API does not make a done watch with an active ops run, so the test writes the doneAt in the store. The
  // run changes from running to done: only the check of doneAt keeps the time.
  it("keeps the doneAt of a done watch when its active ops run ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:05:00.000Z"));
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await db.update(watches).set({ doneAt: "2026-10-28T09:00:00.000Z" }).where(eq(watches.id, run.watchId!));
    expect(await client.runs.update(run.id, { status: "done" })).toMatchObject({ status: "done" });
    expect((await client.watches.get(run.watchId!)).doneAt).toBe("2026-10-28T09:00:00.000Z");
  });
});

// An ops watch takes no new run (ADR 0017): a user message with no chat-reply wakeup does not wait for the agent.
describe("messageWaits of an ops watch", () => {
  const waits = async (client: Client, watchId: string) => {
    const watch = await client.watches.get(watchId);
    const listed = (await client.inProgress.list()).find((w) => w.id === watchId);
    expect(listed).toMatchObject({ messageWaits: watch.messageWaits });
    return watch.messageWaits;
  };
  const blocked = (error: string) => ({ status: 409, body: { error } });

  for (const status of ["done", "failed"] as const) {
    it(`is false and the watch is done when the ops run ends ${status} with no session and a message`, async () => {
      const { client, db } = await setup();
      const { run } = await client.ops.start({ action: "pull", team: "WT" });
      await client.runs.claim({ kind: "ops", team: "WT" });
      await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
      expect(await client.wakeups.pending({ kind: "ops", team: "WT" })).toEqual([]);
      const ended = await client.runs.update(run.id, { status, error: status === "failed" ? "not on main" : null });
      expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: ended.updatedAt, messageWaits: false });
      expect((await client.watches.messages(run.watchId!)).map((m) => m.text)).toContain("Also pull the tags.");
    });
  }

  it("is false and the watch is done when the interrupt limit fails the ops run with no session and a message", async () => {
    const { client, db } = await setup();
    const { run } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await storeMessage(db, run.watchId!, { text: "Also restart the web." });
    for (let i = 0; i < INTERRUPT_LIMIT; i++) {
      await client.runs.interrupt(run.id, "The supervisor restarted.");
      for (const w of await client.wakeups.pending({ kind: "ops", team: "WT" })) await client.wakeups.ack(w.id);
      await client.runs.update(run.id, { status: "running", error: null });
    }
    const failed = await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(failed).toMatchObject({ status: "failed" });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: failed.updatedAt, messageWaits: false });
  });

  it("is false in a reopened ops watch with a message and a run with no session", async () => {
    const { call, client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.reopen(run.watchId!);
    await storeMessage(db, run.watchId!, { text: "Did it pull?" });
    expect(await waits(client, run.watchId!)).toBe(false);
    expect((await call("POST", `/watches/${run.watchId}/done`)).status).toBe(200);
  });

  it("is true while a chat-reply wakeup has no ack, and Mark done gives 409", async () => {
    const { call, client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { sdkSessionId: "s1" });
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done" });
    expect(await client.wakeups.pending({ kind: "ops", team: "WT" })).toEqual([expect.objectContaining({ reason: "chat-reply" })]);
    expect(await waits(client, run.watchId!)).toBe(true);
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(blocked(DONE_WAITS.messageWaits));
  });

  it("stays open when one write ends the ops run and gives it its first session while a message waits", async () => {
    const { call, client, db } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await storeMessage(db, run.watchId!, { text: "Also pull the tags." });
    await client.runs.update(run.id, { status: "done", sdkSessionId: "s1" });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: null, messageWaits: true });
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(blocked(DONE_WAITS.messageWaits));
  });

  it("does not let Mark done pass while the ops run is queued, running, waiting or interrupted", async () => {
    const { call, client, db } = await setup();
    const { run } = await client.ops.start({ action: "runner", team: "WT" });
    await storeMessage(db, run.watchId!, { text: "Restart it twice." });
    const active = blocked("the watch has a queued, running, waiting or interrupted run");
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(active);
    await client.runs.claim({ kind: "ops", team: "WT" });
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(active);
    await client.runs.update(run.id, { status: "waiting" });
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(active);
    await client.runs.update(run.id, { status: "running" });
    await client.runs.interrupt(run.id, "The supervisor restarted.");
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(active);
    expect((await client.watches.get(run.watchId!)).doneAt).toBeNull();
  });

  it("is true for a message with no wakeup in a watch of another kind", async () => {
    const { call, client } = await setup();
    // Not a chat: a chat can end with a message that waits.
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.addMessage(run.watchId!, { text: "And the errors?" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await waits(client, run.watchId!)).toBe(true);
    expect(await call("POST", `/watches/${run.watchId}/done`)).toMatchObject(blocked(DONE_WAITS.messageWaits));
  });
});

describe("supervisor", () => {
  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T09:00:00.000Z"));
    const { call, client } = await setup();
    // A reportedAt in the body gives 400: the API sets the time.
    expect((await call("PUT", "/supervisor?team=WT", { pid: 42, reportedAt: "2000-01-01T00:00:00.000Z" })).status).toBe(400);
    const first = { pid: 42, reportedAt: "2026-10-28T09:00:00.000Z" } satisfies SupervisorReport;
    expect(await call("PUT", "/supervisor?team=WT", { pid: 42 })).toEqual({ status: 200, body: first });
    expect((await client.ops.get({ team: "WT" })).supervisor).toEqual(first);

    vi.setSystemTime(new Date("2026-10-28T09:01:00.000Z"));
    const second = { pid: 43, reportedAt: "2026-10-28T09:01:00.000Z" } satisfies SupervisorReport;
    expect(await client.supervisor.report({ pid: 43 }, { team: "WT" })).toEqual(second);
    expect((await client.ops.get({ team: "WT" })).supervisor).toEqual(second);
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.supervisor.report({ pid: 42 }, { team: "WT" });
    for (const body of [{}, { pid: 0 }, { pid: -1 }, { pid: 1.5 }, { pid: "42" }, { pid: 2 ** 31 }]) {
      expect((await call("PUT", "/supervisor?team=WT", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await client.ops.get({ team: "WT" })).supervisor).toEqual(first);
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/ops?team=WT", undefined, null)).status).toBe(401);
    expect((await call("POST", "/ops", { action: "up", team: "WT" }, null)).status).toBe(401);
    expect((await call("PUT", "/supervisor?team=WT", { pid: 42 }, null)).status).toBe(401);
  });
});

describe("the claim and the wakeups of ops runs", () => {
  it("gives the runner the oldest queued run that is not ops, and the supervisor the oldest queued ops run", async () => {
    const { call, client, db } = await setup();
    const { run: ops } = await client.ops.start({ action: "runner", team: "WT" });
    const { run: scoping } = await client.watches.create({ issue: "WT-103", prompt: "Look into the logs" }, { team: "WT" });
    const { run: dev } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });

    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: scoping.id, status: "running" });
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: dev.id, status: "running" });
    // Only the ops run is queued, and the runner does not get it.
    expect(await call("POST", "/runs/claim?team=WT")).toEqual({ status: 204, body: null });
    expect((await client.runs.get(ops.id)).status).toBe("queued");

    expect(await client.runs.claim({ kind: "ops", team: "WT" })).toMatchObject({ id: ops.id, status: "running", opsAction: "runner" });
    expect(await call("POST", "/runs/claim?kind=ops&team=WT")).toEqual({ status: 204, body: null });
  });

  it("gives the supervisor no run that is not ops", async () => {
    const { call, client } = await setup();
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await call("POST", "/runs/claim?kind=ops&team=WT")).toEqual({ status: 204, body: null });
    expect(await client.runs.claim({ team: "WT" })).not.toBeNull();
  });

  it("gives the runner a queued run from before watches, which has no kind", async () => {
    const { client, db } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await db.update(runs).set({ kind: null }).where(eq(runs.id, run.id));
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: run.id, kind: null });
  });

  it("gives 400 for a kind other than ops", async () => {
    const { call } = await setup();
    for (const kind of ["chat", "scoping", ""]) {
      expect((await call("POST", `/runs/claim?kind=${kind}`)).status).toBe(400);
      expect((await call("GET", `/wakeups?kind=${kind}`)).status).toBe(400);
    }
  });

  it("lists the wakeups of ops runs only with kind ops, and the other wakeups only without kind", async () => {
    const { client } = await setup();
    const { run: ops } = await client.ops.start({ action: "up", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const { run: dev } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.claim({ team: "WT" });
    await client.runs.interrupt(ops.id, "The supervisor restarted.");
    await client.runs.interrupt(dev.id, "The runner restarted.");

    const runner = await client.wakeups.pending({ team: "WT" });
    expect(runner.map((w) => w.runId)).toEqual([dev.id]);
    const supervisor = await client.wakeups.pending({ kind: "ops", team: "WT" });
    expect(supervisor).toEqual([expect.objectContaining({ runId: ops.id, reason: "runner-restarted", refId: ops.id })]);
  });
});
