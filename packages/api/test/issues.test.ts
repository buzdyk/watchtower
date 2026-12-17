import { afterEach, describe, expect, it, type RunnerTask, type RunnerTestCase, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { ISSUE_LEFT_TEAM } from "@watchtower/contract";
import { asc, eq } from "drizzle-orm";
import type { Store } from "../src/db/index.ts";
import { issueStatusSpans, sightingHints, sightings, watches } from "../src/db/schema.ts";
import { rowTeams } from "../src/row-team.ts";
import { issueInput, questionInput, setup, startRun } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

describe("issues", () => {
  // The pin has the testTimeout of the run, and it reads every test of the file, also a test
  // outside this describe.
  it("gives only the two tests that send 16400 relations a 60 s timeout", ({ task }) => {
    const tests = (t: RunnerTask): RunnerTestCase[] => (t.type === "suite" ? t.tasks.flatMap(tests) : t.type === "test" ? [t] : []);
    expect(tests(task.file).filter((t) => t.timeout !== task.timeout).map((t) => [t.name, t.timeout])).toEqual([
      ["stores more relations than Postgres accepts as parameters in one statement", 60_000],
      ["updates and deletes more relations than Postgres accepts as parameters in one statement", 60_000],
    ]);
  });

  it("gives the rows of the PUT with the keys of the rows of GET /issues", async () => {
    const { call } = await setup();
    await call("PUT", "/issues", [issueInput({ key: "WT-5" })]);
    const put = await call("PUT", "/issues", [
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    const get = await call("GET", "/issues");
    expect(put.status).toBe(200);
    expect(Object.keys(put.body[0]).sort()).toEqual(Object.keys(get.body[0]).sort());
    expect(put.body[0]).not.toHaveProperty("previousKeys");
    expect(put.body[0]).not.toHaveProperty("spansReadAt");
  });

  it("stores every issue, open or closed, and lists them by status", async () => {
    const { client } = await setup();
    const open = issueInput({ key: "WT-1" });
    const done = issueInput({
      key: "NS-2",
      team: "NS",
      status: "Done",
      parent: "NS-1",
      labels: ["api"],
      prs: [{ url: "https://github.com/buzdyk/watchtower/pull/4", title: "NS-2: Add the route" }],
      closedAt: "2026-10-02T00:00:00.000Z",
    });
    const duplicate = issueInput({ key: "WT-3", status: "Duplicate", closedAt: "2026-10-03T00:00:00.000Z" });

    const written = await client.issues.upsert([open, done, duplicate]);
    expect(written.map((i) => i.key)).toEqual(["WT-1", "NS-2", "WT-3"]);

    const all = await client.issues.list();
    expect(all).toHaveLength(3);
    const [stored] = await client.issues.list({ status: "Done" });
    // The API does not store the createdAt.
    const { createdAt: _createdAt, ...output } = done;
    expect(stored).toEqual({ ...output, syncedAt: expect.any(String), blockers: [] });
    expect((await client.issues.list({ status: "Duplicate" }))[0]?.closedAt).toBe("2026-10-03T00:00:00.000Z");
  });

  it("lists only the rows of the keys, in the order of the full list, with the status filter too", async () => {
    const { client, call } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", updatedAt: "2026-10-01T00:00:00.000Z" }),
      issueInput({ key: "WT-2", status: "Done", updatedAt: "2026-10-02T00:00:00.000Z" }),
      issueInput({ key: "WT-3", updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);
    const keys = (rows: { key: string }[]) => rows.map((i) => i.key);

    // A key with no row is not in the result.
    expect(keys(await client.issues.list({ keys: ["WT-1", "WT-9", "WT-3"] }))).toEqual(["WT-3", "WT-1"]);
    expect(keys(await client.issues.list({ keys: ["WT-1", "WT-2"], status: "Todo" }))).toEqual(["WT-1"]);
    expect(keys(await client.issues.list())).toEqual(["WT-3", "WT-2", "WT-1"]);
    expect(keys((await call("GET", "/issues?keys=WT-2")).body)).toEqual(["WT-2"]);
    for (const query of ["keys=", "keys=WT-1,", "keys=WT-1,nope"]) {
      expect((await call("GET", `/issues?${query}`)).status, query).toBe(400);
    }
  });

  it("writes an issue again when its updatedAt is newer", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput()]);
    const changed = issueInput({ description: "New text.", updatedAt: "2026-10-05T00:00:00.000Z" });

    expect(await client.issues.upsert([changed])).toHaveLength(1);
    const [stored] = await client.issues.list();
    expect(stored).toMatchObject({ description: "New text.", updatedAt: "2026-10-05T00:00:00.000Z" });
  });

  it("does not write an issue with the same or an older updatedAt", async () => {
    const { client } = await setup();
    const [first] = await client.issues.upsert([issueInput()]);

    const same = issueInput({ title: "Same time" });
    const older = issueInput({ title: "Older", updatedAt: "2026-09-01T00:00:00.000Z" });
    expect(await client.issues.upsert([same, older])).toEqual([]);
    expect(await client.issues.list()).toEqual([first]);
  });

  it("compares timestamps in time order whatever their format", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ updatedAt: "2026-10-01T00:00:00.500Z" })]);
    expect(await client.issues.upsert([issueInput({ updatedAt: "2026-10-01T00:00:00Z" })])).toEqual([]);
    const [stored] = await client.issues.upsert([issueInput({ updatedAt: "2026-10-01T00:00:01Z" })]);
    expect(stored?.updatedAt).toBe("2026-10-01T00:00:01.000Z");
  });

  it("replaces the row of an issue that moved to another team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" }), issueInput({ key: "WT-6", parent: "WT-5" })]);
    const moved = issueInput({
      key: "NS-12",
      team: "NS",
      previousKeys: ["WT-5"],
      updatedAt: "2026-10-02T00:00:00.000Z",
    });

    const [written] = await client.issues.upsert([moved]);
    expect(written).not.toHaveProperty("previousKeys");
    const rows = await client.issues.list({ status: "Todo" });
    expect(rows.map((i) => i.key)).toEqual(["NS-12", "WT-6"]);
    expect(rows.find((i) => i.key === "WT-6")?.parent).toBe("NS-12");
  });

  it("ends the open watch of a moved issue and stops its active run: the watch, its runs and questions keep the previous key", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const done = await startRun(client, "WT-5");
    await client.runs.update(done.id, { status: "done" });
    const ended = await client.watches.done(done.watchId!);
    const active = await startRun(client, "WT-5");
    await client.runs.update(active.id, { status: "running" });
    const question = await client.questions.create(questionInput(active.id));

    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    // The open watch ends. The done watch keeps its doneAt.
    expect(await client.watches.get(done.watchId!)).toMatchObject({ issue: "WT-5", team: "WT", doneAt: ended.doneAt });
    expect(await client.watches.get(active.watchId!)).toMatchObject({ issue: "WT-5", team: "WT", doneAt: expect.any(String) });
    // The active run stops as in POST /runs/:id/stop: the runner of the team gets its run-stopped wakeup.
    const stopped = await client.runs.get(active.id);
    expect(stopped).toMatchObject({ issue: "WT-5", status: "failed", error: ISSUE_LEFT_TEAM, stoppedAt: expect.any(String) });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "run-stopped", runId: active.id, refId: active.id }),
    ]);
    expect((await client.runs.get(done.id)).issue).toBe("WT-5");
    expect(await client.questions.list({ issue: "WT-5" })).toEqual([expect.objectContaining({ id: question.id })]);
    expect(await client.watches.list({ issue: "NS-12" })).toEqual([]);
    expect(await client.runs.list({ issue: "NS-12" })).toEqual([]);
    expect(await client.questions.list({ issue: "NS-12" })).toEqual([]);
  });

  it("ends the open watch of a moved issue with a queued run: the run stops and the claim skips it", async () => {
    const { client } = await setup();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    const queued = await startRun(client, "WT-5");
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    expect(await client.runs.get(queued.id)).toMatchObject({ status: "failed", error: ISSUE_LEFT_TEAM, stoppedAt: expect.any(String) });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    // The new team starts a new watch on the new key.
    const { watch } = await client.watches.create({ issue: "NS-12" }, { team: "NS" });
    expect(watch).toMatchObject({ issue: "NS-12", team: "NS", doneAt: null });
  });

  it("ends the open watch of the previous key and keeps the open watch of the new key, each with its queued run", async () => {
    const { client } = await setup();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const old = await startRun(client, "WT-5");
    const current = await startRun(client, "NS-12");

    const written = await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    expect(written.map((i) => i.key)).toEqual(["NS-12"]);
    expect(await client.runs.get(old.id)).toMatchObject({ status: "failed", error: ISSUE_LEFT_TEAM, stoppedAt: expect.any(String) });
    expect(await client.runs.get(current.id)).toMatchObject({ status: "queued", stoppedAt: null });
    expect(await client.watches.get(old.watchId!)).toMatchObject({ doneAt: expect.any(String) });
    expect(await client.watches.get(current.watchId!)).toMatchObject({ doneAt: null });
    expect((await client.runs.list({ issue: "NS-12" })).map((r) => r.id)).toEqual([current.id]);
    expect((await client.runs.list({ issue: "WT-5" })).map((r) => r.id)).toEqual([old.id]);
    expect((await client.watches.list({ issue: "NS-12" })).map((w) => w.id)).toEqual([current.watchId]);
    expect((await client.watches.list({ issue: "WT-5" })).map((w) => w.id)).toEqual([old.watchId]);
  });

  it("keeps the ended watch done when the issue comes back to its first team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const first = await startRun(client, "WT-5");
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    const ended = await client.watches.get(first.watchId!);
    expect(ended.doneAt).not.toBeNull();

    await client.issues.upsert([
      issueInput({ key: "WT-5", previousKeys: ["WT-5", "NS-12"], updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);
    expect(await client.watches.get(first.watchId!)).toMatchObject({ issue: "WT-5", doneAt: ended.doneAt });
    // The user starts a new watch.
    const { watch } = await client.watches.create({ issue: "WT-5" }, { team: "WT" });
    expect(watch).toMatchObject({ issue: "WT-5", team: "WT", doneAt: null });
    expect((await client.watches.list({ issue: "WT-5" })).map((w) => w.id)).toEqual([watch.id, first.watchId]);
  });

  it("gives 409 for the reopen of a watch whose issue left its team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const run = await startRun(client, "WT-5");
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    const ended = await client.watches.get(run.watchId!);

    expect(await errorOf(client.watches.reopen(run.watchId!))).toMatchObject({
      status: 409,
      body: { error: "issue WT-5 left its team: it has another key now" },
    });
    expect((await client.watches.get(run.watchId!)).doneAt).toBe(ended.doneAt);
    expect(await errorOf(client.runs.create({ watchId: run.watchId!, kind: "scoping" }))).toMatchObject({ status: 409 });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
  });

  it("reopens the watch of a removed key: the issue did not move to another team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const run = await startRun(client, "WT-5");
    await client.issues.remove(["WT-5"], { team: "WT" });
    expect((await client.watches.get(run.watchId!)).doneAt).not.toBeNull();

    expect((await client.watches.reopen(run.watchId!)).doneAt).toBeNull();
  });

  it("reopens the watch of an issue that moved back to its team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const run = await startRun(client, "WT-5");
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    await client.issues.upsert([
      issueInput({ key: "WT-5", previousKeys: ["WT-5", "NS-12"], updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);

    expect((await client.watches.reopen(run.watchId!)).doneAt).toBeNull();
  });

  it("keeps the watch of an issue that left its team done on a question of its run", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const run = await startRun(client, "WT-5");
    await client.runs.update(run.id, { status: "done" });
    await client.issues.upsert([
      issueInput({ key: "NS-12", team: "NS", previousKeys: ["WT-5"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    const ended = await client.watches.get(run.watchId!);
    expect(ended.doneAt).not.toBeNull();

    const question = await client.questions.create(questionInput(run.id));
    expect(question).toMatchObject({ status: "open", issue: "WT-5", watchId: run.watchId });
    expect((await client.watches.get(run.watchId!)).doneAt).toBe(ended.doneAt);
  });

  it("ends the open watch of a removed key and stops its active run, also when the store has no row of the key", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const synced = await startRun(client, "WT-5");
    await client.runs.update(synced.id, { status: "running" });
    const unsynced = await startRun(client, "WT-6");
    const other = await startRun(client, "WT-7");

    expect(await client.issues.remove(["WT-5", "WT-6"], { team: "WT" })).toEqual(["WT-5"]);
    for (const run of [synced, unsynced]) {
      expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: expect.any(String) });
      expect(await client.runs.get(run.id)).toMatchObject({ status: "failed", error: ISSUE_LEFT_TEAM, stoppedAt: expect.any(String) });
    }
    expect(await client.watches.get(other.watchId!)).toMatchObject({ doneAt: null });
    expect(await client.runs.get(other.id)).toMatchObject({ status: "queued", stoppedAt: null });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => [w.reason, w.runId]).sort()).toEqual(
      [
        ["run-stopped", synced.id],
        ["run-stopped", unsynced.id],
      ].sort(),
    );
  });

  it("drops the waiting checks of the ended watch of a removed key when the watch has no PR, as Mark done does", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-4");
    await client.runs.update(run.id, { status: "running" });
    const recorded = await client.checks.record({ runId: run.id, title: "The Asks page lists the asks", body: "GET /asks gives 200." });
    await client.issues.remove(["WT-4"], { team: "WT" });
    expect(await client.watches.checks(run.watchId!)).toEqual([
      expect.objectContaining({
        id: recorded.id,
        status: "dropped",
        resultBody: "The watch closed with no PR, so no release brings it.",
        doneAt: expect.any(String),
      }),
    ]);
  });

  it("closes the waits of the ended watch of a removed key, so the runner resumes no run of the done watch", async () => {
    const { client } = await setup();
    const run = await startRun(client, "WT-4");
    await client.runs.update(run.id, { status: "done", sdkSessionId: "sdk-1" });
    await client.watches.addMessage(run.watchId!, { text: "One more thing." });
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => [w.reason, w.runId])).toEqual([["chat-reply", run.id]]);
    await client.issues.remove(["WT-4"], { team: "WT" });
    expect(await client.watches.get(run.watchId!)).toMatchObject({ doneAt: expect.any(String) });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("keeps the row of an issue that moved back to its team when it did not change", async () => {
    const { client } = await setup();
    const [first] = await client.issues.upsert([issueInput({ key: "WT-5" })]);
    const back = issueInput({ key: "WT-5", title: "Same time", previousKeys: ["WT-5", "NS-12"] });

    expect(await client.issues.upsert([back])).toEqual([]);
    expect(await client.issues.list()).toEqual([first]);
  });

  it("gives no cursor when no issue is stored", async () => {
    const { client } = await setup();
    expect(await client.issues.cursor({ team: "WT" })).toEqual({ at: null, keys: [], noSpans: [], project: null, rescoping: false, linearTeam: null });
  });

  it("gives the highest stored updatedAt as the cursor, with the keys of the issues at it", async () => {
    const { client } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", updatedAt: "2026-10-01T00:00:00.000Z" }),
      issueInput({ key: "WT-9", updatedAt: "2026-10-05T00:00:00Z" }),
      issueInput({ key: "NS-2", team: "NS", updatedAt: "2026-10-05T00:00:00.000Z" }),
      issueInput({ key: "WT-3", updatedAt: "2026-10-04T23:59:59.999Z" }),
    ]);
    expect(await client.issues.cursor({ team: "WT" })).toEqual({
      at: "2026-10-05T00:00:00.000Z",
      keys: ["WT-9"],
      noSpans: ["WT-9", "WT-3", "WT-1"],
      project: null,
      rescoping: false,
      linearTeam: null,
    });
  });

  it("gives no time of the last successful sync before the first one", async () => {
    const { client } = await setup();
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual({ lastSyncAt: null });
  });

  it("stores the time of the last successful sync with its own clock, and replaces it on the next", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    const first = { lastSyncAt: "2026-10-24T10:00:00.000Z" };
    vi.setSystemTime(first.lastSyncAt);
    expect(await client.issues.synced({ team: "WT" })).toEqual(first);
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual(first);

    const second = { lastSyncAt: "2026-10-24T11:00:00.000Z" };
    vi.setSystemTime(second.lastSyncAt);
    expect(await client.issues.synced({ team: "WT" })).toEqual(second);
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual(second);
  });

  // The sync stores the Linear project that it read, and the cursor of the team gives it.
  it("stores the project of each successful sync of the team, and the cursor of the team gives it", async () => {
    const { client, call } = await setup();
    const project = "8b3f6a7e-1c2d-4e5f-9a0b-1c2d3e4f5a6b";
    expect((await client.issues.cursor({ team: "WT" })).project).toBeNull();
    await client.issues.synced({ team: "WT", project });
    expect((await client.issues.cursor({ team: "WT" })).project).toBe(project);
    expect((await client.issues.cursor({ team: "NS" })).project).toBeNull();
    // A sync of the whole team stores null, also with no body.
    await client.issues.synced({ team: "WT", project: null });
    expect((await client.issues.cursor({ team: "WT" })).project).toBeNull();
    await client.issues.synced({ team: "WT", project });
    expect((await call("POST", "/issues/sync?team=WT")).status).toBe(200);
    expect((await client.issues.cursor({ team: "WT" })).project).toBeNull();
    expect((await call("POST", "/issues/sync?team=WT", { project: 7 })).status).toBe(400);
  });

  // A sync of a new scope marks the sync status before its first remove or write, and the next sync with no error clears
  // the mark. The mark does not move the time of the last sync with no error.
  it("marks a sync of a new scope of the team until the next successful sync, and keeps the time and the project of the last one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    const project = "8b3f6a7e-1c2d-4e5f-9a0b-1c2d3e4f5a6b";
    // With no row: the mark gives no time and the whole team.
    vi.setSystemTime("2026-10-24T09:00:00.000Z");
    expect(await client.issues.rescoping({ team: "WT" })).toBeUndefined();
    expect(await client.issues.cursor({ team: "WT" })).toMatchObject({ project: null, rescoping: true });
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual({ lastSyncAt: null });
    expect((await client.issues.cursor({ team: "NS" })).rescoping).toBe(false);

    const synced = { lastSyncAt: "2026-10-24T10:00:00.000Z" };
    vi.setSystemTime(synced.lastSyncAt);
    await client.issues.synced({ team: "WT", project });
    expect(await client.issues.cursor({ team: "WT" })).toMatchObject({ project, rescoping: false });

    vi.setSystemTime("2026-10-24T11:00:00.000Z");
    await client.issues.rescoping({ team: "WT" });
    expect(await client.issues.cursor({ team: "WT" })).toMatchObject({ project, rescoping: true });
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual(synced);

    vi.setSystemTime("2026-10-24T12:00:00.000Z");
    await client.issues.synced({ team: "WT" });
    expect(await client.issues.cursor({ team: "WT" })).toMatchObject({ project: null, rescoping: false, linearTeam: null });
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual({ lastSyncAt: "2026-10-24T12:00:00.000Z" });
  });

  it("gives one synced issue by its key", async () => {
    const { client } = await setup();
    const [stored] = await client.issues.upsert([issueInput({ key: "WT-7", title: "The header" })]);
    expect(await client.issues.get("WT-7")).toEqual(stored);
  });

  // Postgres does not store U+0000 in text. The runner syncs the description of Linear as it is.
  it("stores an issue whose description has a NUL character", async () => {
    const { call, client } = await setup();
    const res = await call("PUT", "/issues", [issueInput({ key: "WT-1", description: "a\u0000b" })]);
    expect(res.status).toBe(200);
    expect((await client.issues.get("WT-1")).description).toBe("ab");
  });

  // jsonb refuses a lone surrogate, for example the half of an emoji that a cut string keeps.
  it("stores an issue whose label has a lone surrogate, with U+FFFD in its place", async () => {
    const { call, client } = await setup();
    const body = JSON.stringify([issueInput({ key: "WT-1", labels: ["bug"] })]).replace('"bug"', '"bug\\ud83d"');
    const res = await call("PUT", "/issues", body);
    expect(res.status).toBe(200);
    expect((await client.issues.get("WT-1")).labels).toEqual(["bug�"]);
  });

  it("keeps the title of an issue when the body also has a key with a NUL character in it", async () => {
    const { call, client } = await setup();
    const body = JSON.stringify([issueInput({ key: "WT-1", title: "Real" })]).replace('"title":"Real"', '"title":"Real","ti\\u0000tle":"Other"');
    expect((await call("PUT", "/issues", body)).status).toBe(200);
    expect((await client.issues.get("WT-1")).title).toBe("Real");
  });

  it("sends only the key, the title and the team of each synced issue, in the order of the list", async () => {
    const { call, client } = await setup();
    expect(await call("GET", "/issues/titles")).toEqual({ status: 200, body: [] });
    await client.issues.upsert([
      issueInput({ key: "WT-1", title: "First", description: "Long text.", labels: ["api"], updatedAt: "2026-10-01T00:00:00.000Z" }),
      issueInput({ key: "WT-2", title: "Second", updatedAt: "2026-10-03T00:00:00.000Z" }),
      issueInput({ key: "NS-3", team: "NS", title: "Third", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ]);
    const { status, body } = await call("GET", "/issues/titles");
    expect(status).toBe(200);
    expect(body).toEqual([
      { key: "WT-2", title: "Second", team: "WT" },
      { key: "NS-3", title: "Third", team: "NS" },
      { key: "WT-1", title: "First", team: "WT" },
    ]);
    expect(body.map((t: { key: string }) => t.key)).toEqual((await client.issues.list()).map((i) => i.key));
    expect(await client.issues.titles()).toEqual(body);
    // The /titles route does not take the place of /:key.
    expect((await client.issues.get("WT-1")).title).toBe("First");
  });

  it("breaks a tie of updatedAt by the key, as GET /issues does", async () => {
    const { call, client } = await setup();
    const at = "2026-10-01T00:00:00.000Z";
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: at }), issueInput({ key: "WT-2", updatedAt: at })]);
    const { body } = await call("GET", "/issues/titles");
    expect(body.map((t: { key: string }) => t.key)).toEqual(["WT-2", "WT-1"]);
    expect(body.map((t: { key: string }) => t.key)).toEqual((await client.issues.list()).map((i) => i.key));
  });

  it("answers 404 for a key with no row, and 400 for a key that is not valid", async () => {
    const { call } = await setup();
    expect(await call("GET", "/issues/WT-404")).toEqual({ status: 404, body: { error: "issue not found" } });
    expect((await call("GET", "/issues/not-a-key")).status).toBe(400);
  });

  it("sends the blockers of an issue by key, with a blocker of any team and its title, and replaces them all on each set", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-2" })]);
    const open = { key: "WT-2", status: "In Progress", closedAt: null };
    const done = { key: "NS-9", status: "Done", closedAt: "2026-10-02T00:00:00Z" };
    const other = { key: "OPS-3", status: "Canceled", closedAt: "2026-10-03T00:00:00.000Z" };

    const stored = await client.issues.setBlockers([
      { issue: "WT-1", blocker: open },
      { issue: "WT-1", blocker: other },
      { issue: "WT-1", blocker: done },
      // The same relation twice is stored once.
      { issue: "WT-1", blocker: open },
    ], { team: "WT" });
    const doneIso = { ...done, closedAt: "2026-10-02T00:00:00.000Z" };
    expect(stored).toEqual([
      { issue: "WT-1", blocker: doneIso },
      { issue: "WT-1", blocker: other },
      { issue: "WT-1", blocker: open },
    ]);
    // A blocker in the store has its title. A blocker that the store has no row for has a null title.
    const read = [
      { ...doneIso, title: null },
      { ...other, title: null },
      { ...open, title: "Sync the issues" },
    ];
    expect((await client.issues.get("WT-1")).blockers).toEqual(read);
    expect((await client.issues.get("WT-2")).blockers).toEqual([]);
    expect((await client.issues.list()).find((i) => i.key === "WT-1")?.blockers).toEqual(read);

    // A removed relation goes.
    await client.issues.setBlockers([{ issue: "WT-2", blocker: { ...open, key: "WT-1" } }], { team: "WT" });
    expect((await client.issues.get("WT-1")).blockers).toEqual([]);
    const wt1 = { ...open, key: "WT-1", title: "Sync the issues" };
    expect((await client.issues.get("WT-2")).blockers).toEqual([wt1]);
    // A written issue comes back with its blockers.
    const [written] = await client.issues.upsert([issueInput({ key: "WT-2", updatedAt: "2026-10-09T00:00:00.000Z" })]);
    expect(written?.blockers).toEqual([wt1]);
  });

  // A row has 4 parameters: 16400 rows have 65600, more than the 65535 of Postgres.
  // 16400 rows: past the 15 s default under heavy load.
  it("stores more relations than Postgres accepts as parameters in one statement", { timeout: 60_000 }, async () => {
    const { client, call } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const input = Array.from({ length: 16400 }, (_, i) => ({
      issue: "WT-1",
      blocker: { key: `NS-${i + 1}`, status: "Todo", closedAt: null },
    }));

    const res = await call("PUT", "/issues/blockers?team=WT", input);

    expect(res.status).toBe(200);
    expect((await client.issues.get("WT-1")).blockers).toEqual(input.map((r) => ({ ...r.blocker, title: null })));
  });

  // An update has 4 parameters for each row: 16400 changed rows are more than one statement accepts.
  // Two sets of 16400 rows and one empty set: past the 15 s default under heavy load.
  it("updates and deletes more relations than Postgres accepts as parameters in one statement", { timeout: 60_000 }, async () => {
    const { client, call } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const input = (status: string) =>
      Array.from({ length: 16400 }, (_, i) => ({ issue: "WT-1", blocker: { key: `NS-${i + 1}`, status, closedAt: null } }));
    expect((await call("PUT", "/issues/blockers?team=WT", input("Todo"))).status).toBe(200);

    const res = await call("PUT", "/issues/blockers?team=WT", input("Done"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual(input("Done"));
    expect(await client.issues.setBlockers([], { team: "WT" })).toEqual([]);
  });

  it("sorts the blockers by team, then by number", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-10" }), issueInput({ key: "WT-9" })]);
    const blocker = (key: string) => ({ key, status: "Todo", closedAt: null });

    const stored = await client.issues.setBlockers([
      { issue: "WT-10", blocker: blocker("WT-2") },
      { issue: "WT-1", blocker: blocker("WT-11") },
      { issue: "WT-1", blocker: blocker("WT-2") },
      { issue: "WT-9", blocker: blocker("WT-2") },
    ], { team: "WT" });

    expect(stored.map((r) => [r.issue, r.blocker.key])).toEqual([
      ["WT-1", "WT-2"],
      ["WT-1", "WT-11"],
      ["WT-9", "WT-2"],
      ["WT-10", "WT-2"],
    ]);
    expect((await client.issues.get("WT-1")).blockers.map((b) => b.key)).toEqual(["WT-2", "WT-11"]);
  });

  it("sorts a blocker with a number larger than a 32-bit integer", async () => {
    const { client, call } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const blocker = (key: string) => ({ key, status: "Todo", closedAt: null });

    const res = await call("PUT", "/issues/blockers?team=WT", [
      { issue: "WT-1", blocker: blocker("WT-99999999999") },
      { issue: "WT-1", blocker: blocker("WT-2") },
    ]);

    expect(res.status).toBe(200);
    expect(res.body.map((r: { blocker: { key: string } }) => r.blocker.key)).toEqual(["WT-2", "WT-99999999999"]);
    const list = await call("GET", "/issues");
    expect(list.status).toBe(200);
    expect(list.body.find((i: { key: string }) => i.key === "WT-1").blockers.map((b: { key: string }) => b.key)).toEqual([
      "WT-2",
      "WT-99999999999",
    ]);
  });

  it("sorts a blocker with a digit in the team key by team, then by number", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const blocker = (key: string) => ({ key, status: "Todo", closedAt: null });

    const stored = await client.issues.setBlockers([
      { issue: "WT-1", blocker: blocker("AB2-11") },
      { issue: "WT-1", blocker: blocker("WT-2") },
      { issue: "WT-1", blocker: blocker("AB2-3") },
      { issue: "WT-1", blocker: blocker("AB-5") },
    ], { team: "WT" });

    const sorted = ["AB-5", "AB2-3", "AB2-11", "WT-2"];
    expect(stored.map((r) => r.blocker.key)).toEqual(sorted);
    expect((await client.issues.get("WT-1")).blockers.map((b) => b.key)).toEqual(sorted);
  });

  it("rejects a relation with a key that is not valid", async () => {
    const { call } = await setup();
    const blocker = { key: "AB2-3", status: "Todo", closedAt: null };
    for (const body of [
      [{ issue: "WT-1", blocker: { ...blocker, key: "2B-3" } }],
      [{ issue: "WT-1", blocker: { ...blocker, key: "ab-3" } }],
      [{ issue: "2B-3", blocker }],
    ]) {
      expect((await call("PUT", "/issues/blockers?team=WT", body)).status).toBe(400);
    }
  });

  it("stores an issue of a team whose key has a digit", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "AB2-3", team: "AB2", updatedAt: "2026-10-05T00:00:00.000Z" })]);
    expect(await client.issues.get("AB2-3")).toMatchObject({ key: "AB2-3", team: "AB2" });
    expect(await client.issues.cursor({ team: "AB2" })).toEqual({ at: "2026-10-05T00:00:00.000Z", keys: ["AB2-3"], noSpans: ["AB2-3"], project: null, rescoping: false, linearTeam: null });
  });

  it("rejects an issue whose team is not a team key", async () => {
    const { call } = await setup();
    const res = await call("PUT", "/issues", [{ ...issueInput(), key: "XX-1", team: "xx" }]);
    expect(res.status).toBe(400);
  });
});

