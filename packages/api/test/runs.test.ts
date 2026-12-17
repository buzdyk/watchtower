import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  type Client,
  DEV_RUN_DONE_NEEDS_PR,
  RUN_IS_NOT_RUNNING,
  RUN_IS_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
  WAKEUP_NOT_PENDING,
} from "@watchtower/contract";
import { END_RUNNER, agentRun, insertCheckRun, questionInput, setup, startRun, syncTodo } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

afterEach(() => {
  vi.useRealTimers();
});

describe("runs", () => {
  it("queues a run in a watch, with the issue of the watch", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const first = await client.runs.list();
    await client.runs.update(first[0]!.id, { status: "done" });
    await syncTodo(client);

    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "dev" });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: watch.id,
      issue: "WT-1",
      kind: "dev",
      prompt: "",
      status: "queued",
      worktree: null,
      branch: null,
      prUrl: null,
      baseSha: null,
      base: null,
      error: null,
      sdkSessionId: null,
      cwd: null,
      lastHeartbeatAt: null,
      claimedAt: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.updatedAt).toBe(body.createdAt);
    // Run does not show the wakeup and the runner of the turn.
    expect(body).not.toHaveProperty("turnWakeupId");
    expect(body).not.toHaveProperty("turnRunner");
  });

  it("queues a handoff run in a watch with an issue", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done", runner: END_RUNNER });
    const handoff = await client.runs.create({ watchId: watch.id, kind: "handoff" });
    expect(handoff).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "handoff", status: "queued" });
  });

  it("queues a merge run in a watch with an issue", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done", runner: END_RUNNER });
    const merge = await client.runs.create({ watchId: watch.id, kind: "merge" });
    expect(merge).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "merge", status: "queued" });
  });

  it("keeps the base commit of a merge run that the runner queues, and lets the runner set it", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done", runner: END_RUNNER });
    const queued = "a".repeat(40);
    const merge = await client.runs.create({ watchId: watch.id, kind: "merge", baseSha: queued });
    expect(merge.baseSha).toBe(queued);
    const fetched = "b".repeat(40);
    expect((await client.runs.update(merge.id, { baseSha: fetched })).baseSha).toBe(fetched);
    expect((await client.watches.get(watch.id)).runs.at(-1)?.baseSha).toBe(fetched);
  });

  it("returns 400 for a base commit on a run that is not a merge run, or one that is not a full hash", async () => {
    const { call, client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done", runner: END_RUNNER });
    const handoff = await call("POST", "/runs", { watchId: watch.id, kind: "handoff", baseSha: "a".repeat(40) });
    expect(handoff.status).toBe(400);
    expect(handoff.body.issues.map((i: { path: string }) => i.path)).toEqual(["baseSha"]);
    const short = await call("POST", "/runs", { watchId: watch.id, kind: "merge", baseSha: "abc1234" });
    expect(short.status).toBe(400);
  });

  it("queues an answer run in a watch with an issue", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done", runner: END_RUNNER });
    const answer = await client.runs.create({ watchId: watch.id, kind: "answer" });
    expect(answer).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "answer", status: "queued", prUrl: null });
    expect((await client.watches.get(watch.id)).runs.at(-1)?.kind).toBe("answer");
  });

  it("refuses an answer run while a run of the watch is queued, running, waiting or interrupted", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    const second = () => errorOf(client.runs.create({ watchId: watch.id, kind: "answer" }));
    const viaWatch = () => errorOf(client.watches.startRun(watch.id, { kind: "answer" }));
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.claim({ team: "WT" });
    expect(await second()).toMatchObject({ status: 409 });
    expect(await viaWatch()).toMatchObject({ status: 409 });
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting" });
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await second()).toMatchObject({ status: 409 });
  });

  it("refuses a handoff run while a run of the watch is queued, running, waiting or interrupted", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    const second = () => errorOf(client.runs.create({ watchId: watch.id, kind: "handoff" }));
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.claim({ team: "WT" });
    expect(await second()).toMatchObject({ status: 409 });
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.get(run.id)).status).toBe("waiting");
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await second()).toMatchObject({ status: 409 });
  });

  it("returns 409 for a run on a done watch", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "dev" }))).toMatchObject({
      status: 409,
      body: { error: "the watch is done" },
    });
    // A run of the done watch does not become queued or running again.
    const requeue = await call("PATCH", `/runs/${run.id}`, { status: "queued" });
    expect(requeue).toEqual({ status: 409, body: { error: "the watch is done" } });
    expect((await client.watches.get(watch.id)).runs.map((r) => r.status)).toEqual(["done"]);
  });

  it("returns 404 for an unknown watch and 400 with issues for an invalid body", async () => {
    const { call } = await setup();
    expect(await call("POST", "/runs", { watchId: "missing", kind: "scoping" })).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
    const { status, body } = await call("POST", "/runs", { issue: "WT-1", kind: "review" });
    expect(status).toBe(400);
    expect(body.error).toBe("validation failed");
    expect(body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["kind", "watchId"]);
  });

  // No alias for the old kind implementation (WT-117).
  it("returns 400 on kind for the old kind implementation", async () => {
    const { call, client } = await setup();
    await syncTodo(client);
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "implementation" });
    expect(status).toBe(400);
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    expect((await client.watches.get(watch.id)).runs).toHaveLength(1);
  });

  it("returns 400 for a body that is not JSON", async () => {
    const { call } = await setup();
    expect(await call("POST", "/runs", "{not json")).toEqual({ status: 400, body: { error: "invalid JSON" } });
  });

  it("returns 400 for an invalid status or issue filter", async () => {
    const { call } = await setup();
    for (const [query, path] of [["status=bogus", "status"], ["issue=wt2", "issue"]]) {
      const { status, body } = await call("GET", `/runs?${query}`);
      expect(status).toBe(400);
      expect(body.error).toBe("validation failed");
      expect(body.issues.map((i: { path: string }) => i.path)).toEqual([path]);
    }
  });

  it("lists newest first, filters by issue and gets one run, and returns 404 for an unknown run", async () => {
    const { client } = await setup();
    const first = await startRun(client, "WT-1");
    const second = await startRun(client, "WT-2");
    expect((await client.runs.list()).map((r) => r.id)).toEqual([second.id, first.id]);
    expect((await client.runs.list({ issue: "WT-2" })).map((r) => r.id)).toEqual([second.id]);
    await client.runs.update(first.id, { status: "running" });
    expect((await client.runs.list({ status: "running" })).map((r) => r.id)).toEqual([first.id]);
    expect((await client.runs.list({ issue: "WT-2", status: "running" })).map((r) => r.id)).toEqual([]);
    expect(await client.runs.get(second.id)).toEqual(second);
    expect(await errorOf(client.runs.get("missing"))).toMatchObject({
      status: 404,
      body: { error: "run not found" },
    });
    expect(await errorOf(client.runs.update("missing", { status: "done" }))).toMatchObject({
      status: 404,
    });
  });

  it("allows one queued, running, waiting or interrupted run per issue", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    // A second run in the watch of the run, so the check of the open watch does not answer first.
    const second = () => errorOf(client.runs.create({ watchId: run.watchId!, kind: "scoping" }));
    const taken = { status: 409, body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" } };

    const queued = await second();
    expect(queued).toBeInstanceOf(ApiRequestError);
    expect(queued).toMatchObject(taken);
    // The watch of the run is not done, so a second watch on the issue gets 409 too.
    expect(await errorOf(startRun(client, "WT-1"))).toMatchObject({
      status: 409,
      body: { error: `issue WT-1 already has a watch that is not done: ${run.watchId}` },
    });

    await client.runs.claim({ team: "WT" });
    expect(await second()).toMatchObject(taken);
    // A run that waits for an answer is still active.
    await client.questions.create(questionInput(run.id));
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.get(run.id)).status).toBe("waiting");
    expect(await second()).toMatchObject(taken);
    // A run that the runner resumes after a restart is still active.
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await second()).toMatchObject(taken);
    expect((await startRun(client, "WT-2")).status).toBe("queued");

    await client.runs.update(run.id, { status: "failed", error: "worktree exists" });
    await syncTodo(client);
    const retry = await client.runs.create({ watchId: run.watchId!, kind: "dev" });
    expect(retry.status).toBe("queued");

    // A failed run cannot go back to queued while the retry is queued.
    expect(await errorOf(client.runs.update(run.id, { status: "queued" }))).toMatchObject({
      status: 409,
    });
  });

  it("claims the oldest queued run and returns 204 when none is queued", async () => {
    const { call, client } = await setup();
    expect(await call("POST", "/runs/claim?team=WT")).toEqual({ status: 204, body: null });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();

    const first = await startRun(client, "WT-1");
    await startRun(client, "WT-2");
    const claimed = await client.runs.claim({ team: "WT" });
    expect(claimed).toMatchObject({ id: first.id, status: "running" });
    expect(claimed?.claimedAt).toBe(claimed?.updatedAt);
  });

  // The runner holds a dev run with two or more open blockers that have a branch (ADR 0018).
  it("skips a held run in the claim until the runner clears heldBy", async () => {
    const { client } = await setup();
    const held = await startRun(client, "WT-1");
    const next = await startRun(client, "WT-2");
    expect(held.heldBy).toEqual([]);
    expect((await client.runs.update(held.id, { heldBy: ["WT-7", "WT-8"] })).heldBy).toEqual(["WT-7", "WT-8"]);

    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: next.id, status: "running" });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();

    await client.runs.update(held.id, { heldBy: [] });
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: held.id, status: "running", heldBy: [] });
  });

  // The runner holds a dev run while open work of its team changes an overlapping path (ADR 0042).
  it("skips a run held for an overlap of paths in the claim until the runner clears heldByPaths", async () => {
    const { client } = await setup();
    const held = await startRun(client, "WT-1");
    const next = await startRun(client, "WT-2");
    expect(held.heldByPaths).toEqual([]);
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    expect((await client.runs.update(held.id, { heldByPaths })).heldByPaths).toEqual(heldByPaths);

    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: next.id, status: "running" });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();

    await client.runs.update(held.id, { heldByPaths: [] });
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: held.id, status: "running", heldByPaths: [] });
  });

  it("clears heldByPaths on a change to a status other than queued, and does not hold a run that left the queue", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/"] }];
    await client.runs.claim({ team: "WT" });
    expect(await client.runs.update(run.id, { heldByPaths })).toMatchObject({ status: "running", heldByPaths: [] });

    expect(await client.runs.update(run.id, { status: "queued", heldByPaths })).toMatchObject({ status: "queued", heldByPaths, claimedAt: null });
    expect(await client.runs.update(run.id, { status: "failed", error: "Stopped.", heldByPaths })).toMatchObject({ heldByPaths: [] });
  });

  it("puts a claimed run back in the queue with heldBy and no claim time, and clears heldBy on another status", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });

    const back = await client.runs.update(run.id, { status: "queued", heldBy: ["WT-7", "WT-8"] });
    expect(back).toMatchObject({ status: "queued", heldBy: ["WT-7", "WT-8"], claimedAt: null });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();

    expect(await client.runs.update(run.id, { status: "failed", error: "Stopped." })).toMatchObject({ heldBy: [] });
  });

  // WT-1220: a check run of an old store has no rule: the claim takes each queued one, and a change to running gives no
  // 409 for another active check run.
  it("claims queued check runs one after the other, and gives no 409 for another active check run", async () => {
    const { client, db, call } = await setup();
    const first = await insertCheckRun(db, { status: "queued", watchDone: false });
    const second = await insertCheckRun(db, { status: "queued", watchDone: false });
    const claimed = [await client.runs.claim({ team: "WT" }), await client.runs.claim({ team: "WT" })];
    expect(claimed.map((r) => [r!.kind, r!.status]).sort()).toEqual([["check", "running"], ["check", "running"]]);
    expect(new Set(claimed.map((r) => r!.id))).toEqual(new Set([first.runId, second.runId]));
    await client.runs.update(first.runId, { status: "waiting", runner: END_RUNNER });
    expect(await client.runs.update(first.runId, { status: "running" })).toMatchObject({ status: "running" });
    // The raw bodies: the client strips a key that the contract does not know.
    const raw = await call("GET", `/runs/${second.runId}`);
    expect(raw.status).toBe(200);
    expect("waitsForCheck" in raw.body).toBe(false);
    const watch = await call("GET", `/watches/${second.watchId}`);
    expect(watch.status).toBe(200);
    expect("testPr" in watch.body).toBe(false);
  });

  // The hold check of the runner reads the queue, and the claim of another runner can take the run before
  // the hold check writes heldBy.
  it("does not hold a run that left the queue", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });

    expect(await client.runs.update(run.id, { heldBy: ["WT-7", "WT-8"] })).toMatchObject({ status: "running", heldBy: [] });
    expect((await client.runs.get(run.id)).heldBy).toEqual([]);
  });

  it("clears heldBy on a change to a status other than queued, also when the body sends one", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.update(run.id, { heldBy: ["WT-7"] });

    expect(await client.runs.update(run.id, { status: "failed", heldBy: ["WT-8"] })).toMatchObject({ status: "failed", heldBy: [] });
    expect((await client.runs.get(run.id)).heldBy).toEqual([]);
  });

  it("keeps the base of a dev run that the runner sets", async () => {
    const { client } = await setup();
    await syncTodo(client);
    const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
    expect((await client.runs.update(run.id, { base: "greg/wt-7-work" })).base).toBe("greg/wt-7-work");
    expect((await client.runs.get(run.id)).base).toBe("greg/wt-7-work");
  });

  it("gives two claims at the same time different runs", async () => {
    const { client } = await setup();
    const a = await startRun(client, "WT-1");
    const b = await startRun(client, "WT-2");

    const claims = await Promise.all([client.runs.claim({ team: "WT" }), client.runs.claim({ team: "WT" }), client.runs.claim({ team: "WT" })]);
    const ids = claims.map((r) => r?.id ?? null);
    expect(ids.filter((id) => id !== null).sort()).toEqual([a.id, b.id].sort());
    expect(ids.filter((id) => id === null)).toHaveLength(1);
    expect((await client.runs.list()).every((r) => r.status === "running")).toBe(true);
  });

  // Only an ops run keeps a summary and a follow-up. An update of another run drops the keys.
  it("drops a summary and a follow-up in an update of a run that is not ops", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const { status, body } = await call("PATCH", `/runs/${run.id}`, { summary: "Writing tests", opsFollowUp: "up" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ summary: null, opsFollowUp: null });
    expect(await client.runs.get(run.id)).toMatchObject({ summary: null, opsFollowUp: null });
  });

  // An old row of another kind can have a summary in the db: each read of the run gives null.
  it("gives no summary and no follow-up for a run that is not ops, also with values in the db", async () => {
    const { call, client, db } = await setup();
    const run = await startRun(client, "WT-1");
    await db.execute(sql`UPDATE runs SET summary = 'old error text', ops_follow_up = 'up' WHERE id = ${run.id}`);
    const { body } = await call("GET", `/runs/${run.id}`);
    expect(body).toMatchObject({ summary: null, opsFollowUp: null });
    expect((await client.runs.list()).find((r) => r.id === run.id)).toMatchObject({ summary: null, opsFollowUp: null });
  });

  it("keeps the summary and the follow-up of an ops run", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    expect(run).toMatchObject({ summary: null, opsFollowUp: null });
    await client.runs.claim({ kind: "ops", team: "WT" });
    const done = await client.runs.update(run.id, { status: "done", summary: "Pulled 3 commits.", opsFollowUp: "up" });
    expect(done).toMatchObject({ status: "done", summary: "Pulled 3 commits.", opsFollowUp: "up" });
    expect(await client.runs.get(run.id)).toEqual(done);
    expect((await client.ops.get({ team: "WT" })).last.pull).toEqual(done);
  });

  it("gives 400 for a follow-up that is not up or runner", async () => {
    const { call, client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    for (const opsFollowUp of ["release", "pull"]) {
      expect((await call("PATCH", `/runs/${run.id}`, { opsFollowUp })).status, opsFollowUp).toBe(400);
    }
    expect(await client.runs.get(run.id)).toMatchObject({ opsFollowUp: null });
  });

  it("updates the worktree, branch, SDK session ID, PR URL and status", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });

    const updated = await client.runs.update(run.id, {
      worktree: ".worktrees/wt-1",
      branch: "wt-1-build-it",
      sdkSessionId: "sdk-1",
    });
    expect(updated).toMatchObject({
      status: "running",
      worktree: ".worktrees/wt-1",
      branch: "wt-1-build-it",
      sdkSessionId: "sdk-1",
    });
    expect(updated.updatedAt >= run.updatedAt).toBe(true);

    const done = await client.runs.update(run.id, {
      status: "done",
      prUrl: "https://github.com/buzdyk/rental-ledger/pull/9",
    });
    expect(done).toMatchObject({ status: "done", prUrl: "https://github.com/buzdyk/rental-ledger/pull/9" });
    expect(done.branch).toBe("wt-1-build-it");
  });

  it("rejects an invalid update", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const invalid = await call("PATCH", `/runs/${run.id}`, { status: "paused", prUrl: "not a url", branch: 5 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.issues.map((i: { path: string }) => i.path).sort()).toEqual(["branch", "prUrl", "status"]);
  });

  // The runner sends the directory of each turn, so the run card can show the command that resumes the session.
  it("sets cwd on an update, and refuses an empty cwd", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });
    expect(await client.runs.update(run.id, { cwd: "/repo/.worktrees/wt-1" })).toMatchObject({ status: "running", cwd: "/repo/.worktrees/wt-1" });
    expect((await client.runs.get(run.id)).cwd).toBe("/repo/.worktrees/wt-1");
    expect((await call("PATCH", `/runs/${run.id}`, { cwd: "" })).status).toBe(400);
  });

  // The runner claims the run, then starts the agent with a first heartbeat. A claim or an update without a
  // change to running sets no heartbeat.
  it("sets lastHeartbeatAt on a heartbeat, not on a claim or an update without a change to running", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const claimed = (await client.runs.claim({ team: "WT" }))!;
    expect(claimed).toMatchObject({ id: run.id, status: "running", lastHeartbeatAt: null });
    const beat = await client.runs.heartbeat(run.id);
    expect(beat.lastHeartbeatAt).not.toBeNull();
    expect(beat.lastHeartbeatAt! >= claimed.claimedAt!).toBe(true);
    const sdk = await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
    expect(sdk).toMatchObject({ status: "running", sdkSessionId: "sdk-1", lastHeartbeatAt: beat.lastHeartbeatAt });
    expect(await call("POST", "/runs/missing/heartbeat")).toEqual({ status: 404, body: { error: "run not found" } });
    expect((await call("GET", "/sessions")).status).toBe(404);
  });

  // A chat message or an answer resumes an ended run: the same run runs again, and no run is made.
  it("sets a done or failed run running again, and makes no new run", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim({ team: "WT" });
    await client.runs.update(run.id, { status: "failed", error: "Linear is down" });
    const again = await client.runs.update(run.id, { status: "running", error: null });
    expect(again).toMatchObject({ id: run.id, status: "running", error: null });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.list()).map((r) => [r.id, r.status])).toEqual([[run.id, "done"]]);
  });

  // A run has one agent turn at a time: the change to running is the lock of the turn.
  describe("the change to running", () => {
    it("sets a waiting, interrupted, done or failed run running", async () => {
      const { call, client } = await setup();
      const waiting = await agentRun(client, "WT-1");
      await client.questions.create(questionInput(waiting.id));
      await client.runs.update(waiting.id, { status: "waiting" });
      const interrupted = await agentRun(client, "WT-2");
      await client.runs.interrupt(interrupted.id, "The runner stopped.");
      const done = await agentRun(client, "WT-3");
      await client.runs.update(done.id, { status: "done" });
      const failed = await agentRun(client, "WT-4");
      await client.runs.update(failed.id, { status: "failed", error: "Linear is down" });

      for (const run of [waiting, interrupted, done, failed]) {
        const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null });
        expect(status).toBe(200);
        expect(body).toMatchObject({ id: run.id, status: "running", error: null });
      }
    });

    it("gives 409 on a running run, and changes nothing", async () => {
      const { call, client } = await setup();
      const run = await agentRun(client);
      const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, worktree: "/w" });
      expect(status).toBe(409);
      expect(body).toEqual({ error: RUN_IS_RUNNING });
      expect(await client.runs.get(run.id)).toMatchObject({ status: "running", worktree: null });
    });

    it("sets a waiting run running for one of two changes that run one after the other", async () => {
      const { call, client } = await setup();
      const run = await agentRun(client);
      await client.questions.create(questionInput(run.id));
      await client.runs.update(run.id, { status: "waiting" });

      const results = await Promise.all([
        call("PATCH", `/runs/${run.id}`, { status: "running", error: null }),
        call("PATCH", `/runs/${run.id}`, { status: "running", error: null }),
      ]);
      expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body).toEqual({ error: RUN_IS_RUNNING });
      expect((await client.runs.get(run.id)).status).toBe("running");
    });

    // A waiting run keeps the heartbeat of its last turn. Without a new heartbeat, the heartbeat check of
    // another runner interrupts the run before the turn sends its first heartbeat.
    it("sets the heartbeat", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
      const { client } = await setup();
      const run = await agentRun(client);
      await client.questions.create(questionInput(run.id));
      await client.runs.update(run.id, { status: "waiting" });
      expect(await client.runs.get(run.id)).toMatchObject({ status: "waiting", lastHeartbeatAt: "2026-10-20T09:00:00.000Z" });

      vi.setSystemTime(new Date("2026-10-20T10:00:00.000Z"));
      const again = await client.runs.update(run.id, { status: "running", error: null });
      expect(again).toMatchObject({ status: "running", lastHeartbeatAt: "2026-10-20T10:00:00.000Z" });
    });

    it("updates a running run without a status, or with another status, as before", async () => {
      const { call, client } = await setup();
      const run = await agentRun(client);
      expect(await call("PATCH", `/runs/${run.id}`, { sdkSessionId: "sdk-1" })).toMatchObject({
        status: 200,
        body: { status: "running", sdkSessionId: "sdk-1" },
      });
      expect(await call("PATCH", `/runs/${run.id}`, { status: "done" })).toMatchObject({
        status: 200,
        body: { status: "done" },
      });
    });

    describe("done of a dev run", () => {
      // A waiting dev run of WT-1, after the end of a turn of END_RUNNER.
      async function waitingDev(client: Client) {
        await syncTodo(client);
        const { run } = await client.watches.create({ issue: "WT-1", kind: "dev" }, { team: "WT" });
        await client.runs.update(run.id, { status: "running", runner: END_RUNNER });
        return client.runs.update(run.id, { status: "waiting", runner: END_RUNNER });
      }

      it("returns 409 for a dev run with no PR and no runner, with no write", async () => {
        const { call, client } = await setup();
        const run = await waitingDev(client);
        expect(run).toMatchObject({ kind: "dev", status: "waiting", prUrl: null });
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done" })).toMatchObject({
          status: 409,
          body: { error: DEV_RUN_DONE_NEEDS_PR },
        });
        expect(await client.runs.get(run.id)).toEqual(run);
      });

      it("ends a dev run with a PR done with no runner", async () => {
        const { call, client } = await setup();
        const run = await waitingDev(client);
        await client.runs.update(run.id, { prUrl: "https://github.com/acme/app/pull/7" });
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done" })).toMatchObject({
          status: 200,
          body: { status: "done", prUrl: "https://github.com/acme/app/pull/7" },
        });
      });

      it("returns 409 for a dev run whose PR the same body clears, with no runner, with no write", async () => {
        const { call, client } = await setup();
        const waiting = await waitingDev(client);
        const run = await client.runs.update(waiting.id, { prUrl: "https://github.com/acme/app/pull/7" });
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done", prUrl: null })).toMatchObject({
          status: 409,
          body: { error: DEV_RUN_DONE_NEEDS_PR },
        });
        expect(await client.runs.get(run.id)).toEqual(run);
      });

      it("ends a dev run with no PR done with no runner when the same body sets the PR", async () => {
        const { call, client } = await setup();
        const run = await waitingDev(client);
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done", prUrl: "https://github.com/acme/app/pull/7" })).toMatchObject({
          status: 200,
          body: { status: "done", prUrl: "https://github.com/acme/app/pull/7" },
        });
        expect(await client.runs.get(run.id)).toMatchObject({ status: "done", prUrl: "https://github.com/acme/app/pull/7" });
      });

      it("ends a dev run with no PR done with the runner", async () => {
        const { call, client } = await setup();
        const run = await waitingDev(client);
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done", runner: END_RUNNER })).toMatchObject({
          status: 200,
          body: { status: "done", prUrl: null },
        });
      });

      it("ends a dev run with a PR done with the runner", async () => {
        const { call, client } = await setup();
        const run = await waitingDev(client);
        await client.runs.update(run.id, { prUrl: "https://github.com/acme/app/pull/7" });
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done", runner: END_RUNNER })).toMatchObject({
          status: 200,
          body: { status: "done" },
        });
      });

      it("returns 409 for a clear of the PR of a done dev run with no runner, with no write", async () => {
        const { call, client } = await setup();
        const waiting = await waitingDev(client);
        await client.runs.update(waiting.id, { prUrl: "https://github.com/acme/app/pull/7" });
        const run = await client.runs.update(waiting.id, { status: "done" });
        expect(run).toMatchObject({ status: "done", prUrl: "https://github.com/acme/app/pull/7" });
        expect(await call("PATCH", `/runs/${run.id}`, { prUrl: null })).toMatchObject({
          status: 409,
          body: { error: DEV_RUN_DONE_NEEDS_PR },
        });
        expect(await client.runs.get(run.id)).toEqual(run);
      });

      it("clears the PR of a done dev run with the runner", async () => {
        const { call, client } = await setup();
        const waiting = await waitingDev(client);
        await client.runs.update(waiting.id, { prUrl: "https://github.com/acme/app/pull/7" });
        const run = await client.runs.update(waiting.id, { status: "done" });
        expect(await call("PATCH", `/runs/${run.id}`, { prUrl: null, runner: END_RUNNER })).toMatchObject({
          status: 200,
          body: { status: "done", prUrl: null },
        });
      });

      it("writes a done dev run with no PR with no runner when the write keeps the PR null", async () => {
        const { call, client } = await setup();
        const waiting = await waitingDev(client);
        const run = await client.runs.update(waiting.id, { status: "done", runner: END_RUNNER });
        expect(run).toMatchObject({ status: "done", prUrl: null });
        expect(await call("PATCH", `/runs/${run.id}`, { prUrl: null, sdkSessionId: "sdk-1" })).toMatchObject({
          status: 200,
          body: { status: "done", prUrl: null, sdkSessionId: "sdk-1" },
        });
      });

      it("ends a scoping run with no PR done with no runner", async () => {
        const { call, client } = await setup();
        const run = await agentRun(client);
        await client.runs.update(run.id, { status: "waiting" });
        expect(run).toMatchObject({ kind: "scoping", prUrl: null });
        expect(await call("PATCH", `/runs/${run.id}`, { status: "done" })).toMatchObject({
          status: 200,
          body: { status: "done" },
        });
      });
    });

    // The change to running carries the wakeup of the turn: the lock is on the wakeup, and a retry of a change
    // whose response was lost gets the run as it is.
    describe("with a wakeup", () => {
      // An interrupted run, with the runner-restarted wakeup of the interrupt.
      async function interruptedRun(client: Client, issue = "WT-1") {
        const run = await agentRun(client, issue);
        await client.runs.interrupt(run.id, "The runner stopped.");
        const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.runId === run.id)!;
        return { run, wakeupId: wakeup.id };
      }
      const turnWakeupOf = async (db: Awaited<ReturnType<typeof setup>>["db"], runId: string) =>
        (await db.execute<{ turn_wakeup_id: string | null }>(sql`SELECT turn_wakeup_id FROM runs WHERE id = ${runId}`)).rows[0]!
          .turn_wakeup_id;
      const turnRunnerOf = async (db: Awaited<ReturnType<typeof setup>>["db"], runId: string) =>
        (await db.execute<{ turn_runner: string | null }>(sql`SELECT turn_runner FROM runs WHERE id = ${runId}`)).rows[0]!.turn_runner;
      const RUNNER = "00000000-0000-4000-8000-00000000000a";
      const OTHER_RUNNER = "00000000-0000-4000-8000-00000000000b";

      it("gives 409 for an acked wakeup or a wakeup of another run, and changes nothing", async () => {
        const { call, client, db } = await setup();
        const acked = await interruptedRun(client, "WT-1");
        await client.wakeups.ack(acked.wakeupId);
        const other = await interruptedRun(client, "WT-2");

        for (const [run, wakeupId] of [
          [acked.run, acked.wakeupId],
          [acked.run, other.wakeupId],
        ] as const) {
          const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, worktree: "/w", wakeupId });
          expect(status).toBe(409);
          expect(body).toEqual({ error: WAKEUP_NOT_PENDING });
        }
        expect(await client.runs.get(acked.run.id)).toMatchObject({ status: "interrupted", worktree: null });
        expect(await turnWakeupOf(db, acked.run.id)).toBeNull();
        expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.id)).toEqual([other.wakeupId]);
      });

      // Runner B reads the wakeup. Runner A ends the turn of the wakeup: it acks it, and the run waits again.
      // Then B sends the change to running.
      it("gives 409 for a wakeup that was acked between the read and the change", async () => {
        const { call, client } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        const read = (await client.wakeups.pending({ team: "WT" })).find((w) => w.id === wakeupId)!;
        await client.runs.update(run.id, { status: "running", error: null, wakeupId });
        await client.wakeups.ack(wakeupId);
        // The question leaves the run running: the end of the turn of A sets it waiting.
        await client.questions.create(questionInput(run.id));
        await client.runs.update(run.id, { status: "waiting" });

        const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, wakeupId: read.id });
        expect(status).toBe(409);
        expect(body).toEqual({ error: WAKEUP_NOT_PENDING });
        expect((await client.runs.get(run.id)).status).toBe("waiting");
      });

      it("gives the run as it is to a retry with the wakeup and the runner of the turn, with the heartbeat now", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-10-20T09:00:00.000Z"));
        const { call, client } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        const first = await client.runs.update(run.id, { status: "running", error: null, wakeupId, runner: RUNNER });
        expect(first).toMatchObject({ status: "running", lastHeartbeatAt: "2026-10-20T09:00:00.000Z" });

        vi.setSystemTime(new Date("2026-10-20T09:01:30.000Z"));
        const retry = { status: "running", error: null, worktree: "/w", wakeupId, runner: RUNNER };
        const { status, body } = await call("PATCH", `/runs/${run.id}`, retry);
        expect(status).toBe(200);
        expect(body).toEqual({ ...first, lastHeartbeatAt: "2026-10-20T09:01:30.000Z" });
      });

      // Runner B read the wakeup while the turn of runner A had not acked it yet: B starts no second turn.
      it("gives 409 RUN_IS_RUNNING for the wakeup of the turn from another runner or from no runner", async () => {
        const { call, client } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        await client.runs.update(run.id, { status: "running", error: null, wakeupId, runner: RUNNER });

        for (const runner of [{ runner: OTHER_RUNNER }, {}]) {
          const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, wakeupId, ...runner });
          expect(status).toBe(409);
          expect(body).toEqual({ error: RUN_IS_RUNNING });
        }
      });

      it("gives 409 RUN_IS_RUNNING on a run that is running for another wakeup or for no wakeup", async () => {
        const { call, client } = await setup();
        // Running for another wakeup: the first wakeup stays pending, a second interrupt adds a second one, and
        // the run runs for the second.
        const { run, wakeupId: firstId } = await interruptedRun(client, "WT-1");
        await client.runs.update(run.id, { status: "running", error: null, wakeupId: firstId, runner: RUNNER });
        await client.runs.interrupt(run.id, "The runner stopped.");
        const secondId = (await client.wakeups.pending({ team: "WT" })).find((w) => w.runId === run.id && w.id !== firstId)!.id;
        await client.runs.update(run.id, { status: "running", error: null, wakeupId: secondId, runner: RUNNER });
        // Running for no wakeup.
        const bare = await interruptedRun(client, "WT-2");
        await client.runs.update(bare.run.id, { status: "running", error: null });

        for (const [runId, wakeupId] of [
          [run.id, firstId],
          [bare.run.id, bare.wakeupId],
        ]) {
          const { status, body } = await call("PATCH", `/runs/${runId}`, { status: "running", error: null, wakeupId, runner: RUNNER });
          expect(status).toBe(409);
          expect(body).toEqual({ error: RUN_IS_RUNNING });
        }
      });

      // A change with no runner is not a retry: no runner id ties it to the turn.
      it("gives 409 RUN_IS_RUNNING for the wakeup of a turn with no runner, from no runner", async () => {
        const { call, client } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        await client.runs.update(run.id, { status: "running", error: null, wakeupId });

        const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, wakeupId });
        expect(status).toBe(409);
        expect(body).toEqual({ error: RUN_IS_RUNNING });
      });

      it("keeps the checks of a run that is not running, and stores the wakeup on success", async () => {
        const { call, client, db } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        await db.execute(sql`UPDATE watches SET done_at = now() WHERE id = ${run.watchId}`);
        expect(await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, wakeupId })).toEqual({
          status: 409,
          body: { error: "the watch is done" },
        });
        expect(await turnWakeupOf(db, run.id)).toBeNull();

        await db.execute(sql`UPDATE watches SET done_at = NULL WHERE id = ${run.watchId}`);
        const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "running", error: null, wakeupId, runner: RUNNER });
        expect(status).toBe(200);
        expect(body).toMatchObject({ status: "running" });
        // Run does not show the wakeup and the runner of the turn.
        expect(body).not.toHaveProperty("turnWakeupId");
        expect(body).not.toHaveProperty("turnRunner");
        expect(await turnWakeupOf(db, run.id)).toBe(wakeupId);
        expect(await turnRunnerOf(db, run.id)).toBe(RUNNER);
      });

      // The end of a turn keeps the runner of the turn: a late end of a turn of another runner gets 409 (WT-589).
      it("clears the wakeup of the turn on a change to running without it, and on another status", async () => {
        const { client, db } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        await client.runs.update(run.id, { status: "running", error: null, wakeupId, runner: RUNNER });
        await client.runs.update(run.id, { status: "done" });
        expect(await turnWakeupOf(db, run.id)).toBeNull();
        expect(await turnRunnerOf(db, run.id)).toBe(RUNNER);

        await client.runs.update(run.id, { status: "failed", error: "x" });
        await client.runs.update(run.id, { status: "running", error: null });
        expect(await turnWakeupOf(db, run.id)).toBeNull();
        // A write without a status keeps it.
        await client.runs.update(run.id, { status: "failed", error: "x" });
        await client.runs.update(run.id, { status: "running", error: null, wakeupId });
        await client.runs.update(run.id, { sdkSessionId: "sdk-2" });
        expect(await turnWakeupOf(db, run.id)).toBe(wakeupId);
      });

      it("gives 400 for a wakeup without the change to running", async () => {
        const { call, client } = await setup();
        const { run, wakeupId } = await interruptedRun(client);
        for (const [body, path] of [
          [{ wakeupId }, "wakeupId"],
          [{ status: "done", wakeupId }, "wakeupId"],
        ] as const) {
          const res = await call("PATCH", `/runs/${run.id}`, body);
          expect(res.status).toBe(400);
          expect(res.body.issues.map((i: { path: string }) => i.path)).toEqual([path]);
        }
      });
    });

    it("gives one queued run to one of two claims that run one after the other", async () => {
      const { call, client } = await setup();
      const run = await startRun(client, "WT-1");

      const results = await Promise.all([call("POST", "/runs/claim?team=WT"), call("POST", "/runs/claim?team=WT")]);
      expect(results.map((r) => r.status).toSorted()).toEqual([200, 204]);
      expect(results.find((r) => r.status === 200)!.body).toMatchObject({ id: run.id, status: "running" });
    });
  });

  // A runner that lost the api can end or interrupt its turn late, after another runner resumed the run. A
  // call with the runner of the turn goes as before. A call with another runner gets 409 and changes nothing
  // (WT-589).
  describe("the runner of the turn", () => {
    const RUNNER = "00000000-0000-4000-8000-00000000000a";
    const OTHER_RUNNER = "00000000-0000-4000-8000-00000000000b";
    const turnRunnerOf = async (db: Awaited<ReturnType<typeof setup>>["db"], runId: string) =>
      (await db.execute<{ turn_runner: string | null }>(sql`SELECT turn_runner FROM runs WHERE id = ${runId}`)).rows[0]!.turn_runner;
    // A run that the claim of RUNNER set running.
    async function claimedRun(client: Client, issue = "WT-1") {
      const run = await startRun(client, issue);
      expect(await client.runs.claim({ runner: RUNNER, team: "WT" })).toMatchObject({ id: run.id, status: "running" });
      return run;
    }

    it("gives the turn of a claim to the runner of the claim", async () => {
      const { client, db } = await setup();
      const run = await claimedRun(client);
      expect(await turnRunnerOf(db, run.id)).toBe(RUNNER);
      const other = await startRun(client, "WT-2");
      await client.runs.claim({ team: "WT" });
      expect(await turnRunnerOf(db, other.id)).toBeNull();
    });

    it("gives the turn to the runner of a change to running also without a wakeup", async () => {
      const { client, db } = await setup();
      const run = await claimedRun(client);
      await client.runs.interrupt(run.id, "The runner stopped.", { runner: RUNNER });
      await client.runs.update(run.id, { status: "running", error: null, runner: OTHER_RUNNER });
      expect(await turnRunnerOf(db, run.id)).toBe(OTHER_RUNNER);
    });

    it("interrupts the run on an interrupt with the runner of the turn", async () => {
      const { client } = await setup();
      const run = await claimedRun(client);
      expect(await client.runs.interrupt(run.id, "The runner stopped.", { runner: RUNNER })).toMatchObject({ status: "interrupted" });
      expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id)).toHaveLength(1);
    });

    it("gives 409 RUN_TURN_OF_OTHER_RUNNER on an interrupt with another runner, and changes nothing", async () => {
      const { call, client } = await setup();
      const run = await claimedRun(client);
      const before = await client.runs.get(run.id);
      for (const body of [{ reason: "The runner stopped.", runner: OTHER_RUNNER }, { reason: "Usage limit.", resumeAt: "2026-10-20T10:00:00.000Z", runner: OTHER_RUNNER }]) {
        expect(await call("POST", `/runs/${run.id}/interrupt`, body)).toEqual({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
      }
      expect(await client.runs.get(run.id)).toEqual(before);
      expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id)).toEqual([]);
    });

    // The heartbeat check interrupts a stale turn of another runner, so it sends no runner.
    it("interrupts the run on an interrupt with no runner, whatever the runner of the turn", async () => {
      const { client } = await setup();
      const run = await claimedRun(client);
      expect(await client.runs.interrupt(run.id, "No heartbeat.")).toMatchObject({ status: "interrupted" });
    });

    it("ends the turn on a change to waiting, done or failed with the runner of the turn", async () => {
      const { client } = await setup();
      for (const [issue, update] of [
        ["WT-1", { status: "waiting" }],
        ["WT-2", { status: "done" }],
        ["WT-3", { status: "failed", error: "x" }],
      ] as const) {
        const run = await claimedRun(client, issue);
        expect(await client.runs.update(run.id, { ...update, runner: RUNNER })).toMatchObject({ status: update.status });
      }
    });

    it("gives 409 RUN_TURN_OF_OTHER_RUNNER on a change to waiting, done or failed with another runner, and changes nothing", async () => {
      const { call, client, db } = await setup();
      for (const [issue, update] of [
        ["WT-1", { status: "waiting" }],
        ["WT-2", { status: "done" }],
        ["WT-3", { status: "failed", error: "x" }],
      ] as const) {
        const run = await claimedRun(client, issue);
        const before = await client.runs.get(run.id);
        const res = await call("PATCH", `/runs/${run.id}`, { ...update, worktree: "/w", runner: OTHER_RUNNER });
        expect(res).toEqual({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
        expect(await client.runs.get(run.id)).toEqual(before);
        expect(await turnRunnerOf(db, run.id)).toBe(RUNNER);
      }
    });

    // The heartbeat check of another runner interrupted the turn of RUNNER. The late end of that turn makes no
    // change: the run stays interrupted, and its runner-restarted wakeup stays pending.
    it("gives 409 RUN_TURN_OF_OTHER_RUNNER on a late end of a turn of an interrupted run, and changes nothing", async () => {
      const { call, client, db } = await setup();
      for (const [issue, update] of [
        ["WT-1", { status: "waiting" }],
        ["WT-2", { status: "done" }],
        ["WT-3", { status: "failed", error: "x" }],
      ] as const) {
        const run = await claimedRun(client, issue);
        await client.runs.interrupt(run.id, "No heartbeat.");
        const before = await client.runs.get(run.id);
        const res = await call("PATCH", `/runs/${run.id}`, { ...update, worktree: "/w", runner: RUNNER });
        expect(res).toEqual({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
        expect(await client.runs.get(run.id)).toEqual(before);
        expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === run.id)).toMatchObject([{ reason: "runner-restarted" }]);
        expect(await turnRunnerOf(db, run.id)).toBe(RUNNER);
      }
    });

    // OTHER_RUNNER resumed the run after the heartbeat check, and its turn ended. The late end of the turn of
    // RUNNER makes no change: the end of a turn keeps the runner of the turn.
    it("gives 409 RUN_TURN_OF_OTHER_RUNNER on a late end of a turn after the turn of another runner ended, and changes nothing", async () => {
      const { call, client, db } = await setup();
      for (const [issue, end, late] of [
        ["WT-1", { status: "waiting" }, { status: "done" }],
        ["WT-2", { status: "done" }, { status: "failed", error: "x" }],
        ["WT-3", { status: "failed", error: "y" }, { status: "waiting" }],
      ] as const) {
        const run = await claimedRun(client, issue);
        await client.runs.interrupt(run.id, "No heartbeat.");
        await client.runs.update(run.id, { status: "running", error: null, runner: OTHER_RUNNER });
        await client.runs.update(run.id, { ...end, runner: OTHER_RUNNER });
        expect(await turnRunnerOf(db, run.id)).toBe(OTHER_RUNNER);
        const before = await client.runs.get(run.id);
        const res = await call("PATCH", `/runs/${run.id}`, { ...late, worktree: "/w", runner: RUNNER });
        expect(res).toEqual({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
        expect(await client.runs.get(run.id)).toEqual(before);
      }
    });

    // The put back after a stop before the turn carries the runner too: a late put back of RUNNER does not end the
    // turn of OTHER_RUNNER.
    it("gives 409 RUN_TURN_OF_OTHER_RUNNER on a put back of another runner, and changes nothing", async () => {
      const { call, client } = await setup();
      const run = await claimedRun(client);
      await client.runs.interrupt(run.id, "No heartbeat.");
      await client.runs.update(run.id, { status: "running", error: null, runner: OTHER_RUNNER });
      const before = await client.runs.get(run.id);
      const res = await call("PATCH", `/runs/${run.id}`, { status: "waiting", error: null, runner: RUNNER });
      expect(res).toEqual({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
      expect(await client.runs.get(run.id)).toEqual(before);
    });

    // A client sends an end again after a lost response. The end kept the runner of the turn, so the retry passes.
    it("gives 200 on a retry of an end with the runner of the turn", async () => {
      const { client, db } = await setup();
      const waiting = await claimedRun(client, "WT-1");
      const first = await client.runs.update(waiting.id, { status: "waiting", runner: RUNNER });
      expect(await client.runs.update(waiting.id, { status: "waiting", runner: RUNNER })).toEqual(first);
      const done = await claimedRun(client, "WT-2");
      await client.runs.update(done.id, { status: "done", runner: RUNNER });
      expect(await client.runs.update(done.id, { status: "done", runner: RUNNER })).toMatchObject({ status: "done" });
      expect(await turnRunnerOf(db, done.id)).toBe(RUNNER);
    });

    it("clears the runner of the turn on a change to queued", async () => {
      const { client, db } = await setup();
      const run = await claimedRun(client);
      await client.runs.update(run.id, { status: "queued" });
      expect(await turnRunnerOf(db, run.id)).toBeNull();
    });

    // The user, the heartbeat check and the other callers send no runner.
    it("ends the turn on a change with no runner, whatever the runner of the turn", async () => {
      const { client } = await setup();
      const done = await claimedRun(client, "WT-1");
      expect(await client.runs.update(done.id, { status: "done" })).toMatchObject({ status: "done" });
      const waiting = await claimedRun(client, "WT-2");
      expect(await client.runs.update(waiting.id, { status: "waiting" })).toMatchObject({ status: "waiting" });
    });

    it("checks no runner on a run with no runner of its turn", async () => {
      const { client, db } = await setup();
      const interrupted = await agentRun(client, "WT-1");
      expect(await turnRunnerOf(db, interrupted.id)).toBeNull();
      expect(await client.runs.interrupt(interrupted.id, "The runner stopped.", { runner: OTHER_RUNNER })).toMatchObject({
        status: "interrupted",
      });
      for (const [issue, update] of [
        ["WT-2", { status: "waiting" }],
        ["WT-3", { status: "done" }],
        ["WT-4", { status: "failed", error: "x" }],
      ] as const) {
        const run = await agentRun(client, issue);
        expect(await client.runs.update(run.id, { ...update, runner: OTHER_RUNNER })).toMatchObject({ status: update.status });
      }
    });

    it("keeps the other checks of the interrupt before the runner check", async () => {
      const { call, client } = await setup();
      const run = await claimedRun(client);
      await client.runs.update(run.id, { status: "done", runner: RUNNER });
      const res = await call("POST", `/runs/${run.id}/interrupt`, { reason: "The runner stopped.", runner: OTHER_RUNNER });
      expect(res).toEqual({ status: 409, body: { error: "only a running run can be interrupted; the run is done" } });
    });
  });

  // Only a running run becomes waiting. A late change of a turn that another runner interrupted, or of a run that
  // ended, does not make the run active again. Then an answer starts no second turn. A waiting run stays waiting.
  describe("the change to waiting", () => {
    it("sets a running run waiting", async () => {
      const { client } = await setup();
      const run = await agentRun(client);
      expect((await client.runs.update(run.id, { status: "waiting" })).status).toBe("waiting");
    });

    it("gives 409 on an interrupted, failed or done run, and changes nothing", async () => {
      const { call, client } = await setup();
      const interrupted = await agentRun(client, "WT-1");
      await client.runs.interrupt(interrupted.id, "The runner stopped.");
      const failed = await agentRun(client, "WT-2");
      await client.runs.update(failed.id, { status: "failed", error: "Linear is down" });
      const done = await agentRun(client, "WT-3");
      await client.runs.update(done.id, { status: "done" });

      for (const [run, before] of [
        [interrupted, "interrupted"],
        [failed, "failed"],
        [done, "done"],
      ] as const) {
        const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "waiting", worktree: "/w" });
        expect(status).toBe(409);
        expect(body).toEqual({ error: RUN_IS_NOT_RUNNING });
        expect(await client.runs.get(run.id)).toMatchObject({ status: before, worktree: null });
      }
    });

    // The client sends the change again after a timeout, and the first change can be in the store.
    it("leaves a waiting run as it is for a change to waiting, with 200", async () => {
      const { call, client } = await setup();
      const run = await agentRun(client);
      const waiting = await client.runs.update(run.id, { status: "waiting" });

      const { status, body } = await call("PATCH", `/runs/${run.id}`, { status: "waiting", worktree: "/w" });
      expect(status).toBe(200);
      expect(body).toEqual(waiting);
      expect(await client.runs.get(run.id)).toEqual(waiting);
    });
  });
});

