import { describe, expect, it } from "vitest";
import type { Client } from "@watchtower/contract";
import { issueInput, setup, startRun } from "./helpers.ts";

const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

// A watch on WT-1 with a running run and its session.
async function running() {
  const t = setup();
  const run = await startRun(t.client, "WT-1");
  const session = await t.client.sessions.create({ issue: "WT-1", kind: "implementation" });
  await t.client.runs.update(run.id, { sessionId: session.id });
  return { ...t, run, session };
}

// Files the extraction and gives the ID of its file-extraction wakeup.
async function file(client: Client, id: string): Promise<string> {
  await client.extractions.file(id);
  const wakeup = (await client.wakeups.pending()).find((w) => w.reason === "file-extraction" && w.refId === id);
  return wakeup!.id;
}

const unfiled = (list: { status: string }[]) => list.filter((e) => e.status === "unfiled").length;

describe("extractions", () => {
  it("records an unfiled extraction on the watch of the run of the session", async () => {
    const { client, call, run, session } = await running();
    const { status, body } = await call("POST", "/extractions", { sessionId: session.id, ...extraction });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: run.watchId,
      runId: run.id,
      ...extraction,
      status: "unfiled",
      issue: null,
      filing: false,
    });
    const second = await client.extractions.record({ sessionId: session.id, ...extraction, title: "Second" });
    const list = await client.watches.extractions(run.watchId);
    expect(list.map((e) => e.id)).toEqual([body.id, second.id]);
    expect(unfiled(list)).toBe(2);
  });

  it("returns the stored extraction for a tool call ID it has, and makes no second row", async () => {
    const { client, call, run, session } = await running();
    const input = { sessionId: session.id, ...extraction, toolCallId: "toolu_1" };
    const first = await call("POST", "/extractions", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/extractions", { ...input, title: "Other" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    await call("POST", "/extractions", { ...input, toolCallId: "toolu_2" });
    await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.record({ sessionId: session.id, ...extraction });
    expect(await client.watches.extractions(run.watchId)).toHaveLength(4);
  });

  it("returns 400 for a session without a run, and 404 for an unknown session", async () => {
    const { call, client } = setup();
    const session = await client.sessions.create({ issue: "WT-1", kind: "scoping" });
    const noRun = await call("POST", "/extractions", { sessionId: session.id, ...extraction });
    expect(noRun.status).toBe(400);
    expect(noRun.body.error).toBe("the session has no run");
    const unknown = await call("POST", "/extractions", { sessionId: "missing", ...extraction });
    expect(unknown).toEqual({ status: 404, body: { error: "session not found" } });
  });

  it("returns 409 for an extraction from a session whose watch is done", async () => {
    // The run ended, and the session resumes later, for example on an answer to its question.
    const { call, client, run, session } = await running();
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId);
    const { status, body } = await call("POST", "/extractions", { sessionId: session.id, ...extraction });
    expect({ status, body }).toEqual({ status: 409, body: { error: "the watch is done" } });
    expect(await client.watches.extractions(run.watchId)).toEqual([]);
  });

  it("returns the stored extraction for a tool call ID it has, also when the watch is done now", async () => {
    const { call, client, run, session } = await running();
    const input = { sessionId: session.id, ...extraction, toolCallId: "toolu_1" };
    const first = await call("POST", "/extractions", input);
    await client.extractions.drop(first.body.id);
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId);
    const again = await call("POST", "/extractions", input);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, status: "dropped" });
  });

  it("returns 400 for a team other than NS and WT", async () => {
    const { call, session } = await running();
    const { status } = await call("POST", "/extractions", { sessionId: session.id, ...extraction, team: "AB" });
    expect(status).toBe(400);
  });

  it("files with the changes of the user: a file-extraction wakeup, and no run starts", async () => {
    const { client, run, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const filed = await client.extractions.file(e.id, { title: "Retry the sync", team: "NS" });
    expect(filed).toMatchObject({ title: "Retry the sync", body: extraction.body, team: "NS", status: "unfiled" });
    const wakeups = await client.wakeups.pending();
    expect(wakeups).toEqual([expect.objectContaining({ reason: "file-extraction", sessionId: session.id, refId: e.id })]);
    expect(await client.runs.list()).toEqual([expect.objectContaining({ id: run.id })]);
  });

  it("files without changes", async () => {
    const { client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    expect(await client.extractions.file(e.id)).toEqual({ ...e, filing: true });
  });

  it("shows a filed extraction as filing until the runner links the Linear issue", async () => {
    const { client, session, run } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const other = await client.extractions.record({ sessionId: session.id, ...extraction, title: "Other" });
    expect(await client.extractions.file(e.id)).toMatchObject({ status: "unfiled", filing: true });
    expect(await client.watches.extractions(run.watchId)).toEqual([
      expect.objectContaining({ id: e.id, status: "unfiled", filing: true }),
      expect.objectContaining({ id: other.id, status: "unfiled", filing: false }),
    ]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: true });
    // The runner links before it acks the wakeup. The extraction is filed, not filing.
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", filing: false });
    expect(await client.wakeups.pending()).toHaveLength(1);
    expect(await client.watches.extractions(run.watchId)).toEqual([
      expect.objectContaining({ id: e.id, status: "filed", issue: "WT-200", filing: false }),
      expect.objectContaining({ id: other.id, filing: false }),
    ]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: false });
  });

  it("returns 409 when the extraction is already being filed", async () => {
    const { call, client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.file(e.id);
    expect(await call("POST", `/extractions/${e.id}/file`, {})).toEqual({
      status: 409,
      body: { error: "extraction is already being filed" },
    });
    expect((await call("POST", `/extractions/${e.id}/drop`)).status).toBe(409);
    expect(await client.wakeups.pending()).toHaveLength(1);
  });

  it("links the Linear issue: the extraction is filed", async () => {
    const { call, client, session, run } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.file(e.id);
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    expect(linked).toMatchObject({ status: "filed", issue: "WT-200" });
    // The runner can link again after a crash before its ack.
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toEqual(linked);
    expect((await call("POST", `/extractions/${e.id}/link`, { issue: "WT-201" })).status).toBe(409);
    expect(unfiled(await client.watches.extractions(run.watchId))).toBe(0);
    expect(await call("POST", `/extractions/${e.id}/file`, {})).toEqual({
      status: 409,
      body: { error: "extraction is already filed" },
    });
  });

  it("does not open a sighting for the Linear issue of a filed extraction", async () => {
    const { client, session, run } = await running();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.file(e.id);
    await client.extractions.link(e.id, { issue: "WT-200" });
    // The runner can link again after a crash before its ack.
    await client.extractions.link(e.id, { issue: "WT-200" });
    // The sync gets the new Backlog issue after the first sync.
    const later = new Date(Date.now() + 60_000).toISOString();
    await client.issues.upsert([issueInput({ key: "WT-200", status: "Backlog", updatedAt: later })]);
    expect(await client.sightings.list({ status: "open" })).toEqual([]);
    expect(await client.sightings.list()).toEqual([
      expect.objectContaining({
        issue: "WT-200",
        status: "dismissed",
        message: `Filed from an extraction in watch ${run.watchId}`,
        watchId: null,
      }),
    ]);
  });

  it("dismisses the open sighting of the Linear issue when the sync gets the issue before the link", async () => {
    const { client, session, run } = await running();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.file(e.id);
    const later = new Date(Date.now() + 60_000).toISOString();
    await client.issues.upsert([issueInput({ key: "WT-200", status: "Backlog", updatedAt: later })]);
    expect(await client.sightings.list({ status: "open" })).toHaveLength(1);
    await client.extractions.link(e.id, { issue: "WT-200" });
    expect(await client.sightings.list()).toEqual([
      expect.objectContaining({ issue: "WT-200", status: "dismissed", message: `Filed from an extraction in watch ${run.watchId}` }),
    ]);
  });

  it("drops an extraction: the unfiled count goes down by one", async () => {
    const { call, client, session, run } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    await client.extractions.record({ sessionId: session.id, ...extraction });
    expect(unfiled(await client.watches.extractions(run.watchId))).toBe(2);
    expect(await client.extractions.drop(e.id)).toMatchObject({ status: "dropped", issue: null, filing: false });
    expect(unfiled(await client.watches.extractions(run.watchId))).toBe(1);
    expect(await call("POST", `/extractions/${e.id}/drop`)).toEqual({
      status: 409,
      body: { error: "extraction is already dropped" },
    });
    expect((await call("POST", `/extractions/${e.id}/file`, {})).status).toBe(409);
    expect(await client.wakeups.pending()).toEqual([]);
  });

  it("ends a filing that failed for good: the error stays, and File and Drop work again", async () => {
    const { call, client, session, run } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    expect(e.error).toBeNull();
    const other = await client.extractions.record({ sessionId: session.id, ...extraction, title: "Other" });
    const w1 = await file(client, e.id);
    await file(client, other.id);
    const failed = await client.extractions.fail(e.id, { wakeupId: w1, error: 'Linear team WT has no status "Backlog".' });
    expect(failed).toMatchObject({ status: "unfiled", filing: false, error: 'Linear team WT has no status "Backlog".' });
    // The wakeup of the other extraction stays.
    expect(await client.wakeups.pending()).toEqual([expect.objectContaining({ refId: other.id })]);
    expect(await client.watches.extractions(run.watchId)).toEqual([
      expect.objectContaining({ id: e.id, filing: false, error: 'Linear team WT has no status "Backlog".' }),
      expect.objectContaining({ id: other.id, filing: true, error: null }),
    ]);
    // File again: a new filing clears the error.
    expect(await client.extractions.file(e.id, { team: "NS" })).toMatchObject({ team: "NS", filing: true, error: null });
    const w2 = (await client.wakeups.pending()).find((w) => w.refId === e.id)!.id;
    await client.extractions.fail(e.id, { wakeupId: w2, error: "Linear is down." });
    // Drop clears the error.
    expect(await client.extractions.drop(e.id)).toMatchObject({ status: "dropped", error: null });
    expect(await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w2, error: "late" })).toEqual({
      status: 409,
      body: { error: "extraction is already dropped" },
    });
  });

  it("returns 409 for a fail of a filing that ended, and keeps the newer filing", async () => {
    const { call, client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    const w2 = await file(client, e.id);
    expect(await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w1, error: "late" })).toEqual({
      status: 409,
      body: { error: "the filing of the wakeup already ended" },
    });
    expect(await client.wakeups.pending()).toEqual([expect.objectContaining({ id: w2, refId: e.id })]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: true, error: null });
  });

  it("returns 409 for a fail with the wakeup of another extraction", async () => {
    const { call, client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const other = await client.extractions.record({ sessionId: session.id, ...extraction, title: "Other" });
    await file(client, e.id);
    const wOther = await file(client, other.id);
    expect((await call("POST", `/extractions/${e.id}/fail`, { wakeupId: wOther, error: "x" })).status).toBe(409);
    expect(await client.wakeups.pending()).toHaveLength(2);
  });

  it("clears the error when the runner links the Linear issue", async () => {
    const { client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    await client.extractions.file(e.id);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", error: null });
  });

  it("lets the user mark the watch done after they drop an extraction whose filing failed", async () => {
    const { call, client, session, run } = await running();
    await client.runs.update(run.id, { status: "done" });
    await client.sessions.update(session.id, { status: "done" });
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    expect((await call("POST", `/watches/${run.watchId}/done`)).status).toBe(409);
    await client.extractions.drop(e.id);
    expect(await client.watches.done(run.watchId)).toMatchObject({ id: run.watchId });
  });

  it("returns 400 for a fail without an error or a wakeup", async () => {
    const { call, client, session } = await running();
    const e = await client.extractions.record({ sessionId: session.id, ...extraction });
    const w1 = await file(client, e.id);
    expect((await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w1, error: " " })).status).toBe(400);
    expect((await call("POST", `/extractions/${e.id}/fail`, { error: "x" })).status).toBe(400);
    expect((await call("POST", "/extractions/missing/fail", { wakeupId: w1, error: "x" })).status).toBe(404);
  });

  it("returns 404 for an unknown extraction or watch", async () => {
    const { call } = setup();
    expect(await call("GET", "/extractions/missing")).toEqual({ status: 404, body: { error: "extraction not found" } });
    expect((await call("POST", "/extractions/missing/file", {})).status).toBe(404);
    expect((await call("POST", "/extractions/missing/drop")).status).toBe(404);
    expect(await call("GET", "/watches/missing/extractions")).toEqual({ status: 404, body: { error: "watch not found" } });
  });
});