describe("the issues of a team", () => {
  const blocker = { status: "Todo", closedAt: null };

  it("gives the cursor of the issues of the team only", async () => {
    const { client } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", updatedAt: "2026-10-05T00:00:00.000Z" }),
      issueInput({ key: "NS-2", team: "NS", updatedAt: "2026-10-03T00:00:00.000Z" }),
      issueInput({ key: "NS-3", team: "NS", updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);

    expect(await client.issues.cursor({ team: "NS" })).toEqual({
      at: "2026-10-03T00:00:00.000Z",
      keys: ["NS-2", "NS-3"],
      noSpans: ["NS-3", "NS-2"],
      project: null,
      rescoping: false,
      linearTeam: null,
    });
    expect(await client.issues.cursor({ team: "WT" })).toEqual({
      at: "2026-10-05T00:00:00.000Z",
      keys: ["WT-1"],
      noSpans: ["WT-1"],
      project: null,
      rescoping: false,
      linearTeam: null,
    });
    expect(await client.issues.cursor({ team: "OPS" })).toEqual({ at: null, keys: [], noSpans: [], project: null, rescoping: false, linearTeam: null });
  });

  // A runner of a second team must not act as WT, so each route of one team gives 400 with no team.
  it("gives 400 for the cursor, the blockers and the sync status with no team", async () => {
    const { call } = await setup();
    expect((await call("GET", "/issues/cursor")).status).toBe(400);
    expect((await call("PUT", "/issues/blockers", [])).status).toBe(400);
    expect((await call("POST", "/issues/sync")).status).toBe(400);
    expect((await call("GET", "/issues/sync")).status).toBe(400);
  });

  it("keeps one time of the last successful sync for each team", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    vi.setSystemTime("2026-10-24T10:00:00.000Z");
    await client.issues.synced({ team: "NS" });
    vi.setSystemTime("2026-10-24T11:00:00.000Z");
    await client.issues.synced({ team: "WT" });

    expect(await client.issues.syncStatus({ team: "NS" })).toEqual({ lastSyncAt: "2026-10-24T10:00:00.000Z" });
    expect(await client.issues.syncStatus({ team: "WT" })).toEqual({ lastSyncAt: "2026-10-24T11:00:00.000Z" });
    expect(await client.issues.syncStatus({ team: "OPS" })).toEqual({ lastSyncAt: null });
  });

  it("replaces only the relations whose blocked issue has a row of the team", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "NS-2", team: "NS" }), issueInput({ key: "NS-3", team: "NS" })]);
    await client.issues.setBlockers(
      [
        { issue: "WT-1", blocker: { ...blocker, key: "NS-1" } },
        { issue: "NS-2", blocker: { ...blocker, key: "WT-1" } },
      ],
      { team: "WT" },
    );

    // The set of NS keeps the relation of WT-1, and replaces the relation of NS-2.
    expect(await client.issues.setBlockers([{ issue: "NS-3", blocker: { ...blocker, key: "WT-1" } }], { team: "NS" })).toEqual([
      { issue: "NS-3", blocker: { ...blocker, key: "WT-1" } },
      { issue: "WT-1", blocker: { ...blocker, key: "NS-1" } },
    ]);
    // An empty set of WT removes only the relation of WT-1.
    expect(await client.issues.setBlockers([], { team: "WT" })).toEqual([{ issue: "NS-3", blocker: { ...blocker, key: "WT-1" } }]);
  });

  it("removes a relation of NS on a set of NS that does not send it, and keeps it on a set of WT", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "NS-2", team: "NS" })]);
    const ns = { issue: "NS-2", blocker: { ...blocker, key: "WT-1" } };
    await client.issues.setBlockers([ns], { team: "WT" });
    expect(await client.issues.setBlockers([], { team: "WT" })).toEqual([ns]);
    expect(await client.issues.setBlockers([], { team: "NS" })).toEqual([]);
    expect((await client.issues.get("NS-2")).blockers).toEqual([]);
  });

  it("writes a relation of the input to an issue of another team, and updates it", async () => {
    const { client } = await setup();
    await client.issues.setBlockers([{ issue: "NS-2", blocker: { ...blocker, key: "WT-1" } }], { team: "WT" });
    const done = { status: "Done", closedAt: "2026-10-02T00:00:00.000Z" };

    expect(await client.issues.setBlockers([{ issue: "NS-2", blocker: { ...done, key: "WT-1" } }], { team: "WT" })).toEqual([
      { issue: "NS-2", blocker: { ...done, key: "WT-1" } },
    ]);
  });

  it("answers 400 for a team that is not a team key", async () => {
    const { call } = await setup();
    for (const team of ["wt", "1W", "W-T", ""]) {
      const q = `team=${encodeURIComponent(team)}`;
      expect((await call("GET", `/issues/cursor?${q}`)).status).toBe(400);
      expect((await call("POST", `/issues/sync?${q}`)).status).toBe(400);
      expect((await call("GET", `/issues/sync?${q}`)).status).toBe(400);
      expect((await call("PUT", `/issues/blockers?${q}`, [])).status).toBe(400);
    }
  });
});