// Two requests that start a run at the same time: the second inserts its run after the check of the
// first, and before its write. A trigger plays the second request: it inserts a rival run just before
// the run with the prompt "race". The rival gets the id "rival", or the id of the run when rivalId is "NEW.id".
describe("the active run indexes", () => {
  async function race(rivalWatch: "same" | string, rivalId = "'rival'", rivalIssue = "NEW.issue") {
    // A fresh store: the trigger stays after the reset of the shared store.
    const ctx = await setup({ isolated: true });
    const watchId = rivalWatch === "same" ? "NEW.watch_id" : `'${rivalWatch}'`;
    await ctx.db.execute(
      sql.raw(`CREATE FUNCTION rival() RETURNS trigger AS $$ BEGIN
        INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at)
          VALUES (${rivalId}, ${watchId}, ${rivalIssue}, NEW.kind, 'rival', 'queued', NEW.created_at, NEW.updated_at, NEW.status_at);
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await ctx.db.execute(sql`CREATE TRIGGER rival BEFORE INSERT ON runs FOR EACH ROW WHEN (NEW.prompt = 'race') EXECUTE FUNCTION rival()`);
    return ctx;
  }

  it("give the 409 of the check for a second active run in a watch", async () => {
    // The rival has no issue, so it breaks only runs_active_watch_unique.
    const { call, client } = await race("same", "'rival'", "NULL");
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "race" })).toEqual({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
    });
  });

  it("give the 409 of the check for a second active run of an issue", async () => {
    const { call, client, db } = await race("w2");
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w2', NULL, 'WT', '2026-01-01T00:00:00.000Z')`);
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "race" })).toEqual({
      status: 409,
      body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
    });
  });

  // The rival is in another watch, has no issue, and has the id of the run. Thus the run breaks only runs_pkey.
  it("leave any other unique violation to the 500", async () => {
    const { call, client, db } = await race("w2", "NEW.id", "NULL");
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w2', NULL, 'WT', '2026-01-01T00:00:00.000Z')`);
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "race" })).toEqual({
        status: 500,
        body: { error: "internal error" },
      });
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ cause: expect.objectContaining({ code: "23505", constraint: "runs_pkey" }) }));
    } finally {
      error.mockRestore();
    }
  });
});

