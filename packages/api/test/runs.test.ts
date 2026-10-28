import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { questionInput, setup, startRun } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

describe("runs", () => {
  it("queues a run in a watch, with the issue of the watch", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    const first = await client.runs.list();
    await client.runs.update(first[0]!.id, { status: "done" });

    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "implementation" });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: watch.id,
      issue: "WT-1",
      kind: "implementation",
      prompt: "",
      status: "queued",
      worktree: null,
      branch: null,
      prUrl: null,
      baseSha: null,
      error: null,
      sdkSessionId: null,
      lastHeartbeatAt: null,
      claimedAt: null,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.updatedAt).toBe(body.createdAt);
  });

  it("returns 400 for an implementation run in a watch without an issue", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "done" });
    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "implementation" });
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "an implementation run needs a watch with an issue" });
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
    // A scoping run in the same watch is fine.
    expect((await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" })).issue).toBeNull();
  });

  it("queues a handoff run in a watch with an issue", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    await client.runs.update(run.id, { status: "done" });
    const handoff = await client.runs.create({ watchId: watch.id, kind: "handoff" });
    expect(handoff).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "handoff", status: "queued" });
  });

  it("returns 400 for a handoff run in a watch without an issue", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "done" });
    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "handoff" });
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "a handoff run needs a watch with an issue" });
    expect(body.issues.map((i: { path: string }) => i.path)).toEqual(["kind"]);
  });

  it("queues a merge run in a watch with an issue", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    await client.runs.update(run.id, { status: "done" });
    const merge = await client.runs.create({ watchId: watch.id, kind: "merge" });
    expect(merge).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "merge", status: "queued" });
  });

  it("keeps the base commit of a merge run that the runner queues, and lets the runner set it", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    await client.runs.update(run.id, { status: "done" });
    const queued = "a".repeat(40);
    const merge = await client.runs.create({ watchId: watch.id, kind: "merge", baseSha: queued });
    expect(merge.baseSha).toBe(queued);
    const fetched = "b".repeat(40);
    expect((await client.runs.update(merge.id, { baseSha: fetched })).baseSha).toBe(fetched);
    expect((await client.watches.get(watch.id)).runs.at(-1)?.baseSha).toBe(fetched);
  });

  it("returns 400 for a base commit on a run that is not a merge run, or one that is not a full hash", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    await client.runs.update(run.id, { status: "done" });
    const handoff = await call("POST", "/runs", { watchId: watch.id, kind: "handoff", baseSha: "a".repeat(40) });
    expect(handoff.status).toBe(400);
    expect(handoff.body.issues.map((i: { path: string }) => i.path)).toEqual(["baseSha"]);
    const short = await call("POST", "/runs", { watchId: watch.id, kind: "merge", baseSha: "abc1234" });
    expect(short.status).toBe(400);
  });

  it("returns 400 for a merge run in a watch without an issue", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "done" });
    const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "merge" });
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "a merge run needs a watch with an issue" });
  });

  it("refuses a handoff run while a run of the watch is queued, running, waiting or interrupted", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    const second = () => errorOf(client.runs.create({ watchId: watch.id, kind: "handoff" }));
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.claim();
    expect(await second()).toMatchObject({ status: 409 });
    await client.questions.create(questionInput(run.id));
    expect((await client.runs.get(run.id)).status).toBe("waiting");
    expect(await second()).toMatchObject({ status: 409 });
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await second()).toMatchObject({ status: 409 });
  });

  it("returns 400 for a run without a prompt in a watch without an issue", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ prompt: "Look into the logs" });
    await client.runs.update(run.id, { status: "done" });
    for (const prompt of [undefined, "   "]) {
      const { status, body } = await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt });
      expect(status).toBe(400);
      expect(body).toMatchObject({ error: "a run in a watch without an issue needs a prompt" });
      expect(body.issues).toEqual([{ path: "prompt", message: "a run in a watch without an issue needs a prompt" }]);
    }
    expect((await client.watches.get(watch.id)).runs).toHaveLength(1);
  });

  it("returns 409 for a run on a done watch", async () => {
    const { call, client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "implementation" }))).toMatchObject({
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

  it("lists newest first, filters by issue and gets one run", async () => {
    const { client } = await setup();
    const first = await startRun(client, "WT-1");
    const second = await startRun(client, "WT-2");
    expect((await client.runs.list()).map((r) => r.id)).toEqual([second.id, first.id]);
    expect((await client.runs.list({ issue: "WT-2" })).map((r) => r.id)).toEqual([second.id]);
    await client.runs.update(first.id, { status: "running" });
    expect((await client.runs.list({ status: "running" })).map((r) => r.id)).toEqual([first.id]);
    expect((await client.runs.list({ issue: "WT-2", status: "running" })).map((r) => r.id)).toEqual([]);
    expect(await client.runs.get(second.id)).toEqual(second);
  });

  it("returns 404 for an unknown run", async () => {
    const { client } = await setup();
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

    const queued = await errorOf(startRun(client, "WT-1"));
    expect(queued).toBeInstanceOf(ApiRequestError);
    expect(queued).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
    });

    await client.runs.claim();
    expect(await errorOf(startRun(client, "WT-1"))).toMatchObject({ status: 409 });
    // A run that waits for an answer is still active.
    await client.questions.create(questionInput(run.id));
    expect((await client.runs.get(run.id)).status).toBe("waiting");
    expect(await errorOf(startRun(client, "WT-1"))).toMatchObject({ status: 409 });
    // A run that the runner resumes after a restart is still active.
    await client.runs.update(run.id, { status: "running" });
    expect((await client.runs.interrupt(run.id, "The runner stopped.")).status).toBe("interrupted");
    expect(await errorOf(startRun(client, "WT-1"))).toMatchObject({
      status: 409,
      body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
    });
    expect((await startRun(client, "WT-2")).status).toBe("queued");

    await client.runs.update(run.id, { status: "failed", error: "worktree exists" });
    const retry = await client.runs.create({ watchId: run.watchId, kind: "implementation" });
    expect(retry.status).toBe("queued");

    // A failed run cannot go back to queued while the retry is queued.
    expect(await errorOf(client.runs.update(run.id, { status: "queued" }))).toMatchObject({
      status: 409,
    });
  });

  it("claims the oldest queued run and returns 204 when none is queued", async () => {
    const { call, client } = await setup();
    expect(await call("POST", "/runs/claim")).toEqual({ status: 204, body: null });
    expect(await client.runs.claim()).toBeNull();

    const first = await startRun(client, "WT-1");
    await startRun(client, "WT-2");
    const claimed = await client.runs.claim();
    expect(claimed).toMatchObject({ id: first.id, status: "running" });
    expect(claimed?.claimedAt).toBe(claimed?.updatedAt);
  });

  it("gives two claims at the same time different runs", async () => {
    const { client } = await setup();
    const a = await startRun(client, "WT-1");
    const b = await startRun(client, "WT-2");

    const claims = await Promise.all([client.runs.claim(), client.runs.claim(), client.runs.claim()]);
    const ids = claims.map((r) => r?.id ?? null);
    expect(ids.filter((id) => id !== null).sort()).toEqual([a.id, b.id].sort());
    expect(ids.filter((id) => id === null)).toHaveLength(1);
    expect((await client.runs.list()).every((r) => r.status === "running")).toBe(true);
  });

  // The API keeps no summary of a run. An update strips the key, as it strips each key that it does not know.
  it("drops a summary in an update and gives no summary", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const { status, body } = await call("PATCH", `/runs/${run.id}`, { summary: "Writing tests" });
    expect(status).toBe(200);
    expect(body.summary ?? null).toBeNull();
    expect(await client.runs.get(run.id)).not.toHaveProperty("summary");
  });

  it("updates the worktree, branch, SDK session ID, PR URL and status", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-1");
    await client.runs.claim();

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

  // The runner claims the run, then starts the agent with a first heartbeat. No other record is made.
  it("sets lastHeartbeatAt on a heartbeat, and only then", async () => {
    const { call, client } = await setup();
    const run = await startRun(client, "WT-1");
    const claimed = (await client.runs.claim())!;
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
    await client.runs.claim();
    await client.runs.update(run.id, { status: "failed", error: "Linear is down" });
    const again = await client.runs.update(run.id, { status: "running", error: null });
    expect(again).toMatchObject({ id: run.id, status: "running", error: null });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.list()).map((r) => [r.id, r.status])).toEqual([[run.id, "done"]]);
  });
});