describe("POST /issues/remove", () => {
  const at = "2026-10-24T10:00:00.000Z";

  // A sighting of the issue, with one hint.
  async function sighting(db: Awaited<ReturnType<typeof setup>>["db"], issue: string, status: "open" | "dismissed") {
    const id = randomUUID();
    await db.insert(sightings).values({ id, issue, team: issue.split("-")[0]!, status, message: null, watchId: null, createdAt: at, decidedAt: status === "open" ? null : at });
    await db
      .insert(sightingHints)
      .values({ id: randomUUID(), sightingId: id, forUpdatedAt: at, model: "haiku", pDev: 0.5, answer: "dev", createdAt: at });
    return id;
  }

  // The PUT of the new key of a moved issue changes the parent of the children (ADR 0033).
  it("deletes the rows of the keys of the team, skips a row of another team, keeps the parent of their children, and returns the deleted keys", async () => {
    const { client } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-5" }),
      issueInput({ key: "WT-6", parent: "WT-5" }),
      issueInput({ key: "NS-2", team: "NS" }),
      issueInput({ key: "WT-7", parent: "WT-9" }),
    ]);

    expect(await client.issues.remove(["WT-5", "NS-2", "WT-8"], { team: "WT" })).toEqual(["WT-5"]);
    const rows = await client.issues.list();
    expect(rows.map((i) => [i.key, i.parent]).sort()).toEqual([
      ["NS-2", null],
      ["WT-6", "WT-5"],
      ["WT-7", "WT-9"],
    ]);
  });

  it("changes nothing for a key with no row", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-6", parent: "WT-5" })]);
    await sighting(db, "WT-5", "open");

    expect(await client.issues.remove(["WT-5"], { team: "WT" })).toEqual([]);
    expect((await client.issues.get("WT-6")).parent).toBe("WT-5");
    expect(await db.select().from(sightings)).toHaveLength(1);
  });

  it("deletes the open sightings of the removed keys with their hints, and keeps their decided sightings, watches, runs and questions", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-5" }), issueInput({ key: "WT-6" })]);
    await sighting(db, "WT-6", "open");
    const decided = await sighting(db, "WT-5", "dismissed");
    const run = await startRun(client, "WT-5");
    await client.questions.create(questionInput(run.id));

    expect(await client.issues.remove(["WT-5", "WT-6"], { team: "WT" })).toEqual(["WT-5", "WT-6"]);
    expect((await db.select().from(sightings)).map((s) => s.id)).toEqual([decided]);
    expect((await db.select().from(sightingHints)).map((h) => h.sightingId)).toEqual([decided]);
    expect((await client.watches.list({ issue: "WT-5" })).map((w) => w.id)).toEqual([run.watchId]);
    expect((await client.runs.list({ issue: "WT-5" })).map((r) => r.id)).toEqual([run.id]);
    expect(await client.questions.list({ issue: "WT-5" })).toHaveLength(1);
  });

  it("answers 200 and no keys for an empty body, and 400 for a key that is not valid or no team", async () => {
    const { call } = await setup();
    expect(await call("POST", "/issues/remove?team=WT", [])).toEqual({ status: 200, body: [] });
    expect((await call("POST", "/issues/remove?team=WT", ["nope"])).status).toBe(400);
    expect((await call("POST", "/issues/remove", ["WT-1"])).status).toBe(400);
  });
});