describe("chatBefore of a run", () => {
  const EARLIER = "push_branch failed: the gate found a secret.";

  it("is set by a change to running, kept by a change to another status, and cleared by a change to running without it", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    expect(run.chatBefore).toBeNull();
    await client.runs.update(run.id, { status: "failed", error: EARLIER });
    const before = { status: "failed", error: EARLIER } as const;
    const chat = await client.runs.update(run.id, { status: "running", error: null, chatBefore: before });
    expect(chat).toMatchObject({ status: "running", error: null, chatBefore: before });
    expect(await client.runs.get(run.id)).toMatchObject({ chatBefore: before });
    // Only a change to running sets it.
    const ended = await client.runs.update(run.id, { status: "failed", error: EARLIER, chatBefore: null });
    expect(ended.chatBefore).toEqual(before);
    await client.runs.update(run.id, { status: "done" });
    const next = await client.runs.update(run.id, { status: "running", error: null });
    expect(next.chatBefore).toBeNull();
  });

  it("stores the status done or waiting with a null error", async () => {
    const { client } = await setup();
    const run = await agentRun(client);
    for (const status of ["done", "waiting"] as const) {
      await client.runs.update(run.id, { status });
      const turn = await client.runs.update(run.id, { status: "running", error: null, chatBefore: { status, error: null } });
      expect(turn.chatBefore).toEqual({ status, error: null });
    }
  });
});
