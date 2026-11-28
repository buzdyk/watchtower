import { randomUUID } from "node:crypto";
import { eq, type SQL } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BRANCH_NAME_MESSAGE, TEST_WATCH_FIRST_RUN } from "@watchtower/contract";
import { runs, watchFields, watches } from "../src/db/schema.ts";
import { requireNoActiveRun } from "../src/routes/runs.ts";
import {
  END_RUNNER,
  agentRun,
  answerInput,
  decisionInput,
  findingInput,
  issueInput,
  questionInput,
  reviewInput,
  setup,
  syncTodo, prefixTeam } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

describe("watches", () => {
  // A chat starts at POST /chats (ADR 0038).
  it("returns 400 on the issue for a watch without an issue, and starts no watch", async () => {
    const { call, client } = await setup();
    const { status, body } = await call("POST", "/watches", { prompt: "Look into the runner logs", issue: null });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "issue", message: "a watch needs an issue: start a chat at /chats" }]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("starts a watch on an issue without a prompt, with a scoping run", async () => {
    const { client, db } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "", issue: "WT-1" }, { team: "WT" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "scoping", prompt: "" });
  });

  it("starts a watch on an issue with a prompt, with a scoping run", async () => {
    const { client, db } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Keep it small", issue: "WT-1" }, { team: "WT" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ issue: "WT-1", kind: "scoping", prompt: "Keep it small" });
  });

  it("lists only the watches of the issues, in any state, newest first, with the issue filter too", async () => {
    const { client, call, db } = await setup();
    const done = await client.watches.create({ prompt: "", issue: "WT-1" }, { team: "WT" });
    await client.runs.update(done.run.id, { status: "done" });
    await client.watches.done(done.watch.id);
    const open = await client.watches.create({ prompt: "", issue: "WT-1" }, { team: "WT" });
    const other = await client.watches.create({ prompt: "", issue: "WT-2" }, { team: "WT" });
    const outside = await client.watches.create({ prompt: "", issue: "WT-3" }, { team: "WT" });
    const fourth = await client.watches.create({ prompt: "Look into the logs", issue: "WT-4" }, { team: "WT" });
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
      fourth.watch.id,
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

  // The watch of the test PR of the release checks (ADR 0027): the runner starts it with the branch of the test PR, and
  // its first run stops in the same write, so no claim takes it and the watch has no active run.
  it("starts a watch whose first run holds the branch and is stopped, so the watch has no active run and takes a new run", async () => {
    const { call, client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "handoff", branch: "watchtower/release-checks", stopFirstRun: true, startedBy: "watchtower" }, { team: "WT" });
    expect(watch).toMatchObject({ issue: "WT-1", doneAt: null, startedBy: "watchtower", testPr: true });
    expect(run).toMatchObject({ kind: "handoff", branch: "watchtower/release-checks", status: "failed", error: TEST_WATCH_FIRST_RUN });
    expect(run.stoppedAt).not.toBeNull();
    // Watch Tower stopped the first run: the stopper and the actor of its feed event are watchtower, not the user.
    expect(await db.select({ by: runs.stoppedBy, via: runs.stoppedVia }).from(runs).where(eq(runs.id, run.id))).toEqual([{ by: "watchtower", via: null }]);
    const { events } = await client.feed({ limit: 100 });
    expect(events.find((e) => e.id === `run:${run.id}-failed`)).toMatchObject({ actor: "watchtower", via: null, kind: "run-failed" });
    expect((await client.watches.get(watch.id)).runs.map((r) => r.branch)).toEqual(["watchtower/release-checks"]);
    const next = await client.runs.create({ watchId: watch.id, kind: "handoff" });
    expect(next).toMatchObject({ status: "queued", branch: null });

    // A branch with no stop queues the run with the branch.
    const queued = await client.watches.create({ issue: "WT-2", kind: "handoff", branch: "feature/x" }, { team: "WT" });
    expect(queued.run).toMatchObject({ status: "queued", branch: "feature/x", stoppedAt: null });
    expect(queued.watch.testPr).toBe(false);

    const bad = await call("POST", "/watches?team=WT", { issue: "WT-3", kind: "handoff", stopFirstRun: true });
    expect(bad.status).toBe(400);
    expect(bad.body.issues).toEqual([{ path: "stopFirstRun", message: "only a watch with a branch stops its first run" }]);
  });

  // The runner gives the branch to git as an argument: a name that git does not take, or that reads as an option, gets
  // 400, and no watch starts.
  it("returns 400 for a branch that is not a git branch name, and starts no watch", async () => {
    const { call, client } = await setup();
    for (const branch of ["-x", "--upload-pack=x", "a b", "a..b", "a~1", "a:b", "x/", "/x", "a//b", "x.lock", "a/.b", "x.", "@", "a@{1}", "a\tb", "a\\b"]) {
      const res = await call("POST", "/watches?team=WT", { issue: "WT-3", kind: "handoff", branch, stopFirstRun: true });
      expect(res.status, branch).toBe(400);
      expect(res.body.issues, branch).toEqual([{ path: "branch", message: BRANCH_NAME_MESSAGE }]);
    }
    expect(await client.watches.list({ issue: "WT-3" })).toEqual([]);
    const ok = await call("POST", "/watches?team=WT", { issue: "WT-3", kind: "handoff", branch: "watchtower/release-checks", stopFirstRun: true, startedBy: "watchtower" });
    expect(ok.status).toBe(201);
  });

  // Postgres does not store U+0000.
  it("returns 400 on U+0000 in the path", async () => {
    const { call } = await setup();
    const { status, body } = await call("GET", "/watches/a%00b");
    expect(status).toBe(400);
    expect(body.error).toBe("U+0000 in the path or the query");
  });

  it("starts a watch on an issue with a dev run, and not without an issue", async () => {
    const { call, client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    expect(run).toMatchObject({ issue: "WT-1", kind: "dev", fromSighting: false });

    const { status, body } = await call("POST", "/watches", { prompt: "Build it", kind: "dev" });
    expect(status).toBe(400);
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["issue"]);
    // The transaction leaves no watch without its run.
    expect(await client.watches.list()).toHaveLength(1);
  });

  // No alias for the old kind implementation (WT-117).
  it("returns 400 on kind for the old kind implementation, on POST /watches and on POST /watches/:id/runs", async () => {
    const { call, client } = await setup();
    await syncTodo(client);
    const created = await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "implementation" });
    expect(created.status).toBe(400);
    expect(created.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    expect(await client.watches.list()).toEqual([]);

    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const started = await call("POST", `/watches/${watch.id}/runs`, { kind: "implementation", prompt: "" });
    expect(started.status).toBe(400);
    expect(started.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    expect((await client.watches.get(watch.id)).runs.map((r) => r.kind)).toEqual(["scoping"]);
  });

  it("gives each run of a watch its last heartbeat, or null before the runner starts it", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: watch.id, kind: "dev" });
    expect(dev.fromSighting).toBe(false);
    await client.runs.update(dev.id, { status: "running" });
    const beat = await client.runs.heartbeat(dev.id);
    expect((await client.watches.get(watch.id)).runs.map((r) => [r.status, r.lastHeartbeatAt])).toEqual([
      ["done", null],
      ["running", beat.lastHeartbeatAt],
    ]);
  });

  it("gets a watch with its runs, oldest first, and lists watches by issue, newest first", async () => {
    const { client, db } = await setup();
    const first = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(first.run.id, { status: "done" });
    await syncTodo(client);
    const dev = await client.runs.create({ watchId: first.watch.id, kind: "dev" });
    const other = await client.watches.create({ issue: "WT-2", prompt: "Explore" }, { team: "WT" });
    await client.runs.update(dev.id, { status: "done", runner: END_RUNNER });
    await client.watches.done(first.watch.id);
    const second = await client.watches.create({ issue: "WT-1" }, { team: "WT" });

    // A run from before watches has no kind.
    await db.update(runs).set({ kind: null }).where(eq(runs.id, dev.id));

    const got = await client.watches.get(first.watch.id);
    expect(got).toMatchObject({ id: first.watch.id, issue: "WT-1", createdAt: first.watch.createdAt });
    expect(got.runs.map((r) => [r.id, r.kind])).toEqual([
      [first.run.id, "scoping"],
      [dev.id, null],
    ]);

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

  // A run of the watch always has the issue of the watch, so this rule fires before the rule of the watch.
  it("allows one queued, running, waiting or interrupted run per issue", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-2", prompt: "Explore" }, { team: "WT" });
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-2 already has a queued, running, waiting or interrupted run" },
    });
    for (const status of ["running", "waiting"] as const) {
      await client.runs.update(run.id, { status });
      expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject({
        status: 409,
      });
    }
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-2 already has a queued, running, waiting or interrupted run" },
    });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" })).status).toBe("queued");
    // A second watch on the same issue does not start a second active run for the issue.
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await errorOf(client.watches.create({ issue: "WT-1" }, { team: "WT" }))).toMatchObject({ status: 409 });
    expect(await client.watches.list({ issue: "WT-1" })).toHaveLength(1);
  });

  // An active run with no issue in a watch on WT-2: the rule of the issue does not see it, so only the rule of the
  // watch gives the 409. The store also has the index runs_active_watch_unique, and onError gives the same 409 for
  // it, so the test also calls the check itself.
  it("allows one queued, running, waiting or interrupted run per watch", async () => {
    const { client, db } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-2", prompt: "Explore" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const at = new Date().toISOString();
    await db.insert(runs).values({ id: randomUUID(), watchId: watch.id, issue: null, kind: "scoping", prompt: "Go on", status: "running", createdAt: at, updatedAt: at, statusAt: at });
    const error = { status: 409, body: { error: "the watch already has a queued, running, waiting or interrupted run" } };
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject(error);
    await expect(requireNoActiveRun(db, { watchId: watch.id, chatId: null, issue: "WT-2" })).rejects.toMatchObject(error);
  });
});