describe("the status spans of an issue", () => {
  const todo = { status: "Todo", startedAt: "2026-10-01T00:00:00.000Z", endedAt: "2026-10-02T00:00:00.000Z" };
  const doing = { status: "In Progress", startedAt: "2026-10-02T00:00:00.000Z", endedAt: null };

  // The stored spans of each key, oldest first.
  async function spansOf(db: Store) {
    const rows = await db.select().from(issueStatusSpans).orderBy(asc(issueStatusSpans.issue), asc(issueStatusSpans.n));
    const byIssue: Record<string, { status: string | null; startedAt: string; endedAt: string | null }[]> = {};
    for (const { issue, status, startedAt, endedAt } of rows) (byIssue[issue] ??= []).push({ status, startedAt, endedAt });
    return byIssue;
  }

  it("stores one span with a null endedAt for an issue with one status since its creation", async () => {
    const { client, db } = await setup();
    const span = { status: "Todo", startedAt: "2026-10-01T00:00:00Z", endedAt: null };
    await client.issues.upsert([issueInput({ key: "WT-1", statusSpans: [span] })]);
    expect(await spansOf(db)).toEqual({ "WT-1": [{ ...span, startedAt: "2026-10-01T00:00:00.000Z" }] });
  });

  it("replaces the stored spans of a changed issue, and leaves the spans of the other issues", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", statusSpans: [{ ...todo, endedAt: null }] }),
      issueInput({ key: "WT-2", statusSpans: [{ ...todo, endedAt: null }] }),
    ]);
    await client.issues.upsert([
      issueInput({ key: "WT-1", status: "In Progress", updatedAt: "2026-10-02T00:00:00.000Z", statusSpans: [todo, doing] }),
    ]);
    expect(await spansOf(db)).toEqual({ "WT-1": [todo, doing], "WT-2": [{ ...todo, endedAt: null }] });
  });

  it("replaces the spans also when the stored row is as new, and the row stays as it is", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Stored" })]);
    expect(await spansOf(db)).toEqual({});
    const written = await client.issues.upsert([issueInput({ key: "WT-1", title: "Not written", statusSpans: [todo, doing] })]);
    expect(written).toEqual([]);
    expect((await client.issues.get("WT-1")).title).toBe("Stored");
    expect(await spansOf(db)).toEqual({ "WT-1": [todo, doing] });
  });

  it("keeps the stored spans on an upsert with no statusSpans", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", statusSpans: [todo, doing] })]);
    await client.issues.upsert([issueInput({ key: "WT-1", updatedAt: "2026-10-03T00:00:00.000Z" })]);
    expect(await spansOf(db)).toEqual({ "WT-1": [todo, doing] });
  });

  it("drops the spans with the row of a removed issue, and with the row of the previous key of a moved issue", async () => {
    const { client, db } = await setup();
    await client.issues.upsert([
      issueInput({ key: "WT-1", statusSpans: [todo] }),
      issueInput({ key: "WT-2", statusSpans: [todo] }),
    ]);
    await client.issues.remove(["WT-1"], { team: "WT" });
    await client.issues.upsert([
      issueInput({ key: "NS-5", team: "NS", previousKeys: ["WT-2"], updatedAt: "2026-10-03T00:00:00.000Z", statusSpans: [todo, doing] }),
    ]);
    expect(await spansOf(db)).toEqual({ "NS-5": [todo, doing] });
  });

  it("gives in noSpans the stored keys of the team with no spans, the newest update first, at most 50", async () => {
    const { client } = await setup();
    const at = (i: number) => new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString();
    await client.issues.upsert([
      ...Array.from({ length: 55 }, (_, i) => issueInput({ key: `WT-${i + 1}`, updatedAt: at(i) })),
      issueInput({ key: "WT-100", updatedAt: at(100), statusSpans: [todo] }),
      issueInput({ key: "NS-1", team: "NS" }),
    ]);
    const { noSpans } = await client.issues.cursor({ team: "WT" });
    expect(noSpans).toEqual(Array.from({ length: 50 }, (_, i) => `WT-${55 - i}`));
    await client.issues.upsert(noSpans.map((key, i) => issueInput({ key, updatedAt: at(54 - i), statusSpans: [todo] })));
    expect((await client.issues.cursor({ team: "WT" })).noSpans).toEqual(["WT-5", "WT-4", "WT-3", "WT-2", "WT-1"]);
  });

  it("takes a key out of noSpans on an upsert with no spans, and the row and the cursor stay", async () => {
    const { client, call } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Stored", updatedAt: "2026-10-05T00:00:00.000Z" })]);
    const before = await client.issues.get("WT-1");
    const cursor = await client.issues.cursor({ team: "WT" });
    expect(cursor.noSpans).toEqual(["WT-1"]);
    const put = await call("PUT", "/issues", [
      issueInput({ key: "WT-1", title: "Not written", updatedAt: "2026-10-05T00:00:00.000Z", statusSpans: [] }),
    ]);
    expect(put).toEqual({ status: 200, body: [] });
    expect(await client.issues.get("WT-1")).toEqual(before);
    expect(await client.issues.cursor({ team: "WT" })).toEqual({ ...cursor, noSpans: [] });
  });

  it("leaves a key in noSpans on an upsert with no statusSpans, and out of it after its spans were read", async () => {
    const { client } = await setup();
    await client.issues.upsert([issueInput({ key: "WT-1" }), issueInput({ key: "WT-2", statusSpans: [] })]);
    await client.issues.upsert([
      issueInput({ key: "WT-1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      issueInput({ key: "WT-2", updatedAt: "2026-10-03T00:00:00.000Z" }),
    ]);
    expect((await client.issues.cursor({ team: "WT" })).noSpans).toEqual(["WT-1"]);
  });

  it("stores a span with a null status, and keeps it on an upsert with no statusSpans", async () => {
    const { client, db } = await setup();
    const span = { status: null, startedAt: "2026-10-01T00:00:00.000Z", endedAt: null };
    await client.issues.upsert([issueInput({ key: "WT-1", statusSpans: [span] })]);
    expect(await spansOf(db)).toEqual({ "WT-1": [span] });
    await client.issues.upsert([issueInput({ key: "WT-1", title: "Changed", updatedAt: "2026-10-03T00:00:00.000Z" })]);
    expect(await spansOf(db)).toEqual({ "WT-1": [span] });
  });

  it("rejects a span with no startedAt, before any write", async () => {
    const { call, client } = await setup();
    const res = await call("PUT", "/issues", [issueInput({ key: "WT-1" }), { ...issueInput({ key: "WT-2" }), statusSpans: [{ status: "Todo", endedAt: null }] }]);
    expect(res.status).toBe(400);
    expect(await client.issues.list()).toEqual([]);
  });
});

