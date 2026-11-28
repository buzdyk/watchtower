import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { type Client, EXTRACTION_PAGE_MAX, EXTRACTION_QUESTION, INTERRUPT_LIMIT, RunKind } from "@watchtower/contract";
import { extractions, runs, sightings, wakeups, watches } from "../src/db/schema.ts";
import { fixHereKindBlock, fixHereMessage } from "../src/routes/extractions.ts";
import { giveBackMessage } from "../src/routes/messages.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

const extraction = { title: "Retry the Linear sync", body: "It stops after one error.", team: "WT" } as const;

// A watch on WT-1 with a running run.
async function running(opts: { isolated?: boolean } = {}) {
  const t = await setup(opts);
  const run = await agentRun(t.client, "WT-1");
  return { ...t, run };
}

// Files the extraction and gives the ID of its file-extraction wakeup.
async function file(client: Client, id: string): Promise<string> {
  await client.extractions.file(id);
  const wakeup = (await client.wakeups.pending({ team: "WT" })).find((w) => w.reason === "file-extraction" && w.refId === id);
  return wakeup!.id;
}

const unfiled = (list: { status: string }[]) => list.filter((e) => e.status === "unfiled").length;

describe("extractions", () => {
  it("records an unfiled extraction on the watch of the run", async () => {
    const { client, call, run } = await running();
    const { status, body } = await call("POST", "/extractions", { runId: run.id, ...extraction });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      watchId: run.watchId,
      runId: run.id,
      ...extraction,
      status: "unfiled",
      issue: null,
      filing: false,
    });
    const second = await client.extractions.record({ runId: run.id, ...extraction, title: "Second" });
    const list = await client.watches.extractions(run.watchId!);
    expect(list.map((e) => e.id)).toEqual([body.id, second.id]);
    expect(unfiled(list)).toBe(2);
  });

  it("lists the extractions of all the watches, the unfiled ones first, and filters them by status", async () => {
    const { client, call, run } = await running();
    const first = await client.extractions.record({ runId: run.id, ...extraction });
    const other = await agentRun(client, "WT-2");
    const second = await client.extractions.record({ runId: other.id, ...extraction, title: "Second" });
    await client.extractions.drop(first.id);
    await client.extractions.file(second.id);
    const { items, next } = await client.extractions.list();
    expect(items.map((e) => [e.id, e.watchId, e.status, e.filing])).toEqual([
      [second.id, other.watchId, "unfiled", true],
      [first.id, run.watchId, "dropped", false],
    ]);
    expect(next).toBeNull();
    expect((await client.extractions.list({ status: ["dropped"] })).items.map((e) => e.id)).toEqual([first.id]);
    expect((await call("GET", "/extractions?status=other")).status).toBe(400);
  });

  it("returns the stored extraction for a tool call ID it has, and makes no second row", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, ...extraction, toolCallId: "toolu_1" };
    const first = await call("POST", "/extractions", input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", "/extractions", { ...input, title: "Other" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    await call("POST", "/extractions", { ...input, toolCallId: "toolu_2" });
    await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.watches.extractions(run.watchId!)).toHaveLength(4);
  });

  it("returns 409 for an extraction from a run whose watch is done, and 404 for an unknown run", async () => {
    const { call, client, run } = await running();
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId!);
    const { status, body } = await call("POST", "/extractions", { runId: run.id, ...extraction });
    expect({ status, body }).toEqual({ status: 409, body: { error: "the watch is done" } });
    expect(await client.watches.extractions(run.watchId!)).toEqual([]);
    expect(await call("POST", "/extractions", { runId: "missing", ...extraction })).toEqual({ status: 404, body: { error: "run not found" } });
  });

  it("returns the stored extraction for a tool call ID it has, also when the watch is done now", async () => {
    const { call, client, run } = await running();
    const input = { runId: run.id, ...extraction, toolCallId: "toolu_1" };
    const first = await call("POST", "/extractions", input);
    await client.extractions.drop(first.body.id);
    await client.runs.update(run.id, { status: "failed" });
    await client.watches.done(run.watchId!);
    const again = await call("POST", "/extractions", input);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, status: "dropped" });
  });

  it("returns 400 for a team other than NS and WT", async () => {
    const { call, run } = await running();
    const { status } = await call("POST", "/extractions", { runId: run.id, ...extraction, team: "AB" });
    expect(status).toBe(400);
  });

  it("returns 400 when a file names a team other than NS and WT", async () => {
    const { client, call, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect((await call("POST", `/extractions/${e.id}/file`, { team: "ZZ" })).status).toBe(400);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("files with the changes of the user: a file-extraction wakeup, and no run starts", async () => {
    const { client, run } = await running();
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const filed = await client.extractions.file(e.id, { title: "Retry the sync", team: "NS" });
    expect(filed).toMatchObject({ title: "Retry the sync", body: extraction.body, team: "NS", status: "unfiled" });
    // The runner of the team of the extraction files it.
    const wakeups = await client.wakeups.pending({ team: "NS" });
    expect(wakeups).toEqual([expect.objectContaining({ reason: "file-extraction", runId: run.id, refId: e.id })]);
    expect(await client.runs.list()).toEqual([expect.objectContaining({ id: run.id })]);
  });

  it("files without changes", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.file(e.id)).toEqual({ ...e, filing: true, decidedBy: "user" });
  });

  it("shows a filed extraction as filing until the runner links the Linear issue", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const other = await client.extractions.record({ runId: run.id, ...extraction, title: "Other" });
    expect(await client.extractions.file(e.id)).toMatchObject({ status: "unfiled", filing: true });
    expect(await client.watches.extractions(run.watchId!)).toEqual([
      expect.objectContaining({ id: e.id, status: "unfiled", filing: true }),
      expect.objectContaining({ id: other.id, status: "unfiled", filing: false }),
    ]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: true });
    // The runner links before it acks the wakeup. The extraction is filed, not filing.
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", filing: false });
    expect(await client.wakeups.pending({ team: "WT" })).toHaveLength(1);
    expect(await client.watches.extractions(run.watchId!)).toEqual([
      expect.objectContaining({ id: e.id, status: "filed", issue: "WT-200", filing: false }),
      expect.objectContaining({ id: other.id, filing: false }),
    ]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: false });
  });

  it("returns 409 when the extraction is already being filed", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id);
    expect(await call("POST", `/extractions/${e.id}/file`, {})).toEqual({
      status: 409,
      body: { error: "extraction is already being filed" },
    });
    expect((await call("POST", `/extractions/${e.id}/drop`)).status).toBe(409);
    expect(await client.wakeups.pending({ team: "WT" })).toHaveLength(1);
  });

  it("links the Linear issue: the extraction is filed", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id);
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    expect(linked).toMatchObject({ status: "filed", issue: "WT-200" });
    // The runner can link again after a crash before its ack.
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toEqual(linked);
    expect((await call("POST", `/extractions/${e.id}/link`, { issue: "WT-201" })).status).toBe(409);
    expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(0);
    expect(await call("POST", `/extractions/${e.id}/file`, {})).toEqual({
      status: 409,
      body: { error: "extraction is already filed" },
    });
  });

  it("does not open a sighting for the Linear issue of a filed extraction", async () => {
    const { client, run } = await running();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const e = await client.extractions.record({ runId: run.id, ...extraction });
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
    const { client, run } = await running();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const e = await client.extractions.record({ runId: run.id, ...extraction });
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
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.record({ runId: run.id, ...extraction });
    expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(2);
    expect(await client.extractions.drop(e.id)).toMatchObject({ status: "dropped", issue: null, filing: false });
    expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(1);
    expect(await call("POST", `/extractions/${e.id}/drop`)).toEqual({
      status: 409,
      body: { error: "extraction is already dropped" },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("ends a filing that failed for good: the error stays, and File and Drop work again", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(e.error).toBeNull();
    const other = await client.extractions.record({ runId: run.id, ...extraction, title: "Other" });
    const w1 = await file(client, e.id);
    await file(client, other.id);
    const failed = await client.extractions.fail(e.id, { wakeupId: w1, error: 'Linear team WT has no status "Backlog".' });
    expect(failed).toMatchObject({ status: "unfiled", filing: false, error: 'Linear team WT has no status "Backlog".' });
    // The wakeup of the other extraction stays.
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ refId: other.id })]);
    expect(await client.watches.extractions(run.watchId!)).toEqual([
      expect.objectContaining({ id: e.id, filing: false, error: 'Linear team WT has no status "Backlog".' }),
      expect.objectContaining({ id: other.id, filing: true, error: null }),
    ]);
    // File again: a new filing clears the error.
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    expect(await client.extractions.file(e.id, { team: "NS" })).toMatchObject({ team: "NS", filing: true, error: null });
    const w2 = (await client.wakeups.pending({ team: "NS" })).find((w) => w.refId === e.id)!.id;
    await client.extractions.fail(e.id, { wakeupId: w2, error: "Linear is down." });
    // Drop clears the error.
    expect(await client.extractions.drop(e.id)).toMatchObject({ status: "dropped", error: null });
    expect(await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w2, error: "late" })).toEqual({
      status: 409,
      body: { error: "extraction is already dropped" },
    });
  });

  it("returns 409 for a fail of a filing that ended, and keeps the newer filing", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    const w2 = await file(client, e.id);
    expect(await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w1, error: "late" })).toEqual({
      status: 409,
      body: { error: "the filing of the wakeup already ended" },
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ id: w2, refId: e.id })]);
    expect(await client.extractions.get(e.id)).toMatchObject({ filing: true, error: null });
  });

  it("returns 409 for a fail with the wakeup of another extraction", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const other = await client.extractions.record({ runId: run.id, ...extraction, title: "Other" });
    await file(client, e.id);
    const wOther = await file(client, other.id);
    expect((await call("POST", `/extractions/${e.id}/fail`, { wakeupId: wOther, error: "x" })).status).toBe(409);
    expect(await client.wakeups.pending({ team: "WT" })).toHaveLength(2);
  });

  it("clears the error when the runner links the Linear issue of a new filing", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    await file(client, e.id);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", error: null });
  });

  it("returns 409 for a link of an unfiled extraction with no File, and changes nothing", async () => {
    const { call, client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await call("POST", `/extractions/${e.id}/link`, { issue: "WT-200" })).toEqual({
      status: 409,
      body: { error: "extraction is not being filed" },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", issue: null, decidedBy: null, decidedAt: null });
    expect(await db.select().from(sightings)).toEqual([]);
    expect(await db.select().from(watches).where(eq(watches.issue, "WT-200"))).toEqual([]);
  });

  it("returns 409 for a link after a failed filing, and changes nothing", async () => {
    const { call, client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    expect(await call("POST", `/extractions/${e.id}/link`, { issue: "WT-200" })).toEqual({
      status: 409,
      body: { error: "extraction is not being filed" },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", issue: null, error: "Linear is down.", decidedAt: null });
    expect(await db.select().from(sightings)).toEqual([]);
  });

  it("lets the user mark the watch done after they drop an extraction whose filing failed", async () => {
    const { call, client, run } = await running();
    await client.runs.update(run.id, { status: "done" });
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    expect((await call("POST", `/watches/${run.watchId}/done`)).status).toBe(409);
    await client.extractions.drop(e.id);
    expect(await client.watches.done(run.watchId!)).toMatchObject({ id: run.watchId });
  });

  it("returns 400 for a fail without an error or a wakeup", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    expect((await call("POST", `/extractions/${e.id}/fail`, { wakeupId: w1, error: " " })).status).toBe(400);
    expect((await call("POST", `/extractions/${e.id}/fail`, { error: "x" })).status).toBe(400);
    expect((await call("POST", "/extractions/missing/fail", { wakeupId: w1, error: "x" })).status).toBe(404);
  });

  it("returns 404 for an unknown extraction or watch", async () => {
    const { call } = await setup();
    expect(await call("GET", "/extractions/missing")).toEqual({ status: 404, body: { error: "extraction not found" } });
    expect((await call("POST", "/extractions/missing/file", {})).status).toBe(404);
    expect((await call("POST", "/extractions/missing/drop")).status).toBe(404);
    expect(await call("GET", "/watches/missing/extractions")).toEqual({ status: 404, body: { error: "watch not found" } });
  });
});

describe("scope and dev", () => {
  // The watches and the runs on the issue of the filing.
  const startedOn = async (client: Client, issue = "WT-200") => ({
    watches: await client.watches.list({ issue }),
    runs: await client.runs.list({ issue }),
  });

  it("files without then: the wakeup has no then, and the link starts no watch", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(e.startedWatchId).toBeNull();
    await client.extractions.file(e.id);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ refId: e.id, then: null })]);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", startedWatchId: null });
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
  });

  it("Scope: the link starts a watch on the issue with a scoping run and an empty prompt", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect(await client.extractions.file(e.id, { title: "Retry the sync", then: "scope" })).toMatchObject({
      title: "Retry the sync",
      filing: true,
      startedWatchId: null,
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ reason: "file-extraction", refId: e.id, then: "scope" })]);
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    const { watches: started, runs } = await startedOn(client);
    expect(started).toEqual([expect.objectContaining({ issue: "WT-200", doneAt: null })]);
    expect(runs).toEqual([expect.objectContaining({ watchId: started[0]!.id, kind: "scoping", prompt: "", status: "queued" })]);
    expect(linked).toMatchObject({ status: "filed", issue: "WT-200", startedWatchId: started[0]!.id });
    expect(await client.watches.extractions(run.watchId!)).toEqual([expect.objectContaining({ startedWatchId: started[0]!.id })]);
  });

  it("Dev: the link starts a watch on the issue with a dev run and an empty prompt", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "dev" });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([expect.objectContaining({ refId: e.id, then: "dev" })]);
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    const { watches: started, runs } = await startedOn(client);
    expect(runs).toEqual([expect.objectContaining({ watchId: started[0]!.id, kind: "dev", prompt: "", fromSighting: false })]);
    expect(linked.startedWatchId).toBe(started[0]!.id);
    // The new issue is not synced yet. The link does not check its status. A dev run of the user checks it.
    expect((await client.watches.get(started[0]!.id)).issueStatus).toBeNull();
  });

  it("Dev runs on an extraction with a short body", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, title: "Retry the sync", team: "WT" });
    expect(e.body).toBe("");
    await client.extractions.file(e.id, { then: "dev" });
    await client.extractions.link(e.id, { issue: "WT-200" });
    expect((await startedOn(client)).runs).toEqual([expect.objectContaining({ kind: "dev", prompt: "" })]);
  });

  it("dismisses the sighting of the new issue, as File does, and the watch does not make it watched", async () => {
    const { client, run } = await running();
    await client.issues.upsert([issueInput({ key: "WT-1" })]);
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const other = await client.extractions.record({ runId: run.id, ...extraction, title: "Other" });
    await client.extractions.file(e.id, { then: "scope" });
    await client.extractions.file(other.id, { then: "dev" });
    // The sync gets WT-200 before the link, and WT-201 after it.
    const later = new Date(Date.now() + 60_000).toISOString();
    await client.issues.upsert([issueInput({ key: "WT-200", status: "Scoping", updatedAt: later })]);
    await client.extractions.link(e.id, { issue: "WT-200" });
    await client.extractions.link(other.id, { issue: "WT-201" });
    await client.issues.upsert([issueInput({ key: "WT-201", status: "Todo", updatedAt: later })]);
    const message = `Filed from an extraction in watch ${run.watchId}`;
    expect(await client.sightings.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issue: "WT-200", status: "dismissed", message, watchId: null }),
        expect.objectContaining({ issue: "WT-201", status: "dismissed", message, watchId: null }),
      ]),
    );
    expect(await client.sightings.list({ status: "open" })).toEqual([]);
  });

  it("starts no second watch when the link comes again", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    const linked = await client.extractions.link(e.id, { issue: "WT-200" });
    // The runner links again after a crash before its ack, and after the ack.
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toEqual(linked);
    await client.wakeups.ack((await client.wakeups.pending({ team: "WT" }))[0]!.id);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toEqual(linked);
    expect((await call("POST", `/extractions/${e.id}/link`, { issue: "WT-201" })).status).toBe(409);
    const { watches: started, runs } = await startedOn(client);
    expect(started).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(await startedOn(client, "WT-201")).toEqual({ watches: [], runs: [] });
  });

  it("starts no watch when the filing fails, and Scope and Dev work again", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    const w1 = (await client.wakeups.pending({ team: "WT" }))[0]!.id;
    expect(await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." })).toMatchObject({
      status: "unfiled",
      filing: false,
      error: "Linear is down.",
      startedWatchId: null,
    });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
    // Dev after the failed Scope: the new wakeup has the then of Dev.
    expect(await client.extractions.file(e.id, { then: "dev" })).toMatchObject({ filing: true, error: null });
    const w2 = (await client.wakeups.pending({ team: "WT" }))[0]!;
    expect(w2).toMatchObject({ then: "dev" });
    await client.extractions.fail(e.id, { wakeupId: w2.id, error: "Linear is down." });
    // Scope again, and the link starts the scoping watch.
    await client.extractions.file(e.id, { then: "scope" });
    await client.extractions.link(e.id, { issue: "WT-200" });
    expect((await startedOn(client)).runs).toEqual([expect.objectContaining({ kind: "scoping" })]);
  });

  it("starts no watch on a plain File after a failed Scope", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    await client.extractions.file(e.id, { then: "scope" });
    const w2 = (await client.wakeups.pending({ team: "WT" }))[0]!.id;
    await client.extractions.fail(e.id, { wakeupId: w2, error: "Linear is down." });
    await client.extractions.file(e.id);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", startedWatchId: null });
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
  });

  it("links the issue and starts no watch when the issue has an active run", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    // A watch on WT-200 with a queued run blocks a second active run of the issue.
    const blocker = await client.watches.create({ issue: "WT-200" }, { team: "WT" });
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", issue: "WT-200", startedWatchId: null });
    expect((await startedOn(client)).watches).toEqual([expect.objectContaining({ id: blocker.watch.id })]);
  });

  // The run of the other watch ended, but the watch is not done: a second watch on the issue cannot start.
  it("links the issue and starts no watch when the issue has a watch that is not done", async () => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    const other = await client.watches.create({ issue: "WT-200" }, { team: "WT" });
    await client.runs.update(other.run.id, { status: "done" });
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", issue: "WT-200", startedWatchId: null });
    const open = (await client.watches.list({ issue: "WT-200" })).filter((w) => !w.doneAt);
    expect(open).toEqual([expect.objectContaining({ id: other.watch.id })]);
  });

  // The sync stores the new issue closed before the runner links it. The link files the extraction and starts no
  // watch: a 409 would roll back the link, and the runner would link again with no end.
  it.each([
    ["Canceled", { status: "Canceled", closedAt: null }],
    ["a close time", { status: "Scoping", closedAt: "2026-10-02T00:00:00.000Z" }],
  ])("Scope: the link files the extraction and starts no watch when the issue is closed in the store (%s)", async (_, closing) => {
    const { client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    await client.issues.upsert([issueInput({ key: "WT-200", ...closing })]);
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({
      status: "filed",
      issue: "WT-200",
      startedWatchId: null,
    });
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
  });

  // A trigger inserts a rival active run when the link inserts its run, after the check for an active run.
  // The rival is in a watch with no issue. The default rival has the issue of the run and breaks only
  // runs_active_issue_unique. A rival with id "NEW.id" and issue "NULL" breaks only runs_pkey.
  async function race({ id = "'rival'", issue = "NEW.issue" } = {}) {
    // A fresh store: the trigger stays after the reset of the shared store.
    const t = await running({ isolated: true });
    await t.db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w2', NULL, 'WT', '2026-01-01T00:00:00.000Z')`);
    await t.db.execute(
      sql.raw(`CREATE FUNCTION rival() RETURNS trigger AS $$ BEGIN
        INSERT INTO runs (id, watch_id, issue, kind, prompt, status, created_at, updated_at, status_at)
          VALUES (${id}, 'w2', ${issue}, NEW.kind, 'rival', 'queued', NEW.created_at, NEW.updated_at, NEW.status_at);
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await t.db.execute(sql`CREATE TRIGGER rival BEFORE INSERT ON runs FOR EACH ROW WHEN (NEW.issue = 'WT-200' AND NEW.prompt = '') EXECUTE FUNCTION rival()`);
    return t;
  }

  it("links the issue with no watch when a rival active run of the issue comes after the check", async () => {
    const { client, db, run } = await race();
    await client.issues.upsert([issueInput({ key: "WT-200" })]);
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    expect(await client.extractions.link(e.id, { issue: "WT-200" })).toMatchObject({ status: "filed", issue: "WT-200", startedWatchId: null });
    // The savepoint rolls back the watch, the run and the rival. The link dismissed the sighting.
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
    expect((await db.select({ id: watches.id }).from(watches)).map((w) => w.id).sort()).toEqual([run.watchId, "w2"].sort());
    expect(await client.sightings.list()).toEqual([expect.objectContaining({ issue: "WT-200", status: "dismissed", watchId: null })]);
  });

  it("rolls back the link on any other error of the start", async () => {
    const { call, client, run } = await race({ id: "NEW.id", issue: "NULL" });
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(e.id, { then: "scope" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await call("POST", `/extractions/${e.id}/link`, { issue: "WT-200" })).toEqual({ status: 500, body: { error: "internal error" } });
    } finally {
      error.mockRestore();
    }
    expect(await client.watches.extractions(run.watchId!)).toEqual([expect.objectContaining({ status: "unfiled", issue: null, filing: true })]);
    expect(await startedOn(client)).toEqual({ watches: [], runs: [] });
  });

  it("returns 409 for File, Scope and Dev when the watch is done", async () => {
    const { call, client, db, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    // A done watch has no unfiled extraction through the api, so the test sets doneAt in the store.
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, run.watchId!));
    for (const body of [{}, { then: "scope" }, { then: "dev" }]) {
      expect(await call("POST", `/extractions/${e.id}/file`, body)).toEqual({ status: 409, body: { error: "the watch is done" } });
    }
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });

  it("returns 400 for a then other than scope and dev", async () => {
    const { call, client, run } = await running();
    const e = await client.extractions.record({ runId: run.id, ...extraction });
    expect((await call("POST", `/extractions/${e.id}/file`, { then: "merge" })).status).toBe(400);
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
  });
});

describe("fix here", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const other = "fedcba9876543210fedcba9876543210fedcba98";

  // A watch on WT-1 whose run has a worktree and an Agent SDK session, and an unfiled extraction of it.
  async function inWorktree() {
    const t = await running();
    await t.client.runs.update(t.run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const e = await t.client.extractions.record({ runId: t.run.id, ...extraction });
    return { ...t, e };
  }

  const userMessages = async (client: Client, watchId: string) =>
    (await client.watches.messages(watchId)).filter((m) => m.author === "user");

  it("refuses Fix here when the latest run of the watch is an answer run, which does not push (ADR 0025)", async () => {
    const { call, client, db, run, e } = await inWorktree();
    await db.update(runs).set({ kind: "answer" }).where(eq(runs.id, run.id));
    const { status, body } = await call("POST", `/extractions/${e.id}/fix-here`);
    expect(status).toBe(409);
    expect(JSON.stringify(body)).toContain("answer run");
    expect(JSON.stringify(body)).toContain("handoff run");
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled" });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  // The runner refuses the message on a closed issue, so Fix here would only unfile the extraction again (WT-701).
  it.each(["Done", "Canceled"])("refuses Fix here when the issue of the watch is %s in the store", async (status) => {
    const { call, client, run, e } = await inWorktree();
    await client.issues.upsert([issueInput({ key: "WT-1", status })]);
    expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
      status: 409,
      body: { error: "issue WT-1 is closed: file the extraction" },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled" });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("refuses Fix here when the latest run of the watch is stopped: no agent reads the message", async () => {
    const { call, client, run, e } = await inWorktree();
    await client.runs.update(run.id, { status: "waiting" });
    await client.runs.stop(run.id);
    expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
      status: 409,
      body: { error: "the latest run of the watch is stopped" },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled" });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("writes one user message to the watch and makes the extraction fixing", async () => {
    const { call, client, run, e } = await inWorktree();
    const { status, body } = await call("POST", `/extractions/${e.id}/fix-here`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: e.id, status: "fixing", error: null, sha: null, filing: false });
    const messages = await userMessages(client, run.watchId!);
    expect(messages).toEqual([expect.objectContaining({ text: fixHereMessage(e), runId: null })]);
    expect(messages[0]!.text).toContain(e.id);
    expect(messages[0]!.text).toContain(e.title);
    expect(messages[0]!.text).toContain(e.body);
    expect(messages[0]!.text).toContain("fix_extraction");
    // The message resumes the latest run: a chat-reply wakeup for it.
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([
      expect.objectContaining({ reason: "chat-reply", runId: run.id, refId: messages[0]!.id }),
    ]);
    // A fixing extraction is not unfiled.
    expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(0);
  });

  it("clears the error of a filing that failed", async () => {
    const { client, e } = await inWorktree();
    const w1 = await file(client, e.id);
    await client.extractions.fail(e.id, { wakeupId: w1, error: "Linear is down." });
    expect(await client.extractions.fixHere(e.id)).toMatchObject({ status: "fixing", error: null });
  });

  it("returns 409 and writes no message for a filed, dropped, fixing or fixed extraction", async () => {
    const { call, client, run } = await inWorktree();
    const filed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filed.id);
    await client.extractions.link(filed.id, { issue: "WT-200" });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(dropped.id);
    const fixing = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixing.id);
    const fixed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.fixHere(fixed.id);
    await client.extractions.fixed(fixed.id, { runId: run.id, sha });
    const before = await userMessages(client, run.watchId!);
    expect(before).toHaveLength(2);
    for (const [e, status] of [
      [filed, "filed"],
      [dropped, "dropped"],
      [fixing, "fixing"],
      [fixed, "fixed"],
    ] as const) {
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
        status: 409,
        body: { error: `extraction is already ${status}` },
      });
    }
    expect(await userMessages(client, run.watchId!)).toEqual(before);
  });

  it("returns 409 and writes no message for an extraction that the runner files", async () => {
    const { call, client, run, e } = await inWorktree();
    await file(client, e.id);
    expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
      status: 409,
      body: { error: "extraction is already being filed" },
    });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", filing: true });
  });

  it("returns 409 and writes no message when the latest run of the watch has no worktree", async () => {
    const { call, client } = await setup();
    // A scoping run on an issue, and a chat: a chat is read-only (ADR 0019).
    for (const [issue, error] of [
      ["WT-1", "the latest run of the watch has no worktree"],
      [null, "a chat is read-only: file the extraction"],
    ] as const) {
      const run = await agentRun(client, issue);
      await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
      const e = await client.extractions.record({ runId: run.id, ...extraction });
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({ status: 409, body: { error } });
      const messages = run.chatId ? await client.chats.messages(run.chatId) : await client.watches.messages(run.watchId!);
      expect(messages.filter((m) => m.author === "user")).toEqual([]);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled" });
    }
  });

  describe("a queued run with no worktree yet", () => {
    // The dev run is done, and the runner queued the handoff at once: the handoff has no worktree yet.
    async function queuedHandoff() {
      const t = await inWorktree();
      await t.client.runs.update(t.run.id, { status: "done" });
      const handoff = await t.client.watches.startRun(t.run.watchId!, { kind: "handoff", prompt: "" });
      return { ...t, handoff };
    }

    it("accepts Fix here, and the message waits until the run gets its session", async () => {
      const { client, run, e, handoff } = await queuedHandoff();
      expect(await client.extractions.fixHere(e.id)).toMatchObject({ status: "fixing", decidedBy: "user" });
      const messages = await userMessages(client, run.watchId!);
      expect(messages).toEqual([expect.objectContaining({ text: fixHereMessage(e), runId: null })]);
      // No run reads the message yet: the done dev run does not get it, and the handoff has no session.
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
      // The runner claims the handoff and makes its worktree: the handoff has no session yet.
      await client.runs.update(handoff.id, { status: "running", worktree: "/wt/WT-1", branch: "wt-1" });
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
      // The agent of the handoff gets its session: the message goes to it.
      await client.runs.update(handoff.id, { sdkSessionId: "sdk-2" });
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([
        expect.objectContaining({ reason: "chat-reply", runId: handoff.id, refId: messages[0]!.id }),
      ]);
    });

    it("accepts Fix here while the runner sets up the claimed run, before it writes the worktree", async () => {
      const { client, run, e, handoff } = await queuedHandoff();
      expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: handoff.id, status: "running", worktree: null, sdkSessionId: null });
      expect(await client.extractions.fixHere(e.id)).toMatchObject({ status: "fixing", decidedBy: "user" });
      const messages = await userMessages(client, run.watchId!);
      expect(messages).toEqual([expect.objectContaining({ text: fixHereMessage(e), runId: null })]);
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
      await client.runs.update(handoff.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-2" });
      expect(await client.wakeups.pending({ team: "WT" })).toEqual([
        expect.objectContaining({ reason: "chat-reply", runId: handoff.id, refId: messages[0]!.id }),
      ]);
    });

    // Each kind of run, queued with no worktree: only a kind that the runner starts in the worktree of the issue
    // takes Fix here. An answer run has its own error. A null kind is refused: the runner picks its kind at the claim.
    const answerError = "the latest run of the watch is an answer run, which does not push: file the extraction, or fix it in a handoff run";
    const verdicts: [RunKind | null, string | null][] = [
      ["dev", null],
      ["handoff", null],
      ["merge", null],
      ["answer", answerError],
      ["scoping", "the latest run of the watch has no worktree"],
      ["review", "the latest run of the watch has no worktree"],
      ["chat", "the latest run of the watch has no worktree"],
      ["ops", "the latest run of the watch has no worktree"],
      ["check", "the latest run of the watch has no worktree"],
      [null, "the latest run of the watch has no worktree"],
    ];
    it("fixHereKindBlock has a verdict for each kind of run", () => {
      expect(new Set(verdicts.map(([kind]) => kind))).toEqual(new Set([...RunKind.options, null]));
      for (const [kind, error] of verdicts) expect.soft(fixHereKindBlock(kind), String(kind)).toBe(error);
    });
    // The route gives the verdict: one accepted kind, the answer run, and a kind with no worktree.
    for (const [kind, error] of verdicts.filter(([kind]) => kind === "dev" || kind === "answer" || kind === null)) {
      it(`${error ? "refuses" : "accepts"} Fix here when the queued run is of kind ${kind}`, async () => {
        const { call, client, db, run, e, handoff } = await queuedHandoff();
        await db.update(runs).set({ kind }).where(eq(runs.id, handoff.id));
        const { status, body } = await call("POST", `/extractions/${e.id}/fix-here`);
        if (error) {
          expect({ status, body }).toEqual({ status: 409, body: { error } });
          expect(await userMessages(client, run.watchId!)).toEqual([]);
        } else {
          expect(status).toBe(200);
          expect(body).toMatchObject({ status: "fixing" });
        }
      });
    }

    // The run ends before its agent gets a session: no agent read the Fix here message. The next run can be an
    // answer run, which does not push (ADR 0025), or a run with no worktree.
    const ends: [string, (client: Client, id: string) => Promise<unknown>][] = [
      ["a setup step of the claim fails", (client, id) => client.runs.update(id, { status: "failed", error: "no PR" })],
      ["the user stops it", (client, id) => client.runs.stop(id)],
      [
        "it fails at the interrupt limit",
        async (client, id) => {
          for (let i = 0; i < INTERRUPT_LIMIT; i++) {
            await client.runs.interrupt(id, "The runner stopped.");
            for (const w of (await client.wakeups.pending({ team: "WT" })).filter((w) => w.runId === id)) await client.wakeups.ack(w.id);
            await client.runs.update(id, { status: "running", error: null });
          }
          expect(await client.runs.interrupt(id, "The runner stopped.")).toMatchObject({ status: "failed", sdkSessionId: null });
        },
      ],
    ];
    for (const [end, endRun] of ends) {
      for (const next of ["answer", "scoping"] as const) {
        it(`withdraws the message and unfiles the extraction when ${end}, and the next ${next} run gets no message`, async () => {
          const { client, run, e, handoff } = await queuedHandoff();
          await client.extractions.fixHere(e.id);
          const [message] = await userMessages(client, run.watchId!);
          await client.runs.update(handoff.id, { status: "running" });
          await endRun(client, handoff.id);
          expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
          expect(await userMessages(client, run.watchId!)).toEqual([expect.objectContaining({ id: message!.id, withdrawnAt: expect.any(String) })]);
          const later = await client.watches.startRun(run.watchId!, { kind: next, prompt: "More." });
          await client.runs.update(later.id, { status: "running", sdkSessionId: "sdk-3" });
          expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply" && w.refId === message!.id)).toEqual([]);
        });
      }
    }

    it("keeps a Fix here message that a run with a session got, when the next run ends with no session", async () => {
      const { client, run, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      const [wakeup] = await client.wakeups.pending({ team: "WT" });
      await client.wakeups.ack(wakeup!.id);
      await client.runs.update(run.id, { status: "done" });
      const handoff = await client.watches.startRun(run.watchId!, { kind: "handoff", prompt: "" });
      await client.runs.update(handoff.id, { status: "running" });
      await client.runs.update(handoff.id, { status: "failed", error: "no PR" });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      expect(await userMessages(client, run.watchId!)).toEqual([expect.objectContaining({ withdrawnAt: null })]);
    });

    it("withdraws the Fix here message when the user stops the run in the setup of its turn: no agent got it", async () => {
      const { client, db, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "waiting" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply");
      // The runner locks the turn of the wakeup, and the user stops the run before the agent starts: no ack.
      await client.runs.update(run.id, { status: "running", wakeupId: wakeup!.id, runner: randomUUID() });
      await client.runs.stop(run.id);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
      const [message] = await userMessages(client, run.watchId!);
      expect(message).toMatchObject({ withdrawnAt: expect.any(String) });
      const [acked] = await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id));
      expect(acked).toMatchObject({ ackedAt: expect.any(String), delivered: false });
      // No later run of the watch gets the withdrawn message, also not an answer run or a scoping run.
      for (const kind of ["answer", "scoping"] as const) {
        const later = await client.watches.startRun(run.watchId!, { kind, prompt: "More." });
        await client.runs.update(later.id, { status: "running", sdkSessionId: `sdk-${kind}` });
        expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply" && w.refId === message!.id)).toEqual([]);
        expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled" });
        await client.runs.update(later.id, { status: "done" });
      }
    });

    it("keeps the Fix here message when the user stops the run after the runner acked it", async () => {
      const { client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "waiting" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply");
      // The runner locks the turn of the wakeup and acks it when the agent starts. Then the user stops the run.
      await client.runs.update(run.id, { status: "running", wakeupId: wakeup!.id, runner: randomUUID() });
      await client.wakeups.ack(wakeup!.id);
      await client.runs.stop(run.id);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      const [message] = await userMessages(client, run.watchId!);
      expect(message).toMatchObject({ withdrawnAt: null });
      const later = await client.watches.startRun(run.watchId!, { kind: "answer", prompt: "More." });
      await client.runs.update(later.id, { status: "running", sdkSessionId: "sdk-answer" });
      expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply" && w.refId === message!.id)).toEqual([]);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
    });

    it("keeps the waiting Fix here message of the latest run when an older run with no session gets an update", async () => {
      const { client, run, e, handoff: a } = await queuedHandoff();
      // Run A ends failed with no session, and the queued handoff B follows it. Fix here waits for B.
      await client.runs.update(a.id, { status: "running" });
      await client.runs.update(a.id, { status: "failed", error: "no PR" });
      const b = await client.watches.startRun(run.watchId!, { kind: "handoff", prompt: "" });
      await client.extractions.fixHere(e.id);
      const [message] = await userMessages(client, run.watchId!);
      // A later write to A, with no status: A is not the latest run, so the message of B stays.
      await client.runs.update(a.id, { error: "no PR, and no retry" });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      expect(await userMessages(client, run.watchId!)).toEqual([expect.objectContaining({ id: message!.id, withdrawnAt: null })]);
      await client.runs.update(b.id, { status: "running", worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-2" });
      expect((await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply")).toEqual([
        expect.objectContaining({ runId: b.id, refId: message!.id }),
      ]);
    });

    it("refuses Fix here when the latest run ended before its agent started", async () => {
      const { call, client, run, e, handoff } = await queuedHandoff();
      await client.runs.update(handoff.id, { status: "running", worktree: "/wt/WT-1", branch: "wt-1" });
      await client.runs.update(handoff.id, { status: "failed", error: "the agent did not start" });
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
        status: 409,
        body: { error: "the latest run of the watch ended before its agent started" },
      });
      expect(await userMessages(client, run.watchId!)).toEqual([]);
    });

    it("refuses Fix here when the queued run is an answer run", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.watches.startRun(run.watchId!, { kind: "answer", prompt: "" });
      const { status, body } = await call("POST", `/extractions/${e.id}/fix-here`);
      expect(status).toBe(409);
      expect(JSON.stringify(body)).toContain("answer run");
      expect(await userMessages(client, run.watchId!)).toEqual([]);
    });

    it("refuses Fix here when the run is stopped before it gets its worktree", async () => {
      const { call, client, run, e, handoff } = await queuedHandoff();
      // Only a claimed run can be stopped: the user stops the handoff while the runner makes its worktree.
      await client.runs.update(handoff.id, { status: "running" });
      await client.runs.stop(handoff.id);
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
        status: 409,
        body: { error: "the latest run of the watch is stopped" },
      });
      expect(await userMessages(client, run.watchId!)).toEqual([]);
    });

    it("refuses Fix here after the merge of the PR of the watch", async () => {
      const { call, client, run, e } = await queuedHandoff();
      const pr = "https://github.com/buzdyk/watchtower/pull/9";
      await client.watches.setPr(run.watchId!, { prUrl: pr });
      await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt: "2026-10-28T09:00:00.000Z" });
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({ status: 409, body: { error: "the PR of the watch merged" } });
      expect(await userMessages(client, run.watchId!)).toEqual([]);
    });

    it("refuses Fix here when the queued run gets no worktree, for example a scoping run", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
        status: 409,
        body: { error: "the latest run of the watch has no worktree" },
      });
    });
  });

  // A fix after the merge of the PR goes to a merged branch (ADR 0016).
  it("returns 409 and writes no message after the merge of the PR of the watch", async () => {
    const { call, client, run, e } = await inWorktree();
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    await client.watches.setPr(run.watchId!, { prUrl: pr });
    await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt: "2026-10-28T09:00:00.000Z" });
    expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({
      status: 409,
      body: { error: "the PR of the watch merged" },
    });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
  });

  it("looks at the latest run of the watch, not at the run of the extraction", async () => {
    const { call, client, run, e } = await inWorktree();
    await client.runs.update(run.id, { status: "done" });
    const later = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
    expect((await call("POST", `/extractions/${e.id}/fix-here`)).status).toBe(409);
    await client.runs.update(later.id, { worktree: "/wt/WT-1-b" });
    expect(await client.extractions.fixHere(e.id)).toMatchObject({ status: "fixing" });
  });

  it("returns 409 when the watch is done", async () => {
    const { call, client, db, run, e } = await inWorktree();
    // A done watch has no unfiled extraction through the api, so the test sets doneAt in the store.
    await db.update(watches).set({ doneAt: new Date().toISOString() }).where(eq(watches.id, run.watchId!));
    expect(await call("POST", `/extractions/${e.id}/fix-here`)).toEqual({ status: 409, body: { error: "the watch is done" } });
    expect(await userMessages(client, run.watchId!)).toEqual([]);
  });

  it("marks a fixing extraction fixed with the sha, and a repeat call with the same sha changes nothing", async () => {
    const { call, client, run, e } = await inWorktree();
    await client.extractions.fixHere(e.id);
    const first = await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ id: e.id, status: "fixed", sha });
    const again = await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha });
    expect(again).toEqual(first);
    expect(await client.watches.extractions(run.watchId!)).toEqual([first.body]);
  });

  it("returns 409 for a fixed of an extraction that is not fixing, or fixed with another sha", async () => {
    const { call, client, run, e } = await inWorktree();
    expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).toEqual({
      status: 409,
      body: { error: "extraction is unfiled, not fixing" },
    });
    const dropped = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.drop(dropped.id);
    expect((await call("POST", `/extractions/${dropped.id}/fixed`, { runId: run.id, sha })).status).toBe(409);
    const filed = await client.extractions.record({ runId: run.id, ...extraction });
    await client.extractions.file(filed.id);
    await client.extractions.link(filed.id, { issue: "WT-200" });
    expect((await call("POST", `/extractions/${filed.id}/fixed`, { runId: run.id, sha })).status).toBe(409);
    await client.extractions.fixHere(e.id);
    await client.extractions.fixed(e.id, { runId: run.id, sha });
    expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha: other })).toEqual({
      status: 409,
      body: { error: `extraction is already fixed in ${sha}` },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixed", sha });
  });

  it("returns 409 for a fixed from a run of another watch", async () => {
    const { call, client, e } = await inWorktree();
    await client.extractions.fixHere(e.id);
    const stranger = await agentRun(client, "WT-2");
    expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: stranger.id, sha })).toEqual({
      status: 409,
      body: { error: "the run is not a run of the watch of the extraction" },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing", sha: null });
  });

  it("returns 400 for a fixed without a full sha, and 404 for an unknown extraction or run", async () => {
    const { call, client, run, e } = await inWorktree();
    await client.extractions.fixHere(e.id);
    expect((await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha: "abc1234" })).status).toBe(400);
    expect((await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id })).status).toBe(400);
    expect((await call("POST", "/extractions/missing/fixed", { runId: run.id, sha })).status).toBe(404);
    expect((await call("POST", `/extractions/${e.id}/fixed`, { runId: "missing", sha })).status).toBe(404);
    expect((await call("POST", "/extractions/missing/fix-here")).status).toBe(404);
  });

  it("does not block Mark done with a fixing extraction: only the message does, until the agent reads it", async () => {
    const { call, client, run, e } = await inWorktree();
    await client.runs.update(run.id, { status: "done" });
    await client.extractions.fixHere(e.id);
    expect(await call("POST", `/watches/${run.watchId}/done`)).toEqual({
      status: 409,
      body: { error: "a message waits for the agent" },
    });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.wakeups.ack(wakeup!.id);
    expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
    expect(await client.watches.done(run.watchId!)).toMatchObject({ id: run.watchId });
  });

  describe("back to unfiled", () => {
    it("ends a fix that does not come: the fixing extraction goes back to unfiled, then drop, file and fix here work again", async () => {
      const { call, client, run, e } = await inWorktree();
      const second = await client.extractions.record({ runId: run.id, ...extraction, title: "Second" });
      const third = await client.extractions.record({ runId: run.id, ...extraction, title: "Third" });
      // The latest run R1 is a done dev run with a worktree and a session.
      await client.runs.update(run.id, { status: "done" });
      for (const x of [e, second, third]) await client.extractions.fixHere(x.id);
      const wakeups = await client.wakeups.pending({ team: "WT" });
      expect(wakeups).toHaveLength(3);
      // The user starts a scoping run R2 with no worktree. The runner cannot resume R1 and gives the
      // messages back. They go to R2, and R2 reads them. Nothing calls fix_extraction.
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      for (const w of wakeups) await client.wakeups.ack(w.id, { delivered: false });
      const given = await client.wakeups.pending({ team: "WT" });
      expect(given.map((w) => w.runId)).toEqual([r2.id, r2.id, r2.id]);
      for (const w of given) await client.wakeups.ack(w.id);
      // The extractions stay fixing, and drop, file and fix here give 409.
      expect((await call("POST", `/extractions/${e.id}/drop`)).status).toBe(409);
      expect((await call("POST", `/extractions/${e.id}/file`, {})).status).toBe(409);
      expect((await call("POST", `/extractions/${e.id}/fix-here`)).status).toBe(409);
      expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(0);

      for (const x of [e, second, third]) {
        const { status, body } = await call("POST", `/extractions/${x.id}/unfix`);
        expect(status).toBe(200);
        expect(body).toMatchObject({ id: x.id, status: "unfiled", error: null, sha: null, filing: false });
      }
      expect(unfiled(await client.watches.extractions(run.watchId!))).toBe(3);
      expect(await client.extractions.drop(e.id)).toMatchObject({ status: "dropped" });
      expect(await client.extractions.file(second.id)).toMatchObject({ status: "unfiled", filing: true });
      await client.runs.update(r2.id, { worktree: "/wt/WT-1-b" });
      expect(await client.extractions.fixHere(third.id)).toMatchObject({ status: "fixing" });
    });

    it("clears the error", async () => {
      const { client, db, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      await db.update(extractions).set({ error: "An old error." }).where(eq(extractions.id, e.id));
      expect(await client.extractions.unfix(e.id)).toMatchObject({ status: "unfiled", error: null });
    });

    it("returns 409 for an unfiled, filing, filed, dropped or fixed extraction, also for a repeat call", async () => {
      const { call, client, run, e } = await inWorktree();
      const filing = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.file(filing.id);
      const filed = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.file(filed.id);
      await client.extractions.link(filed.id, { issue: "WT-200" });
      const dropped = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.drop(dropped.id);
      const fixed = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.fixHere(fixed.id);
      await client.extractions.fixed(fixed.id, { runId: run.id, sha });
      const repeat = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.fixHere(repeat.id);
      await client.extractions.unfix(repeat.id);
      for (const [x, status] of [
        [e, "unfiled"],
        [filing, "unfiled"],
        [filed, "filed"],
        [dropped, "dropped"],
        [fixed, "fixed"],
        [repeat, "unfiled"],
      ] as const) {
        expect(await call("POST", `/extractions/${x.id}/unfix`)).toEqual({
          status: 409,
          body: { error: `extraction is ${status}, not fixing` },
        });
      }
      expect(await client.extractions.get(filing.id)).toMatchObject({ status: "unfiled", filing: true });
      expect(await client.extractions.get(fixed.id)).toMatchObject({ status: "fixed", sha });
      expect((await call("POST", "/extractions/missing/unfix")).status).toBe(404);
    });

    it("gives 409 to a late fix_extraction", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      await client.extractions.unfix(e.id);
      expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).toEqual({
        status: 409,
        body: { error: "extraction is unfiled, not fixing" },
      });
    });

    // The withdrawnAt of the one user message of the watch: the Fix here message.
    const withdrawnAt = async (client: Client, watchId: string) => (await userMessages(client, watchId))[0]!.withdrawnAt;
    const chatReplies = async (client: Client) => (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply");

    it("withdraws the Fix here message that the runner gave back, so Mark done works and no run gets it (WT-438)", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      // The runner cannot resume the run and gives the message back. It waits for a run again.
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id, { delivered: false });
      expect(await call("POST", `/watches/${run.watchId}/done`)).toEqual({
        status: 409,
        body: { error: "a message waits for the agent" },
      });
      await client.extractions.unfix(e.id);
      expect(await withdrawnAt(client, run.watchId!)).not.toBeNull();
      // A next run gets a session, and the waiting messages go to it. The withdrawn message does not.
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      expect(await chatReplies(client)).toEqual([]);
      await client.runs.update(r2.id, { status: "done" });
      // The unfiled extraction blocks Mark done for its own reason, so the user drops it.
      await client.extractions.drop(e.id);
      expect((await call("POST", `/watches/${run.watchId}/done`)).status).toBe(200);
    });

    it("withdraws the Fix here message when no run had a session, and a run that gets a session later does not get it", async () => {
      const { client, run } = await running();
      await client.runs.update(run.id, { worktree: "/wt/WT-1", branch: "wt-1" });
      const e = await client.extractions.record({ runId: run.id, ...extraction });
      await client.extractions.fixHere(e.id);
      expect(await chatReplies(client)).toEqual([]);
      await client.extractions.unfix(e.id);
      expect(await withdrawnAt(client, run.watchId!)).not.toBeNull();
      await client.runs.update(run.id, { sdkSessionId: "sdk-1" });
      expect(await chatReplies(client)).toEqual([]);
    });

    it("acks the chat-reply wakeup that waits with delivered false, so the runner does not pick it up", async () => {
      const { client, db, run, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      await client.extractions.unfix(e.id);
      expect(await chatReplies(client)).toEqual([]);
      expect(await withdrawnAt(client, run.watchId!)).not.toBeNull();
      const [row] = await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id));
      expect(row).toMatchObject({ delivered: false, ackedAt: expect.any(String) });
      expect((await client.inProgress.list()).find((w) => w.id === run.watchId)).toMatchObject({ messageWaits: false });
    });

    it("keeps the Fix here message that a wakeup delivered", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id);
      await client.extractions.unfix(e.id);
      expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      expect((await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).status).toBe(409);
    });

    it("keeps the Fix here message whose turn the runner locked before the ack of the wakeup (WT-438)", async () => {
      const { client, db, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "waiting" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      // The runner locks the turn of the wakeup, and acks it later in the turn.
      await client.runs.update(run.id, { status: "running", wakeupId: wakeup!.id, runner: randomUUID() });
      await client.extractions.unfix(e.id);
      expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      expect(await chatReplies(client)).toEqual([expect.objectContaining({ id: wakeup!.id })]);
      await client.wakeups.ack(wakeup!.id);
      expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      const [row] = await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id));
      expect(row).toMatchObject({ delivered: true });
    });

    it("changes no message for a Fix here from before fixMessageId", async () => {
      const { client, db, run, e } = await inWorktree();
      await client.extractions.fixHere(e.id);
      await db.update(extractions).set({ fixMessageId: null }).where(eq(extractions.id, e.id));
      await client.extractions.unfix(e.id);
      expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      expect(await chatReplies(client)).toHaveLength(1);
    });

    it("gives a withdrawn message to no run on a later give back", async () => {
      const { client, db, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      // r2 gets its session while the wakeup of run waits, so r2 gets no wakeup of the message now.
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      await client.extractions.unfix(e.id);
      expect(await chatReplies(client)).toEqual([]);
      // Unfix acked the wakeup, so the runner cannot give the message back through the ack route. The test
      // calls giveBackMessage.
      const [message] = await userMessages(client, run.watchId!);
      await db.transaction((tx) => giveBackMessage(tx, { runId: run.id }, message!.id));
      expect(await chatReplies(client)).toEqual([]);
    });

    it("keeps a withdrawn message out of the dialog of a later hint", async () => {
      const { client, db, run, e } = await inWorktree();
      // A hint waits for the issue of the watch.
      await client.issues.upsert([issueInput({ key: "WT-1" })]);
      await client.extractions.fixHere(e.id);
      await client.extractions.unfix(e.id);
      const e2 = await client.extractions.record({ runId: run.id, ...extraction, title: "Log the sync errors" });
      // A later createdAt than the Fix here message, also when the two rows get the same millisecond.
      await db.update(extractions).set({ createdAt: "2099-01-01T00:00:00.000Z" }).where(eq(extractions.id, e2.id));
      const hint = (await client.extractions.pendingHints(EXTRACTION_QUESTION, "WT")).find((h) => h.extractionId === e2.id);
      expect(hint!.dialog.map((m) => m.text)).not.toContain(fixHereMessage(e));
      expect(hint!.dialog.some((m) => m.text.includes("Fix the extraction"))).toBe(false);
    });

    it("returns 409 on a done watch, and works after the user reopens the watch", async () => {
      const { call, client, run, e } = await inWorktree();
      // A reopen needs the issue in the issue store.
      await client.issues.upsert([issueInput({ key: "WT-1" })]);
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await client.wakeups.pending({ team: "WT" });
      await client.wakeups.ack(wakeup!.id);
      await client.watches.done(run.watchId!);
      expect(await call("POST", `/extractions/${e.id}/unfix`)).toEqual({ status: 409, body: { error: "the watch is done" } });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      await client.watches.reopen(run.watchId!);
      expect(await client.extractions.unfix(e.id)).toMatchObject({ status: "unfiled" });
      // The unfiled extraction blocks Mark done again.
      expect(await call("POST", `/watches/${run.watchId}/done`)).toEqual({
        status: 409,
        body: { error: "the watch has 1 unfiled extraction" },
      });
    });
  });

  // The runner refused a chat-reply wakeup because the issue of its run is closed or the runner cannot read it. The ack
  // has refused true, and the api decides under its write lock (WT-701).
  describe("a refused chat-reply", () => {
    const chatReplies = async (client: Client) => (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply");
    const waits = async (client: Client, watchId: string) => (await client.inProgress.list()).find((w) => w.id === watchId)?.messageWaits;

    it("withdraws the Fix here message when the run is the latest, so the extraction is unfiled and Mark done reports it", async () => {
      const { call, client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id, { delivered: false, refused: true });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
      expect((await userMessages(client, run.watchId!))[0]!.withdrawnAt).not.toBeNull();
      expect(await chatReplies(client)).toEqual([]);
      expect(await waits(client, run.watchId!)).toBe(false);
      expect(await call("POST", `/watches/${run.watchId}/done`)).toEqual({
        status: 409,
        body: { error: "the watch has 1 unfiled extraction" },
      });
    });

    it("gives the message back with no refused flag, as for an older runner: the extraction stays fixing and the message waits", async () => {
      const { client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id, { delivered: false });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      expect((await userMessages(client, run.watchId!))[0]!.withdrawnAt).toBeNull();
      expect(await waits(client, run.watchId!)).toBe(true);
    });

    // The later run starts after the runner read the issue and before its ack: the api reads it under the write lock.
    it("gives the message back to a later run with a session, which gets a chat-reply wakeup", async () => {
      const { client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      await client.wakeups.ack(wakeup!.id, { delivered: false, refused: true });
      expect((await chatReplies(client)).map((w) => w.runId)).toEqual([r2.id]);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      expect((await userMessages(client, run.watchId!))[0]!.withdrawnAt).toBeNull();
    });

    it("keeps the message for a queued later run, which gets it with its session", async () => {
      const { client, run, e } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.extractions.fixHere(e.id);
      const [wakeup] = await chatReplies(client);
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.wakeups.ack(wakeup!.id, { delivered: false, refused: true });
      expect(await chatReplies(client)).toEqual([]);
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      expect(await waits(client, run.watchId!)).toBe(true);
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      expect((await chatReplies(client)).map((w) => w.runId)).toEqual([r2.id]);
    });

    // A stopped run does not resume, also with a session, so no run reads the message.
    it("withdraws a user message when the user stopped the later run, also with a session", async () => {
      const { client, run } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.watches.addMessage(run.watchId!, { text: "Fix the typo." });
      const [wakeup] = await chatReplies(client);
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "running", sdkSessionId: "sdk-2" });
      await client.runs.stop(r2.id);
      await client.wakeups.ack(wakeup!.id, { delivered: false, refused: true });
      expect((await userMessages(client, run.watchId!)).find((m) => m.text === "Fix the typo.")!.withdrawnAt).not.toBeNull();
      expect(await chatReplies(client)).toEqual([]);
      expect(await waits(client, run.watchId!)).toBe(false);
    });

    // WT-898: the claim of the later run failed with no session, so no run reads the message.
    it("withdraws a user message when the later run failed with no session, so the message does not block Mark done", async () => {
      const { call, client, run } = await inWorktree();
      await client.runs.update(run.id, { status: "done" });
      await client.watches.addMessage(run.watchId!, { text: "Fix the typo." });
      const [wakeup] = await chatReplies(client);
      const r2 = await client.watches.startRun(run.watchId!, { kind: "scoping", prompt: "Scope more." });
      await client.runs.update(r2.id, { status: "failed", error: "WT-1 is Done. A scoping run needs an open issue." });
      await client.wakeups.ack(wakeup!.id, { delivered: false, refused: true });
      expect((await userMessages(client, run.watchId!)).find((m) => m.text === "Fix the typo.")!.withdrawnAt).not.toBeNull();
      expect(await chatReplies(client)).toEqual([]);
      expect(await waits(client, run.watchId!)).toBe(false);
      // The extraction of inWorktree is unfiled, so Mark done reports it, and not the message.
      expect(await call("POST", `/watches/${run.watchId}/done`)).toEqual({
        status: 409,
        body: { error: "the watch has 1 unfiled extraction" },
      });
    });
  });

  // A fix after the merge of the PR is not in the PR and not on main (WT-595).
  describe("after the merge of the PR", () => {
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const mergedAt = "2026-10-28T09:00:00.000Z";
    const chatReplies = async (client: Client) => (await client.wakeups.pending({ team: "WT" })).filter((w) => w.reason === "chat-reply");
    const withdrawnAt = async (client: Client, watchId: string) => (await userMessages(client, watchId))[0]!.withdrawnAt;

    // A watch with a PR, and an extraction of it that is fixing.
    async function fixing() {
      const t = await inWorktree();
      await t.client.watches.setPr(t.run.watchId!, { prUrl: pr });
      await t.client.extractions.fixHere(t.e.id);
      return t;
    }

    it("refuses a fixed when the watch has prMergedAt, and the extraction stays fixing", async () => {
      const { call, client, db, run, e } = await fixing();
      // The merge unfixes the extraction of an open watch. The test sets prMergedAt in the store: the state of a watch
      // that the user marked done before the merge and then reopened.
      await db.update(watches).set({ prMergedAt: mergedAt }).where(eq(watches.id, run.watchId!));
      expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).toEqual({
        status: 409,
        body: { error: "the PR of the watch merged" },
      });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing", sha: null, decidedBy: "user" });
    });

    it("gives a repeat fixed with the same sha the extraction as it is, also after the merge", async () => {
      const { call, client, run, e } = await fixing();
      const first = await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha });
      expect(first.body).toMatchObject({ status: "fixed", sha });
      await client.runs.update(run.id, { status: "done" });
      await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).toEqual(first);
      expect(await client.extractions.get(e.id)).toEqual(first.body);
    });

    it("sets a fixing extraction back to unfiled when it stores the merge, and withdraws the message that no agent got", async () => {
      const { client, db, run, e } = await fixing();
      await client.runs.update(run.id, { status: "done" });
      const [wakeup] = await chatReplies(client);
      const { watch, blocked } = await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(watch).toMatchObject({ prMergedAt: mergedAt, doneAt: null });
      // The unfiled check is the only block: the runner files the extraction as a leftover (ADR 0016).
      expect(blocked).toBe("the watch has 1 unfiled extraction");
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null, error: null });
      expect(await withdrawnAt(client, run.watchId!)).not.toBeNull();
      expect(await chatReplies(client)).toEqual([]);
      const [row] = await db.select().from(wakeups).where(eq(wakeups.id, wakeup!.id));
      expect(row).toMatchObject({ delivered: false, ackedAt: expect.any(String) });
    });

    it("keeps the message that the agent got, and a late fixed gets 409", async () => {
      const { call, client, run, e } = await fixing();
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id);
      // The turn of the message runs: the active run is the block, so the runner files nothing yet.
      const { blocked } = await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(blocked).toBe("the watch has a queued, running, waiting or interrupted run");
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
      expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      expect(await call("POST", `/extractions/${e.id}/fixed`, { runId: run.id, sha })).toEqual({
        status: 409,
        body: { error: "extraction is unfiled, not fixing" },
      });
    });

    it("changes no extraction when mergeDoneAt is already set, or the user marked the watch done", async () => {
      for (const set of [{ mergeDoneAt: mergedAt, prMergedAt: mergedAt, doneAt: mergedAt }, { doneAt: mergedAt }]) {
        const { client, db, run, e } = await fixing();
        await client.runs.update(run.id, { status: "done" });
        await db.update(watches).set(set).where(eq(watches.id, run.watchId!));
        await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
        expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing", decidedBy: "user" });
        expect(await withdrawnAt(client, run.watchId!)).toBeNull();
      }
    });

    it("unfixes the extraction of an open watch when prMergedAt is already set", async () => {
      // The merge unfixes the extraction of an open watch. The test sets prMergedAt in the store: the state of a watch
      // that the user marked done before the merge and then reopened.
      const { client, db, run, e } = await fixing();
      await client.runs.update(run.id, { status: "done" });
      await db.update(watches).set({ prMergedAt: mergedAt }).where(eq(watches.id, run.watchId!));
      const { blocked } = await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(blocked).toBe("the watch has 1 unfiled extraction");
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null });
      expect(await withdrawnAt(client, run.watchId!)).not.toBeNull();
    });

    it("unfixes the extraction when the user marked the watch done before the merge and reopens it", async () => {
      const { client, run, e } = await fixing();
      const [wakeup] = await chatReplies(client);
      await client.wakeups.ack(wakeup!.id);
      await client.runs.update(run.id, { status: "done" });
      await client.watches.done(run.watchId!);
      const first = await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(first.watch).toMatchObject({ prMergedAt: mergedAt, mergeDoneAt: null });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "fixing" });
      await client.watches.reopen(run.watchId!);
      const { watch, blocked } = await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      expect(blocked).toBe("the watch has 1 unfiled extraction");
      expect(watch).toMatchObject({ doneAt: null, mergeDoneAt: null });
      expect(await client.extractions.get(e.id)).toMatchObject({ status: "unfiled", decidedBy: null, error: null });
    });

    it("unfixes only the fixing extractions of the merged watch", async () => {
      // Watch A has two fixing extractions, and watch B in the same store has one.
      const { client, run, e } = await fixing();
      const second = await client.extractions.record({ runId: run.id, ...extraction, title: "second" });
      await client.extractions.fixHere(second.id);
      await client.runs.update(run.id, { status: "done" });
      const runB = await agentRun(client, "WT-2");
      await client.runs.update(runB.id, { worktree: "/wt/WT-2", branch: "wt-2", sdkSessionId: "sdk-2" });
      const eB = await client.extractions.record({ runId: runB.id, ...extraction });
      await client.extractions.fixHere(eB.id);
      await client.watches.merged(run.watchId!, { prUrl: pr, mergedAt });
      for (const id of [e.id, second.id]) expect(await client.extractions.get(id)).toMatchObject({ status: "unfiled", decidedBy: null });
      expect((await userMessages(client, run.watchId!)).map((m) => m.withdrawnAt)).toEqual([expect.any(String), expect.any(String)]);
      expect(await client.extractions.get(eB.id)).toMatchObject({ status: "fixing", decidedBy: "user" });
      expect(await withdrawnAt(client, runB.watchId!)).toBeNull();
    });
  });
});

describe("the list of all the extractions", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const open = ["unfiled", "fixing"] as const;
  const processed = ["filed", "dropped", "fixed"] as const;

  // A watch on WT-1 whose run has a worktree, so Fix here works.
  async function inWorktree() {
    const t = await running();
    await t.client.runs.update(t.run.id, { worktree: "/wt/WT-1", branch: "wt-1", sdkSessionId: "sdk-1" });
    const record = (title: string) => t.client.extractions.record({ runId: t.run.id, ...extraction, title });
    // Sets the times of the row, so a test sets the order.
    const at = (id: string, times: { createdAt?: string; decidedAt?: string | null }) =>
      t.db.update(extractions).set(times).where(eq(extractions.id, id));
    return { ...t, record, at };
  }

  const titles = (page: { items: { title: string }[] }) => page.items.map((e) => e.title);

  it("Open: unfiled first, then fixing, newest createdAt first in each, then the newest seq", async () => {
    const { client, record, at } = await inWorktree();
    const fixOld = await record("fixing old");
    const fixNew = await record("fixing new");
    const old = await record("unfiled old");
    const same1 = await record("unfiled same 1");
    const same2 = await record("unfiled same 2");
    const dropped = await record("dropped");
    await client.extractions.fixHere(fixOld.id);
    await client.extractions.fixHere(fixNew.id);
    await client.extractions.drop(dropped.id);
    await at(fixOld.id, { createdAt: "2026-10-20T08:00:00.000Z" });
    await at(fixNew.id, { createdAt: "2026-10-20T12:00:00.000Z" });
    await at(old.id, { createdAt: "2026-10-20T09:00:00.000Z" });
    await at(same1.id, { createdAt: "2026-10-20T10:00:00.000Z" });
    await at(same2.id, { createdAt: "2026-10-20T10:00:00.000Z" });
    expect(titles(await client.extractions.list({ status: [...open] }))).toEqual([
      "unfiled same 2",
      "unfiled same 1",
      "unfiled old",
      "fixing new",
      "fixing old",
    ]);
  });

  it("Processed: newest decidedAt first, then the newest seq, not by createdAt", async () => {
    const { client, run, record, at } = await inWorktree();
    const a = await record("dropped first");
    const b = await record("filed");
    const c = await record("fixed");
    const d = await record("dropped same");
    await record("unfiled");
    await client.extractions.drop(a.id);
    await client.extractions.file(b.id);
    await client.extractions.link(b.id, { issue: "WT-9" });
    await client.extractions.fixHere(c.id);
    await client.extractions.fixed(c.id, { runId: run.id, sha });
    await client.extractions.drop(d.id);
    await at(a.id, { createdAt: "2026-10-20T12:00:00.000Z", decidedAt: "2026-10-21T08:00:00.000Z" });
    await at(b.id, { createdAt: "2026-10-20T08:00:00.000Z", decidedAt: "2026-10-21T12:00:00.000Z" });
    await at(c.id, { createdAt: "2026-10-20T09:00:00.000Z", decidedAt: "2026-10-21T10:00:00.000Z" });
    await at(d.id, { createdAt: "2026-10-20T07:00:00.000Z", decidedAt: "2026-10-21T10:00:00.000Z" });
    const page = await client.extractions.list({ status: [...processed] });
    expect(titles(page)).toEqual(["filed", "dropped same", "fixed", "dropped first"]);
    expect(page.items.map((e) => [e.status, e.issue, e.sha])).toEqual([
      ["filed", "WT-9", null],
      ["dropped", null, null],
      ["fixed", null, sha],
      ["dropped", null, null],
    ]);
  });

  it("gives pages of at most limit rows: next is the cursor of the last row while more rows come, then null", async () => {
    const { client, record, at } = await inWorktree();
    for (let i = 1; i <= 5; i++) {
      const e = await record(`e${i}`);
      await at(e.id, { createdAt: `2026-10-20T0${i}:00:00.000Z` });
    }
    const first = await client.extractions.list({ status: [...open], limit: 2 });
    expect(titles(first)).toEqual(["e5", "e4"]);
    expect(first.next).not.toBeNull();
    const second = await client.extractions.list({ status: [...open], limit: 2, cursor: first.next! });
    expect(titles(second)).toEqual(["e3", "e2"]);
    const third = await client.extractions.list({ status: [...open], limit: 2, cursor: second.next! });
    expect(titles(third)).toEqual(["e1"]);
    expect(third.next).toBeNull();
    // A page that ends at the last row has no next.
    expect((await client.extractions.list({ status: [...open], limit: 5 })).next).toBeNull();
    // The cursor is the base64url of the JSON of the sort key of the last row.
    expect(JSON.parse(Buffer.from(first.next!, "base64url").toString())).toEqual({
      r: 0,
      t: "2026-10-20T04:00:00.000Z",
      seq: expect.any(Number),
    });
  });

  it("keeps the rows of a page at its cursor when a new row comes", async () => {
    const { client, record } = await inWorktree();
    for (let i = 1; i <= 4; i++) await record(`e${i}`);
    const first = await client.extractions.list({ status: [...open], limit: 2 });
    await record("new");
    const second = await client.extractions.list({ status: [...open], limit: 2, cursor: first.next! });
    expect(titles(second)).toEqual(["e2", "e1"]);
    expect(titles(await client.extractions.list({ status: [...open], limit: 2 }))).toEqual(["new", "e4"]);
  });

  it("goes on from an unfiled cursor into the fixing rows, and from an open cursor into the decided rows", async () => {
    const { client, record } = await inWorktree();
    const fixing = await record("fixing");
    const dropped = await record("dropped");
    await record("unfiled");
    await client.extractions.fixHere(fixing.id);
    await client.extractions.drop(dropped.id);
    const first = await client.extractions.list({ limit: 1 });
    expect(titles(first)).toEqual(["unfiled"]);
    const second = await client.extractions.list({ limit: 1, cursor: first.next! });
    expect(titles(second)).toEqual(["fixing"]);
    const third = await client.extractions.list({ limit: 1, cursor: second.next! });
    expect(titles(third)).toEqual(["dropped"]);
    expect(third.next).toBeNull();
  });

  it("gives all the rows with no limit, also more than EXTRACTION_PAGE_MAX, and next null: the nav count", async () => {
    const { client, record } = await inWorktree();
    for (let i = 1; i <= EXTRACTION_PAGE_MAX + 1; i++) await record(`e${i}`);
    const page = await client.extractions.list({ status: ["unfiled"] });
    expect(page.items).toHaveLength(EXTRACTION_PAGE_MAX + 1);
    expect(page.items[0]!.title).toBe(`e${EXTRACTION_PAGE_MAX + 1}`);
    expect(page.next).toBeNull();
  });

  it("pages the Processed tab at the decidedAt of the last row", async () => {
    const { client, record, at } = await inWorktree();
    const a = await record("decided first");
    const b = await record("decided last");
    await client.extractions.drop(a.id);
    await client.extractions.drop(b.id);
    // The createdAt order is the reverse of the decidedAt order.
    await at(a.id, { createdAt: "2026-10-20T12:00:00.000Z", decidedAt: "2026-10-21T08:00:00.000Z" });
    await at(b.id, { createdAt: "2026-10-20T08:00:00.000Z", decidedAt: "2026-10-21T12:00:00.000Z" });
    const first = await client.extractions.list({ status: [...processed], limit: 1 });
    expect(titles(first)).toEqual(["decided last"]);
    const second = await client.extractions.list({ status: [...processed], limit: 1, cursor: first.next! });
    expect(titles(second)).toEqual(["decided first"]);
    expect(second.next).toBeNull();
  });

  it("pages inside one sort time by seq", async () => {
    const { client, record, at } = await inWorktree();
    for (let i = 1; i <= 3; i++) await at((await record(`e${i}`)).id, { createdAt: "2026-10-20T10:00:00.000Z" });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = await client.extractions.list({ status: ["unfiled"], limit: 1, cursor });
      seen.push(...titles(page));
      cursor = page.next ?? undefined;
    }
    expect(seen).toEqual(["e3", "e2", "e1"]);
    expect(cursor).toBeUndefined();
  });

  it("pages two rows in the same millisecond, with microseconds in the store", async () => {
    const { client, db, record } = await inWorktree();
    for (let i = 1; i <= 3; i++) await record(`e${i}`);
    // e1 and e2 differ only in the microseconds, e3 has the same microseconds as e2.
    await db.execute(sql`UPDATE extractions SET created_at = '2026-10-20 10:00:00.123456+00' WHERE title IN ('e2', 'e3')`);
    await db.execute(sql`UPDATE extractions SET created_at = '2026-10-20 10:00:00.123999+00' WHERE title = 'e1'`);
    const all = titles(await client.extractions.list({ status: ["unfiled"] }));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.extractions.list({ status: ["unfiled"], limit: 1, cursor });
      seen.push(...titles(page));
      cursor = page.next ?? undefined;
    } while (cursor !== undefined && seen.length < 10);
    expect(seen).toEqual(all);
    expect(seen).toEqual(["e3", "e2", "e1"]);
  });

  it("returns 400 for a bad status, limit or cursor", async () => {
    const { call } = await inWorktree();
    const key = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const bad = [
      "status=",
      "status=unfiled,other",
      "status=unfiled,",
      "limit=0",
      "limit=51",
      "limit=1.5",
      "limit=many",
      "cursor=",
      "cursor=not%20base64",
      `cursor=${Buffer.from("not json").toString("base64url")}`,
      `cursor=${key([1, 2])}`,
      `cursor=${key({ r: 3, t: "2026-10-20T10:00:00.000Z", seq: 1 })}`,
      `cursor=${key({ r: 0, t: "yesterday", seq: 1 })}`,
      `cursor=${key({ r: 0, t: "2026-10-20T10:00:00.000Z", seq: -1 })}`,
      `cursor=${key({ r: 0, t: "2026-10-20T10:00:00.000Z" })}`,
      `cursor=${key({ r: 0, t: "0000-01-01T00:00:00.000Z", seq: 1 })}`,
    ];
    for (const q of bad) expect((await call("GET", `/extractions?${q}`)).status, q).toBe(400);
    expect((await call("GET", "/extractions?status=unfiled,fixing&limit=50")).status).toBe(200);
    expect((await call("GET", `/extractions?cursor=${key({ r: 2, t: "2026-10-20T10:00:00.000Z", seq: 1 })}`)).status).toBe(200);
  });

  it("sets decidedAt to now on drop, link and fixed, and leaves it null on fix here and unfix", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { client, run, record } = await inWorktree();
      const dropped = await record("dropped");
      const filed = await record("filed");
      const fixed = await record("fixed");
      const unfixed = await record("unfixed");
      expect(dropped.decidedAt).toBeNull();
      vi.setSystemTime(new Date("2026-10-21T08:00:00.000Z"));
      expect((await client.extractions.drop(dropped.id)).decidedAt).toBe("2026-10-21T08:00:00.000Z");
      vi.setSystemTime(new Date("2026-10-21T09:00:00.000Z"));
      await client.extractions.file(filed.id);
      expect((await client.extractions.link(filed.id, { issue: "WT-9" })).decidedAt).toBe("2026-10-21T09:00:00.000Z");
      vi.setSystemTime(new Date("2026-10-21T10:00:00.000Z"));
      expect((await client.extractions.fixHere(fixed.id)).decidedAt).toBeNull();
      vi.setSystemTime(new Date("2026-10-21T11:00:00.000Z"));
      expect((await client.extractions.fixed(fixed.id, { runId: run.id, sha })).decidedAt).toBe("2026-10-21T11:00:00.000Z");
      await client.extractions.fixHere(unfixed.id);
      expect((await client.extractions.unfix(unfixed.id)).decidedAt).toBeNull();
      // A repeat link or fixed keeps the time of the decision.
      vi.setSystemTime(new Date("2026-10-22T08:00:00.000Z"));
      expect((await client.extractions.link(filed.id, { issue: "WT-9" })).decidedAt).toBe("2026-10-21T09:00:00.000Z");
      expect((await client.extractions.fixed(fixed.id, { runId: run.id, sha })).decidedAt).toBe("2026-10-21T11:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });
});