describe("mark a watch done", () => {
  // A watch with a running run whose agent started, so that its agent can record extractions.
  async function withRun() {
    const t = await setup();
    const run = await agentRun(t.client, "WT-1");
    const watch = await t.client.watches.get(run.watchId!);
    return { ...t, watch, run };
  }

  it("starts a watch with no doneAt", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1", prompt: "Explore" }, { team: "WT" });
    expect(watch.doneAt).toBeNull();
    expect((await client.watches.get(watch.id)).doneAt).toBeNull();
  });

  it("sets doneAt when no run is queued, running, waiting or interrupted and no extraction is unfiled", async () => {
    const { call, client, watch, run } = await withRun();
    const filed = await client.extractions.record({ runId: run.id, title: "Filed", team: "WT" });
    await client.extractions.file(filed.id);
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
    const [wakeup] = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id);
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
    const other = await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(false);
    await client.runs.update(other.run.id, { status: "failed", error: "claim failed" });
    expect((await client.watches.get(other.watch.id)).latestRunUnstarted).toBe(true);
  });

  it("returns 409 while a message waits for a new run because the latest run did not start", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "no worktree" });
    await client.watches.addMessage(watch.id, { text: "Use SQLite." });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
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
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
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
    await client.watches.addMessage(other.watchId!, { text: "Wait." });
    const [mine] = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id);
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
    const next = await client.runs.create({ watchId: watch.id, kind: "dev" });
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
    expect(await errorOf(client.watches.create({ issue: "WT-1" }, { team: "WT" }))).toMatchObject({
      status: 409,
      body: { error: `issue WT-1 already has a watch that is not done: ${watch.id}` },
    });
    expect(await db.select().from(watches)).toHaveLength(1);
    await client.watches.done(watch.id);
    expect((await client.watches.create({ issue: "WT-1" }, { team: "WT" })).watch.issue).toBe("WT-1");
  });

  it("reopens a done watch on an issue that is not synced yet", async () => {
    const { client, watch, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect((await client.watches.reopen(watch.id)).doneAt).toBeNull();
  });

  it("returns 409 on reopen while another watch on the issue is not done", async () => {
    const { client, watch, run } = await withRun();
    await syncTodo(client);
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    const other = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await errorOf(client.watches.reopen(watch.id))).toMatchObject({
      status: 409,
      body: { error: `issue WT-1 already has a watch that is not done: ${other.watch.id}` },
    });
  });

  it("stores the question of a run of a done watch and keeps the watch done while another watch on the issue is not done", async () => {
    const { client, watch, run } = await withRun();
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    const other = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const watch = await t.client.watches.setPr(run.watchId!, { prUrl: pr });
    return { ...t, watch, run };
  }

  it("starts a watch with no prMergedAt and no mergeDoneAt", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);

    // No route starts a review run yet, so the test writes it to the store, in the watch.
    const at = new Date().toISOString();
    const [reviewer] = await db
      .insert(runs)
      .values({ id: randomUUID(), watchId: watch.id, issue: watch.issue, kind: "handoff", status: "done", sdkSessionId: "sdk-review", createdAt: at, updatedAt: at, statusAt: at })
      .returning({ id: runs.id });
    const review = await client.reviews.create(reviewInput(reviewer!.id));
    const finding = await client.reviews.addFinding(review.id, { ...findingInput("B1"), severity: "blocking" });
    expect(await blocked()).toBe("a review of the watch has an open finding");
    await client.findings.answer(finding.id, { ...answerInput(run.id), triage: "answer" });
    expect(await blocked()).toBe("an answer waits for its run");
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);

    await client.watches.addMessage(watch.id, { text: "One more thing." });
    expect(await blocked()).toBe("a message waits for the agent");
    for (const w of await client.wakeups.pending({ team: "WT" })) await client.wakeups.ack(w.id);

    await client.extractions.record({ runId: run.id, title: "Retry the sync", team: "WT" });
    expect(await blocked()).toBe("the watch has 1 unfiled extraction");
    expect(await client.watches.get(watch.id)).toMatchObject({ prMergedAt: mergedAt, mergeDoneAt: null, doneAt: null });
  });

  // WT-706, WT-827: a message to the handoff run reached the runner after the PR merged. The run could not resume
  // with no open PR, so the runner gave the message back, and no run reads it.
  it("does not wait for a message that the runner gave back after the PR merged; a wakeup with no ack still blocks", async () => {
    const { client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const blocked = async () => (await client.watches.merged(watch.id, { prUrl: pr, mergedAt })).blocked;
    // The wakeup has no ack: the runner can still give the message to the agent.
    expect(await blocked()).toBe("a message waits for the agent");
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);

    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id, { delivered: false });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(false);
    expect(await blocked()).toBeNull();
    expect((await client.watches.get(watch.id)).doneAt).not.toBeNull();
  });

  it("still waits for a message that the runner gave back while the PR is not merged", async () => {
    const { client, watch, run } = await withPr();
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(watch.id, { text: "One more thing." });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id, { delivered: false });
    expect((await client.watches.get(watch.id)).messageWaits).toBe(true);
    expect(await errorOf(client.watches.done(watch.id))).toMatchObject({ status: 409, body: { error: "a message waits for the agent" } });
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

  // The runner gives the test PR to an open watch of the test issue that it did not start (ADR 0027).
  it("gives the watch testPr on a PR with testPr, also with the same URL, and keeps testPr on a PR with no testPr", async () => {
    const { client, watch } = await withPr();
    expect(watch.testPr).toBe(false);
    expect(await client.watches.setPr(watch.id, { prUrl: pr })).toMatchObject({ prUrl: pr, testPr: false });
    expect(await client.watches.setPr(watch.id, { prUrl: pr, testPr: true })).toMatchObject({ prUrl: pr, testPr: true });
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    expect(await client.watches.setPr(watch.id, { prUrl: other })).toMatchObject({ prUrl: other, testPr: true });
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: other, testPr: true });
    const fresh = await client.watches.create({ issue: "WT-2", kind: "handoff" }, { team: "WT" });
    expect(await client.watches.setPr(fresh.watch.id, { prUrl: other, testPr: true })).toMatchObject({ prUrl: other, testPr: true });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(watch.mergeVerdict).toBeNull();
  });

  it("stores the verdict with the time of the call, and a new verdict replaces it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T10:00:00.000Z"));
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    const reasons = ["checks failed: test (failure)", "the PR touches hold paths: Makefile"];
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    await client.watches.mergeVerdict(watch.id, { prUrl: pr, decision: "wait", reasons: ["checks pending: test"], headSha });
    const renamed = await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/tower/pull/9" });
    expect(renamed.mergeVerdict).toMatchObject({ decision: "wait" });
    const other = await client.watches.setPr(watch.id, { prUrl: "https://github.com/buzdyk/watchtower/pull/11" });
    expect(other.mergeVerdict).toBeNull();
  });

  it("writes no verdict of a PR that is not the PR of the watch, and returns the watch", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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

describe("a run in a watch without an issue", () => {
  // A watch without an issue that is not an ops or a check watch takes no run: each kind gets 400 on kind, on both
  // routes, not a 500 and not a run with no issue.
  it("returns 400 for each kind of run in a watch without an issue, on POST /runs and on POST /watches/:id/runs", async () => {
    const { client, db, call } = await setup();
    // Production makes no such watch: the rows stand for an old watch that the store keeps.
    const at = new Date().toISOString();
    const watch = { id: randomUUID() };
    await db.insert(watches).values({ id: watch.id, issue: null, team: "WT", createdAt: at });
    const run = { id: randomUUID() };
    await db
      .insert(runs)
      .values({ id: run.id, watchId: watch.id, issue: null, kind: "scoping", prompt: "Look into the logs", status: "done", createdAt: at, updatedAt: at, statusAt: at });
    for (const kind of ["scoping", "dev", "handoff", "merge", "answer"] as const) {
      const error = `${kind === "answer" ? "an" : "a"} ${kind} run needs a watch with an issue`;
      for (const res of [
        await call("POST", "/runs", { watchId: watch.id, kind, prompt: "Go on" }),
        await call("POST", `/watches/${watch.id}/runs`, { kind, prompt: "Go on" }),
      ]) {
        expect(res).toMatchObject({ status: 400, body: { error } });
        expect(res.body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
      }
    }
    expect((await client.watches.get(watch.id)).runs.map((r) => r.id)).toEqual([run.id]);
  });
});

// A chat takes no issue, and no watch takes an issue after its start (ADR 0037).
describe("no link of an issue to a watch", () => {
  it("POST /watches/:id/issue is 404 on a chat, a watch on an issue, a watch without an issue and an unknown watch", async () => {
    const { call, client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-7" })]);
    const chat = await client.chats.start({ prompt: "Explore" });
    const onIssue = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    // Production makes no watch without an issue that is not an ops or a check watch: the row stands for an old
    // watch that the store keeps.
    const legacy = { watch: { id: randomUUID() } };
    await db.insert(watches).values({ id: legacy.watch.id, issue: null, team: "WT", createdAt: new Date().toISOString() });
    for (const id of [chat.chat.id, onIssue.watch.id, legacy.watch.id, "missing"]) {
      expect(await call("POST", `/watches/${id}/issue`, { issue: "WT-7" })).toEqual({ status: 404, body: { error: "not found" } });
    }
    expect((await client.chats.get(chat.chat.id)).closedAt).toBeNull();
    expect((await client.watches.get(legacy.watch.id)).issue).toBeNull();
    expect((await client.watches.get(onIssue.watch.id)).issue).toBe("WT-1");
  });

  it("starts a scoping watch and a dev watch on an issue while a chat is open", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-7", status: "Scoping" }), issueInput({ key: "WT-8", status: "Todo" })]);
    const chat = await client.chats.start({ prompt: "Which issue next?" });
    const scoping = await client.watches.create({ issue: "WT-7", kind: "scoping" }, { team: "WT" });
    const dev = await client.watches.create({ issue: "WT-8", kind: "dev" }, { team: "WT" });
    expect(scoping.run).toMatchObject({ kind: "scoping", issue: "WT-7" });
    expect(dev.run).toMatchObject({ kind: "dev", issue: "WT-8" });
    expect(await client.chats.get(chat.chat.id)).toMatchObject({ closedAt: null });
  });
});

// Only a chat run stores an issue list, on its chat (ADR 0038).
describe("no issue list on a watch", () => {
  it("POST /watches/:id/suggestions is 404 on a watch with a run, and the watch gets no list", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const items = [{ issue: "WT-7", summary: "It is the next step." }];
    expect(await call("POST", `/watches/${run.watchId}/suggestions`, { runId: run.id, items })).toEqual({
      status: 404,
      body: { error: "not found" },
    });
    expect((await client.watches.get(run.watchId!)).suggestions).toEqual([]);
  });
});

describe("set the PR of a watch", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";

  it("sets the PR and its time, and the watch gives it", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await call("POST", `/watches/${watch.id}/pr`, { prUrl: pr, openedAt: "yesterday" })).status).toBe(400);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: null, prOpenedAt: null });
  });

  it("rejects an openedAt in the year 0000, which Postgres does not store", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await call("POST", `/watches/${watch.id}/pr`, { prUrl: pr, openedAt: "0000-01-01T00:00:00Z" })).status).toBe(400);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: null, prOpenedAt: null });
  });

  it("sets the PR of a done watch, and the Done list gives it", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    await client.watches.setPr(watch.id, { prUrl: pr });
    expect(await client.done.list()).toMatchObject([{ kind: "watch", watch: { id: watch.id, prUrl: pr } }]);
  });

  it("rejects a PR that is not a URL, and a watch that does not exist", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.setPr(watch.id, { prUrl: pr });
    const res = await call("POST", `/watches/${watch.id}/pr`, { prUrl: url });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("not a GitHub pull request URL");
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr });
  });
});