// Two requests that start a run at the same time: the second inserts its run after the check of the
// first, and before its write. A trigger plays the second request: it inserts a rival run just before
// the run with the prompt "race". The rival gets the id "rival", or the id of the run when rivalId is "NEW.id".
describe("the active run indexes", () => {
  async function race(rivalWatch: "same" | string, rivalId = "'rival'") {
    const ctx = await setup();
    const watchId = rivalWatch === "same" ? "NEW.watch_id" : `'${rivalWatch}'`;
    await ctx.db.execute(
      sql.raw(`CREATE FUNCTION rival() RETURNS trigger AS $$ BEGIN
        INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at)
          VALUES (${rivalId}, ${watchId}, NEW.issue, NEW.kind, 'rival', 'queued', NEW.created_at, NEW.updated_at);
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await ctx.db.execute(sql`CREATE TRIGGER rival BEFORE INSERT ON runs FOR EACH ROW WHEN (NEW.prompt = 'race') EXECUTE FUNCTION rival()`);
    return ctx;
  }

  it("give the 409 of the check for a second active run in a watch", async () => {
    const { call, client } = await race("same");
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    await client.runs.update(run.id, { status: "done" });
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "race" })).toEqual({
      status: 409,
      body: { error: "the watch already has a queued, running, waiting or interrupted run" },
    });
  });

  it("give the 409 of the check for a second active run of an issue", async () => {
    const { call, client, db } = await race("w2");
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w2', NULL, '2026-01-01T00:00:00.000Z')`);
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    expect(await call("POST", "/runs", { watchId: watch.id, kind: "scoping", prompt: "race" })).toEqual({
      status: 409,
      body: { error: "issue WT-1 already has a queued, running, waiting or interrupted run" },
    });
  });

  // The rival is in a watch with no issue, and has the id of the run. Thus the run breaks only runs_pkey.
  it("leave any other unique violation to the 500", async () => {
    const { call, client, db } = await race("w2", "NEW.id");
    await db.execute(sql`INSERT INTO watches (id, issue, created_at) VALUES ('w2', NULL, '2026-01-01T00:00:00.000Z')`);
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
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