// WT-1076: the team of a key is the team of its row ("row team"), not the prefix of the key. The team NS has issues with
// DEV-n keys, and the teams NS and WT share the Linear team DEV, each with its own project.
describe("the row team of an issue", () => {
  const report = { claimStop: null, usageLimit: null };
  const at = "2026-10-24T10:00:00.000Z";
  const dev = (n: number, team: string, over: Parameters<typeof issueInput>[0] = {}) => issueInput({ key: `DEV-${n}`, team, ...over });

  // Who ended the watch, and why.
  const ended = async (db: Store, id: string) =>
    (await db.select({ doneBy: watches.doneBy, doneReason: watches.doneReason }).from(watches).where(eq(watches.id, id)))[0];

  async function shared() {
    const t = await setup();
    await t.client.runner.report(report, { team: "NS" });
    return t;
  }

  it("moves a row of another team to the team of the PUT: its open watch ends left-team, and its watched sighting goes", async () => {
    const { client, db } = await shared();
    await client.issues.upsert([dev(1, "WT"), dev(2, "WT")]);
    const run = await startRun(client, "DEV-1");
    await db.insert(sightings).values({ id: randomUUID(), issue: "DEV-1", team: "WT", status: "watched", watchId: run.watchId, message: null, createdAt: at, decidedAt: at });
    const decided = randomUUID();
    await db.insert(sightings).values({ id: decided, issue: "DEV-2", team: "WT", status: "dismissed", watchId: null, message: null, createdAt: at, decidedAt: at });

    // The same updatedAt: a takeover writes the row also when it is not newer.
    const written = await client.issues.upsert([dev(1, "NS"), dev(2, "NS")]);
    expect(written.map((i) => [i.key, i.team])).toEqual([
      ["DEV-1", "NS"],
      ["DEV-2", "NS"],
    ]);
    expect((await client.issues.get("DEV-1")).team).toBe("NS");
    expect(await ended(db, run.watchId!)).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
    expect((await client.runs.get(run.id)).error).toBe(ISSUE_LEFT_TEAM);
    // The decided sighting moves to the new team. The watched sighting goes.
    expect((await db.select({ id: sightings.id, team: sightings.team }).from(sightings))).toEqual([{ id: decided, team: "NS" }]);
    expect((await client.sightings.list({ team: "NS" })).map((s) => s.id)).toEqual([decided]);
  });

  it("ends the open watch of another team on a key with no row when a team syncs the first row of the key", async () => {
    const { client, db } = await shared();
    // The watch starts from the WT page on DEV-7 before any sync: the team of the request.
    const run = (await client.watches.create({ issue: "DEV-7" }, { team: "WT" })).run;
    await db.insert(sightings).values({ id: randomUUID(), issue: "DEV-7", team: "WT", status: "watched", watchId: run.watchId, message: null, createdAt: at, decidedAt: at });

    await client.issues.upsert([dev(7, "NS")], { fetchStartedAt: "2026-09-01T00:00:00.000Z" });
    expect(await ended(db, run.watchId!)).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
    // The watched sighting goes, and NS sees the issue as a new issue.
    expect(await db.select({ team: sightings.team, status: sightings.status }).from(sightings)).toEqual([{ team: "NS", status: "open" }]);
  });

  it("gives the same sightings, of the new team, for both orders of the remove and the PUT of a move", async () => {
    const rowsAfter = async (removeFirst: boolean) => {
      const { client, db } = await shared();
      await client.issues.upsert([dev(1, "NS")]);
      await db.insert(sightings).values({ id: randomUUID(), issue: "DEV-1", team: "NS", status: "dismissed", watchId: null, message: null, createdAt: at, decidedAt: at });
      if (removeFirst) await client.issues.remove(["DEV-1"], { team: "NS" });
      await client.issues.upsert([dev(1, "WT")]);
      if (!removeFirst) await client.issues.remove(["DEV-1"], { team: "NS" });
      return db.select({ issue: sightings.issue, team: sightings.team, status: sightings.status }).from(sightings);
    };
    const expected = [{ issue: "DEV-1", team: "WT", status: "dismissed" }];
    expect(await rowsAfter(true)).toEqual(expected);
    expect(await rowsAfter(false)).toEqual(expected);
  });

  it("a takeover deletes the open sighting of the old team", async () => {
    const { client, db } = await shared();
    const sync = { fetchStartedAt: "2026-09-01T00:00:00.000Z" };
    await client.issues.upsert([dev(1, "WT")], sync);
    const [old] = await db.select({ id: sightings.id, team: sightings.team, status: sightings.status }).from(sightings);
    expect(old).toMatchObject({ team: "WT", status: "open" });

    await client.issues.upsert([dev(1, "NS")], sync);
    // The new team sees the issue as a new issue: a new open sighting, not the old one with another team.
    const open = await db.select({ id: sightings.id, team: sightings.team }).from(sightings);
    expect(open).toEqual([{ id: expect.not.stringMatching(old!.id), team: "NS" }]);
  });

  it("a remove of a key with no row keeps the watched sighting of another team", async () => {
    const { client, db } = await shared();
    const run = (await client.watches.create({ issue: "DEV-5" }, { team: "WT" })).run;
    await db.insert(sightings).values({ id: randomUUID(), issue: "DEV-5", team: "WT", status: "watched", watchId: run.watchId, message: null, createdAt: at, decidedAt: at });

    expect(await client.issues.remove(["DEV-5"], { team: "NS" })).toEqual([]);
    expect(await db.select({ status: sightings.status }).from(sightings)).toEqual([{ status: "watched" }]);
  });

  it("removes only the rows of the team, skips a row of another team, and ends only the open watch of the team on a key with no row", async () => {
    const { client, db } = await shared();
    await client.issues.upsert([dev(1, "NS"), dev(2, "WT")]);
    const onRow = await startRun(client, "DEV-2");
    // DEV-5 has no row: the watch is of the team of the request.
    const noRow = (await client.watches.create({ issue: "DEV-5" }, { team: "WT" })).run;

    expect(await client.issues.remove(["DEV-1", "DEV-2", "DEV-5"], { team: "NS" })).toEqual(["DEV-1"]);
    expect((await client.issues.get("DEV-2")).team).toBe("WT");
    expect(await ended(db, onRow.watchId!)).toEqual({ doneBy: null, doneReason: null });
    expect(await ended(db, noRow.watchId!)).toEqual({ doneBy: null, doneReason: null });

    expect(await client.issues.remove(["DEV-2", "DEV-5"], { team: "WT" })).toEqual(["DEV-2"]);
    expect(await ended(db, onRow.watchId!)).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
    expect(await ended(db, noRow.watchId!)).toEqual({ doneBy: "watchtower", doneReason: "left-team" });
  });

  it("replaces only the relations whose blocked issue has a row of the team, and drops the relations of a removed row", async () => {
    const { client } = await shared();
    await client.issues.upsert([dev(1, "NS"), dev(2, "WT")]);
    const blocker = { key: "DEV-9", status: "Todo", closedAt: null };
    await client.issues.setBlockers([{ issue: "DEV-1", blocker }, { issue: "DEV-2", blocker }, { issue: "DEV-3", blocker }], { team: "NS" });

    // DEV-3 has no row: its relation stays.
    expect((await client.issues.setBlockers([], { team: "NS" })).map((r) => r.issue)).toEqual(["DEV-2", "DEV-3"]);
    expect((await client.issues.setBlockers([], { team: "WT" })).map((r) => r.issue)).toEqual(["DEV-3"]);
    await client.issues.upsert([dev(3, "WT")]);
    await client.issues.remove(["DEV-3"], { team: "WT" });
    expect(await client.issues.setBlockers([], { team: "NS" })).toEqual([]);
  });

  it("gives 404 for a key with no row", async () => {
    const { call } = await shared();
    expect((await call("GET", "/issues/DEV-1")).status).toBe(404);
  });

  it("filters GET /issues and /issues/titles by the row team", async () => {
    const { client, call } = await shared();
    await client.issues.upsert([dev(1, "NS"), dev(2, "WT"), issueInput({ key: "NS-3", team: "NS" })]);
    expect((await client.issues.list({ team: "NS" })).map((i) => i.key).sort()).toEqual(["DEV-1", "NS-3"]);
    expect((await call("GET", "/issues/titles?team=WT")).body.map((i: { key: string }) => i.key)).toEqual(["DEV-2"]);
  });

  it("starts a watch of the row team, else of the team of the request, and gives 400 with neither", async () => {
    const { client, call } = await shared();
    await client.issues.upsert([dev(1, "NS")]);
    expect((await client.watches.create({ issue: "DEV-1" })).watch.team).toBe("NS");
    // The team of the request does not win over the row team.
    await client.issues.upsert([dev(2, "NS")]);
    expect((await client.watches.create({ issue: "DEV-2" }, { team: "WT" })).watch.team).toBe("NS");
    expect((await client.watches.create({ issue: "DEV-3" }, { team: "NS" })).watch.team).toBe("NS");
    expect((await client.watches.create({ issue: "DEV-4", team: "NS" })).watch.team).toBe("NS");
    const refused = await call("POST", "/watches", { issue: "DEV-5" });
    expect(refused.status).toBe(400);
    expect(refused.body.issues).toEqual([expect.objectContaining({ path: "team" })]);
    // A team in the body that is not the row team gives 400.
    expect((await call("POST", "/watches", { issue: "DEV-1", team: "WT" })).status).toBe(400);
  });

  it("sends the row team on GET /issues/titles and on GET /sightings, not the prefix of the key", async () => {
    const { client, db, call } = await shared();
    await client.issues.upsert([dev(4, "NS")]);
    expect((await call("GET", "/issues/titles")).body).toEqual([{ key: "DEV-4", title: expect.any(String), team: "NS" }]);
    const id = randomUUID();
    await db.insert(sightings).values({ id, issue: "DEV-4", team: "NS", status: "open", message: null, watchId: null, createdAt: at, decidedAt: null });
    expect((await client.sightings.list()).map((s) => [s.issue, s.team])).toEqual([["DEV-4", "NS"]]);
    expect((await client.sightings.list({ team: "NS" })).map((s) => s.team)).toEqual(["NS"]);
    // The decision starts the watch under the team of the sighting, and sends the sighting with it.
    const decided = await client.sightings.decide(id, { action: "scope", message: null });
    expect(decided).toMatchObject({ issue: "DEV-4", team: "NS", status: "watched" });
    expect((await client.watches.list({ issue: "DEV-4" })).map((w) => w.team)).toEqual(["NS"]);
  });

  it("gives a sighting, a draft and a check the row team", async () => {
    const t = await shared();
    const { client, db } = t;
    await client.issues.upsert([dev(1, "NS"), dev(2, "WT")]);
    const id = randomUUID();
    await db.insert(sightings).values({ id, issue: "WT-7", team: "NS", status: "open", message: null, watchId: null, createdAt: at, decidedAt: null });
    expect(await rowTeams(db, "sighting", id)).toEqual(["NS"]);
    // Before the draft exists: the row team of the root, and no team with no row.
    expect(await rowTeams(db, "draft", "DEV-1")).toEqual(["NS"]);
    expect(await rowTeams(db, "draft", "DEV-8")).toBeUndefined();
    // The draft: the team of its run.
    const run = (await client.watches.create({ issue: "DEV-2" })).run;
    await client.runs.update(run.id, { status: "running" });
    await client.drafts.open("DEV-1", { runId: run.id, members: [{ key: "DEV-1", updatedAt: at }] });
    expect(await rowTeams(db, "draft", "DEV-1")).toEqual(["WT"]);
    // The check: the team of its watch.
    const nsRun = (await client.watches.create({ issue: "DEV-1" })).run;
    await client.runs.update(nsRun.id, { status: "running" });
    const check = await client.checks.record({ runId: nsRun.id, title: "Check the page", body: "It loads." });
    expect(await rowTeams(db, "check", check.id)).toEqual(["NS"]);
  });

  it("stores the Linear team of the last sync, and gives it on the cursor", async () => {
    const { client, call } = await shared();
    expect((await client.issues.cursor({ team: "NS" })).linearTeam).toBeNull();
    await client.issues.synced({ team: "NS", linearTeam: "DEV", project: "p1" });
    expect(await client.issues.cursor({ team: "NS" })).toMatchObject({ linearTeam: "DEV", project: "p1" });
    // A runner from before it sends no Linear team.
    expect((await call("POST", "/issues/sync?team=NS", { project: null })).status).toBe(200);
    expect((await client.issues.cursor({ team: "NS" })).linearTeam).toBeNull();
    expect((await call("POST", "/issues/sync?team=NS", { linearTeam: "dev" })).status).toBe(400);
  });
});