// The rename of the runner sends expectedPrUrl: the API writes only while the stored PR URL is that URL (WT-901).
describe("set the PR of a watch with an expected PR URL", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const renamed = "https://github.com/buzdyk/tower/pull/9";
  const other = "https://github.com/buzdyk/watchtower/pull/11";
  const mergedAt = "2026-10-27T10:00:00.000Z";
  const headSha = "c".repeat(40);

  // A done watch with the PR pr, its merge and a merge verdict.
  async function merged() {
    const t = await setup();
    const run = await agentRun(t.client, "WT-1");
    await t.client.watches.setPr(run.watchId!, { prUrl: pr, openedAt: "2026-10-26T10:00:00.000Z" });
    await t.client.watches.mergeVerdict(run.watchId!, { prUrl: pr, decision: "merge", reasons: [], headSha });
    await t.client.runs.update(run.id, { status: "done" });
    const { watch } = await t.client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
    expect(watch).toMatchObject({ prUrl: pr, prMergedAt: mergedAt, mergeVerdict: { decision: "merge" } });
    expect(watch.mergeDoneAt).not.toBeNull();
    return { ...t, watch };
  }

  // The next transaction of db runs the write of a rival before its first update: the rival sets values on the watch
  // after the read of setPr and before its update.
  function rivalBeforeUpdate(db: Awaited<ReturnType<typeof setup>>["db"], watchId: string, values: Partial<typeof watches.$inferInsert>) {
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(((fn: (tx: typeof db) => Promise<unknown>) =>
      transaction(async (tx) => {
        const rival = (table: typeof watches) => ({
          set: (update: object) => ({
            where: (cond: SQL | undefined) => ({
              returning: async (fields: typeof watchFields) => {
                await tx.update(watches).set(values).where(eq(watches.id, watchId));
                return tx.update(table).set(update).where(cond).returning(fields);
              },
            }),
          }),
        });
        const proxy = new Proxy(tx, {
          get: (t, key) => (key === "update" ? rival : typeof Reflect.get(t, key) === "function" ? Reflect.get(t, key).bind(t) : Reflect.get(t, key)),
        });
        return fn(proxy as never);
      })) as never);
  }

  it("writes the new URL of the same PR and keeps the merge fields when the expected URL is the stored URL", async () => {
    const { client, watch } = await merged();
    const set = await client.watches.setPr(watch.id, { prUrl: renamed, openedAt: "2026-10-26T10:00:00.000Z", expectedPrUrl: pr });
    expect(set).toEqual({ ...watch, prUrl: renamed });
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: renamed });
  });

  it("writes a new PR and clears the merge fields when the expected URL is the stored URL", async () => {
    const { client, watch } = await merged();
    const set = await client.watches.setPr(watch.id, { prUrl: other, openedAt: "2026-10-28T10:00:00.000Z", expectedPrUrl: pr });
    expect(set).toMatchObject({ prUrl: other, prOpenedAt: "2026-10-28T10:00:00.000Z", prMergedAt: null, mergeDoneAt: null, mergeVerdict: null });
  });

  // The pin of WT-901: an expected URL that is not the stored URL writes nothing and keeps the merge of the stored PR.
  it("writes nothing and keeps prMergedAt, mergeDoneAt and mergeVerdict when the expected URL is not the stored URL", async () => {
    const { client, watch } = await merged();
    expect(await client.watches.setPr(watch.id, { prUrl: other, expectedPrUrl: renamed })).toEqual(watch);
    expect(await client.watches.setPr(watch.id, { prUrl: renamed, expectedPrUrl: other })).toEqual(watch);
    expect(await client.watches.get(watch.id)).toMatchObject(watch);
  });

  it("compares the expected URL as an exact string", async () => {
    const { client, watch } = await merged();
    const upper = "https://github.com/Buzdyk/WatchTower/pull/9";
    expect(await client.watches.setPr(watch.id, { prUrl: renamed, expectedPrUrl: upper })).toEqual(watch);
  });

  it("writes nothing to a watch with no PR", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(await client.watches.setPr(watch.id, { prUrl: pr, expectedPrUrl: other })).toEqual(watch);
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: null, prOpenedAt: null });
  });

  // A write that does not take the write lock sets PR 11 after the read of setPr and before its update: the update
  // matches no row, and the call gives the watch with PR 11.
  it("writes nothing when the stored URL changes between the read and the update, and gives the watch as it is now", async () => {
    const { client, db, watch } = await merged();
    rivalBeforeUpdate(db, watch.id, { prUrl: other, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null });
    const set = await client.watches.setPr(watch.id, { prUrl: renamed, expectedPrUrl: pr });
    expect(set).toMatchObject({ prUrl: other, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null });
    expect(await client.watches.get(watch.id)).toMatchObject(set);
  });

  it("writes the PR of a watch with no PR when the expected URL is null", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const set = await client.watches.setPr(watch.id, { prUrl: pr, openedAt: "2026-10-26T10:00:00.000Z", expectedPrUrl: null });
    expect(set).toMatchObject({ prUrl: pr, prOpenedAt: "2026-10-26T10:00:00.000Z" });
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: pr });
  });

  it("writes nothing and keeps the merge fields when the expected URL is null and the watch has a PR", async () => {
    const { client, watch } = await merged();
    expect(await client.watches.setPr(watch.id, { prUrl: other, expectedPrUrl: null })).toEqual(watch);
    expect(await client.watches.setPr(watch.id, { prUrl: renamed, expectedPrUrl: null })).toEqual(watch);
    expect(await client.watches.get(watch.id)).toMatchObject(watch);
  });

  // Another writer sets PR 11 after the read of setPr and before its update: the update with prUrl IS NULL matches no row.
  it("writes nothing when the expected URL is null and a PR is set between the read and the update", async () => {
    const { client, db } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    rivalBeforeUpdate(db, watch.id, { prUrl: other });
    const set = await client.watches.setPr(watch.id, { prUrl: pr, expectedPrUrl: null });
    expect(set).toMatchObject({ prUrl: other });
    expect(await client.watches.get(watch.id)).toMatchObject({ prUrl: other });
  });

  it("rejects an expected URL that is not a GitHub PR URL with a 400, and writes nothing", async () => {
    const { call, client, watch } = await merged();
    const res = await call("POST", `/watches/${watch.id}/pr`, { prUrl: renamed, expectedPrUrl: "https://github.com/buzdyk/watchtower" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("not a GitHub pull request URL");
    expect(await client.watches.get(watch.id)).toMatchObject(watch);
  });

  it("returns 404 for an unknown watch", async () => {
    const { call } = await setup();
    expect((await call("POST", "/watches/nope/pr", { prUrl: renamed, expectedPrUrl: pr })).status).toBe(404);
  });
});

