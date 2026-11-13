import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Client, EXTRACTION_QUESTION } from "@watchtower/contract";
import { agentRun, issueInput, setup } from "./helpers.ts";

// The team of a watch, and the claim, the wakeups, the run list and the pending hints by team (ADR 0033).

const report = (client: Client, team: string) => client.runner.report({ claimStop: null, usageLimit: null }, { team });
const extraction = { title: "Retry the Linear sync", body: "It stops after one error." };

describe("the team of a watch", () => {
  it("is the prefix of the key of the issue of the watch", async () => {
    const { client } = await setup();
    await report(client, "NS");
    expect((await client.watches.create({ issue: "NS-4" })).watch).toMatchObject({ issue: "NS-4", team: "NS" });
    expect((await client.watches.create({ issue: "WT-4", team: "WT" })).watch).toMatchObject({ issue: "WT-4", team: "WT" });
    expect((await client.watches.list({ issue: "NS-4" }))[0]).toMatchObject({ team: "NS" });
  });

  it("gives 400 for a watch on an issue of a team with no runner report, and starts it after a report", async () => {
    const { call, client } = await setup();
    const refused = await call("POST", "/watches", { issue: "NS-4" });
    expect(refused).toEqual({
      status: 400,
      body: { error: "team NS has no runner", issues: [{ path: "issue", message: "team NS has no runner" }] },
    });
    expect(await client.watches.list()).toEqual([]);
    await report(client, "NS");
    expect((await client.watches.create({ issue: "NS-4" })).watch).toMatchObject({ issue: "NS-4", team: "NS" });
  });

  it("gives 400 for a team in the body that is not the team of the issue", async () => {
    const { call, client } = await setup();
    await report(client, "NS");
    const { status, body } = await call("POST", "/watches", { issue: "WT-4", team: "NS" });
    expect(status).toBe(400);
    expect(body.issues).toEqual([expect.objectContaining({ path: "team" })]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("is WT for a chat with no team", async () => {
    const { client } = await setup();
    expect((await client.watches.create({ prompt: "Look into the logs" })).watch).toMatchObject({ issue: null, team: "WT" });
  });

  it("is the team of a chat that has a runner report, and 400 for a team other than WT with no runner report", async () => {
    const { call, client } = await setup();
    const refused = await call("POST", "/watches", { prompt: "Look into the logs", team: "NS" });
    expect(refused).toEqual({
      status: 400,
      body: { error: "team NS has no runner", issues: [{ path: "team", message: "team NS has no runner" }] },
    });
    expect(await client.watches.list()).toEqual([]);
    // A team with only a lease has no runner report.
    await client.runner.lease({ runner: randomUUID(), pid: 7 }, { team: "NS" });
    expect((await call("POST", "/watches", { prompt: "Look into the logs", team: "NS" })).status).toBe(400);

    await report(client, "NS");
    expect((await client.watches.create({ prompt: "Look into the logs", team: "NS" })).watch).toMatchObject({ team: "NS" });
    // WT needs no runner report.
    expect((await client.watches.create({ prompt: "Look into the logs", team: "WT" })).watch).toMatchObject({ team: "WT" });
  });

  it("is WT for an ops watch", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull" });
    expect(await client.watches.get(run.watchId)).toMatchObject({ team: "WT" });
  });

  it("takes no issue of another team: 409", async () => {
    const { call, client } = await setup();
    await client.issues.upsert([issueInput({ key: "NS-4", team: "NS" }), issueInput({ key: "WT-4" })]);
    const { watch } = await client.watches.create({ prompt: "Look into the logs" });
    expect(await call("POST", `/watches/${watch.id}/issue`, { issue: "NS-4" })).toEqual({
      status: 409,
      body: { error: "issue NS-4 is not of the team of the watch, WT" },
    });
    expect(await client.watches.link(watch.id, { issue: "WT-4" })).toMatchObject({ issue: "WT-4", team: "WT" });
  });
});

describe("the claim and the wakeups by team", () => {
  it("claims only the runs of the watches of the team, WT with no team", async () => {
    const { client } = await setup();
    await report(client, "NS");
    const ns = (await client.watches.create({ issue: "NS-4" })).run;
    const wt = (await client.watches.create({ issue: "WT-4" })).run;
    expect(await client.runs.claim()).toMatchObject({ id: wt.id, status: "running" });
    expect(await client.runs.claim()).toBeNull();
    expect(await client.runs.claim({ team: "AB" })).toBeNull();
    expect(await client.runs.claim({ team: "NS" })).toMatchObject({ id: ns.id, status: "running" });
  });

  it("keeps the filter of kind=ops", async () => {
    const { client } = await setup();
    await client.watches.create({ issue: "WT-4" });
    const { run } = await client.ops.start({ action: "pull" });
    expect(await client.runs.claim({ kind: "ops", team: "NS" })).toBeNull();
    expect(await client.runs.claim({ kind: "ops", team: "WT" })).toMatchObject({ id: run.id, kind: "ops" });
  });

  it("lists only the wakeups of the runs of the watches of the team", async () => {
    const { client } = await setup();
    await report(client, "NS");
    const ns = await agentRun(client, "NS-4");
    const wt = await agentRun(client, "WT-4");
    for (const run of [ns, wt]) await client.runs.stop(run.id);
    // The ops run is in a watch of WT. Its interrupt makes a wakeup for the supervisor.
    const { run: ops } = await client.ops.start({ action: "pull" });
    await client.runs.claim({ kind: "ops" });
    await client.runs.interrupt(ops.id, "The supervisor restarted.");
    expect((await client.wakeups.pending()).map((w) => w.runId)).toEqual([wt.id]);
    expect((await client.wakeups.pending({ team: "NS" })).map((w) => w.runId)).toEqual([ns.id]);
    expect(await client.wakeups.pending({ team: "AB" })).toEqual([]);
    expect((await client.wakeups.pending({ kind: "ops" })).map((w) => w.runId)).toEqual([ops.id]);
    expect(await client.wakeups.pending({ kind: "ops", team: "NS" })).toEqual([]);
  });

  it("lists a file-extraction wakeup for the team of the extraction, whatever the team of the watch", async () => {
    const { client } = await setup();
    await report(client, "NS");
    const run = await agentRun(client, "WT-4");
    const toNs = await client.extractions.record({ runId: run.id, ...extraction, team: "NS" });
    const toWt = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    await client.extractions.file(toNs.id);
    await client.extractions.file(toWt.id);
    const refs = async (team?: string) => (await client.wakeups.pending({ team })).map((w) => [w.reason, w.refId]);
    expect(await refs("NS")).toEqual([["file-extraction", toNs.id]]);
    expect(await refs()).toEqual([["file-extraction", toWt.id]]);

    // A File that moves the extraction to WT moves its wakeup to the runner of WT.
    const nsRun = await agentRun(client, "NS-4");
    const fromNs = await client.extractions.record({ runId: nsRun.id, ...extraction, team: "NS" });
    await client.extractions.file(fromNs.id, { team: "WT" });
    expect(await refs()).toEqual([
      ["file-extraction", toWt.id],
      ["file-extraction", fromNs.id],
    ]);
    expect(await refs("NS")).toEqual([["file-extraction", toNs.id]]);
  });
});

describe("the run list by team", () => {
  it("lists only the runs of the watches of the team, and all the runs with no team", async () => {
    const { call, client } = await setup();
    await report(client, "NS");
    const ns = (await client.watches.create({ issue: "NS-4" })).run;
    const wt = (await client.watches.create({ issue: "WT-4" })).run;
    expect((await client.runs.list({ team: "NS" })).map((r) => r.id)).toEqual([ns.id]);
    expect((await client.runs.list({ team: "WT", status: "queued" })).map((r) => r.id)).toEqual([wt.id]);
    expect((await client.runs.list({ team: "WT", issue: "NS-4" })).map((r) => r.id)).toEqual([]);
    expect((await client.runs.list()).map((r) => r.id)).toEqual([wt.id, ns.id]);
    expect((await call("GET", "/runs?team=ns")).status).toBe(400);
  });
});

describe("the extractions by team", () => {
  it("lists only the pending hints of the extractions of the team, WT with no team", async () => {
    const { client } = await setup();
    await report(client, "NS");
    // A watch on an issue that the store does not have waits for the issue (ISSUE_WAIT_MS).
    await client.issues.upsert([issueInput({ key: "NS-4", team: "NS" })]);
    const run = await agentRun(client, "NS-4");
    const ns = await client.extractions.record({ runId: run.id, ...extraction, team: "NS" });
    const wt = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    const ids = async (team?: string) => (await client.extractions.pendingHints(EXTRACTION_QUESTION, team)).map((h) => h.extractionId);
    expect(await ids()).toEqual([wt.id]);
    expect(await ids("WT")).toEqual([wt.id]);
    expect(await ids("NS")).toEqual([ns.id]);
  });

  it("gives 400 for the record of an extraction to a team other than WT with no runner report", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-4");
    const refused = await call("POST", "/extractions", { runId: run.id, ...extraction, team: "NS" });
    expect(refused).toEqual({
      status: 400,
      body: { error: "team NS has no runner", issues: [{ path: "team", message: "team NS has no runner" }] },
    });
    expect(await client.watches.extractions(run.watchId)).toEqual([]);
    await report(client, "NS");
    expect((await call("POST", "/extractions", { runId: run.id, ...extraction, team: "NS" })).status).toBe(201);
  });

  it("gives 400 for a File to a team other than WT with no runner report", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-4");
    const e = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    expect((await call("POST", `/extractions/${e.id}/file`, { team: "NS" })).status).toBe(400);
    expect(await client.extractions.get(e.id)).toMatchObject({ team: "WT", filing: false });
    expect(await client.wakeups.pending()).toEqual([]);
    expect(await client.extractions.file(e.id, { team: "WT" })).toMatchObject({ team: "WT", filing: true });
  });

  it("gives 400 for a leftover File with no team when the team of the extraction has no runner report", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client, "WT-4");
    const e = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    // An extraction of NS, and no runner report of NS.
    await db.execute(sql`UPDATE extractions SET team = 'NS' WHERE id = ${e.id}`);
    const refused = await call("POST", `/extractions/${e.id}/file`, { body: "Filed by Watch Tower.", leftover: true });
    expect(refused).toEqual({
      status: 400,
      body: { error: "team NS has no runner", issues: [{ path: "team", message: "team NS has no runner" }] },
    });
    expect(await client.extractions.get(e.id)).toMatchObject({ team: "NS", filing: false });
    expect(await client.wakeups.pending({ team: "NS" })).toEqual([]);
    expect(await client.extractions.file(e.id, { team: "WT" })).toMatchObject({ team: "WT", filing: true });
  });
});