describe("start a run in a watch", () => {
  // A watch on WT-1 whose scoping run ended, with the issue in the status.
  async function scoped(status = "Todo") {
    const ctx = await setup();
    await ctx.client.issues.upsert([issueInput({ status })]);
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await ctx.client.runs.update(run.id, { status: "done" });
    return { ...ctx, watch };
  }

  it("queues a run of the kind on a watch with an issue in Todo, with the prompt as its first user message", async () => {
    const { call, client, watch } = await scoped();
    const { status, body } = await call("POST", `/watches/${watch.id}/runs`, { kind: "dev", prompt: "Keep it small" });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: watch.id,
      issue: "WT-1",
      kind: "dev",
      prompt: "Keep it small",
      status: "queued",
      fromSighting: false,
    });
    const got = await client.watches.get(watch.id);
    expect(got.issueStatus).toBe("Todo");
    expect(got.runs.map((r) => r.kind)).toEqual(["scoping", "dev"]);
    // No message: the prompt is empty, and the run starts from the issue only.
    await client.runs.update(body.id, { status: "done", runner: END_RUNNER });
    expect(await client.watches.startRun(watch.id, { kind: "dev" })).toMatchObject({ prompt: "", status: "queued" });
  });

  // A dev run that failed leaves its issue in In Progress.
  it("queues a dev run on a watch whose issue is In Progress after a failed dev run", async () => {
    const { client, watch } = await scoped("In Progress");
    const failed = await client.watches.startRun(watch.id, { kind: "dev", prompt: "" });
    await client.runs.update(failed.id, { status: "failed" });
    const got = await client.watches.startRun(watch.id, { kind: "dev", prompt: "Again" });
    expect(got).toMatchObject({ watchId: watch.id, kind: "dev", prompt: "Again", status: "queued" });
    expect((await client.watches.get(watch.id)).runs.map((r) => [r.kind, r.status])).toEqual([
      ["scoping", "done"],
      ["dev", "failed"],
      ["dev", "queued"],
    ]);
  });

  it("returns 409 for a dev run when the issue is not in Todo or In Progress or not synced, and not for a scoping run", async () => {
    const { client, watch } = await scoped("Scoping");
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "dev", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 is Scoping: a dev run needs Todo or In Progress" },
    });
    expect(await client.watches.startRun(watch.id, { kind: "scoping", prompt: "Go on" })).toMatchObject({ kind: "scoping" });
    const other = await setup();
    const { watch: unsynced, run } = await other.client.watches.create({ issue: "WT-2" }, { team: "WT" });
    await other.client.runs.update(run.id, { status: "done" });
    expect(await errorOf(other.client.watches.startRun(unsynced.id, { kind: "dev", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-2 is not synced: a dev run needs Todo or In Progress" },
    });
    expect((await other.client.watches.get(unsynced.id)).issueStatus).toBeNull();
  });

  it("returns 409 for a dev run when the issue has an empty status", async () => {
    const { client, watch } = await scoped("");
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "dev", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 is unknown: a dev run needs Todo or In Progress" },
    });
  });

  it("returns 409 while a run of the watch is queued or running", async () => {
    const { client, watch } = await scoped();
    const run = await client.watches.startRun(watch.id, { kind: "dev", prompt: "" });
    for (const status of ["queued", "running"] as const) {
      if (status === "running") await client.runs.update(run.id, { status });
      expect(await errorOf(client.watches.startRun(watch.id, { kind: "dev", prompt: "" }))).toMatchObject({
        status: 409,
        body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
      });
    }
  });

  it("returns 409 on a done watch", async () => {
    const { client, watch } = await scoped();
    await client.watches.done(watch.id);
    expect(await errorOf(client.watches.startRun(watch.id, { kind: "dev", prompt: "" }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
  });

  // The done check comes before the scoping check: a done watch says that it is done, also when the issue
  // has not passed scoping.
  it("returns 409 'the watch is done' on a done watch whose issue is in Scoping", async () => {
    const { call, client, watch } = await scoped("Scoping");
    await client.watches.done(watch.id);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "dev", prompt: "" })).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
  });

  it("returns 404 for an unknown watch, and 400 on a kind that the user cannot start", async () => {
    const { call, watch } = await scoped();
    expect((await call("POST", "/watches/missing/runs", { kind: "dev", prompt: "" })).status).toBe(404);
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
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await ctx.client.runs.update(run.id, { status: "done" });
    return { ...ctx, watch };
  }

  for (const route of ["POST /watches/:id/runs", "POST /runs"] as const) {
    const start = (call: Awaited<ReturnType<typeof setup>>["call"], watchId: string, kind = "dev") =>
      route === "POST /runs"
        ? call("POST", "/runs", { watchId, kind })
        : call("POST", `/watches/${watchId}/runs`, { kind, prompt: "" });

    for (const status of ["Todo", "In Progress"]) {
      it(`${route} queues a dev run on an issue in ${status}`, async () => {
        const { call, watch } = await scopedWatch(status);
        expect(await start(call, watch.id)).toMatchObject({ status: 201, body: { kind: "dev", status: "queued" } });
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
      expect(await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "dev" })).toMatchObject({
        status: 201,
        body: { watch: { issue: "WT-1" }, run: { kind: "dev", status: "queued" } },
      });
    });
  }

  for (const [status, shown] of [["Scoping", "Scoping"], [null, "not synced"]] as const) {
    it(`POST /watches returns 409 for a dev run on an issue that is ${shown}, and writes no watch and no run`, async () => {
      const { call, client } = await setup();
      if (status !== null) await client.issues.upsert([issueInput({ status })]);
      expect(await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "dev" })).toEqual(refused("WT-1", shown));
      expect(await client.watches.list()).toEqual([]);
      expect(await client.runs.list()).toEqual([]);
    });
  }

  it("POST /watches starts a scoping, handoff or merge run on an issue that is not synced", async () => {
    const { client } = await setup();
    for (const [i, kind] of (["scoping", "handoff", "merge"] as const).entries()) {
      const { run } = await client.watches.create({ issue: `WT-${i + 1}`, kind }, { team: prefixTeam(`WT-${i + 1}`) });
      expect(run).toMatchObject({ kind, status: "queued" });
    }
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
      expect(await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "scoping" })).toEqual(closed);
      // The default kind of a watch with an issue is scoping.
      expect(await call("POST", "/watches?team=WT", { issue: "WT-1" })).toEqual(closed);
      expect(await client.watches.list()).toEqual([]);
      expect(await client.runs.list()).toEqual([]);
    });
  }

  for (const [status, shown] of [["Scoping", "open"], [null, "not synced"]] as const) {
    it(`POST /watches starts a scoping run on an issue that is ${shown}`, async () => {
      const { call, client } = await setup();
      if (status !== null) await client.issues.upsert([issueInput({ status })]);
      expect(await call("POST", "/watches?team=WT", { issue: "WT-1", kind: "scoping" })).toMatchObject({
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
    const { watch, run } = await ctx.client.watches.create({ issue: "WT-1", kind: "scoping" }, { team: "WT" });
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

  // The check of a done watch comes before the closed check, on both routes.
  it("POST /runs and POST /watches/:id/runs return 409 'the watch is done' for a scoping run on a done watch whose issue is Done", async () => {
    const { call, client, watch } = await scopedWatch({ status: "Done", closedAt: "2026-10-02T00:00:00.000Z" });
    await client.watches.done(watch.id);
    const done = { status: 409, body: { error: "the watch is done" } };
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "Again" })).toEqual(done);
    expect(await call("POST", `/watches/${watch.id}/runs`, { kind: "scoping", prompt: "Again" })).toEqual(done);
  });

});
