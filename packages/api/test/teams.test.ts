import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { type Client, EXTRACTION_QUESTION, SUPERVISOR_STALE_MS } from "@watchtower/contract";
import { watches } from "../src/db/schema.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

// The team of a watch, and the claim, the wakeups, the run list and the pending hints by team (ADR 0033).

const report = (client: Client, team: string) => client.runner.report({ claimStop: null, usageLimit: null }, { team });
const extraction = { title: "Retry the Linear sync", body: "It stops after one error." };

// A runner of a second team must not act as WT: each route that takes a team gives 400 without one (WT-794). Each body
// is valid, so the 400 is about the team.
describe("a route of one team with no team", () => {
  it.each([
    ["PUT", "/runner", { claimStop: null, usageLimit: null }],
    ["GET", "/runner", undefined],
    ["PUT", "/runner/lease", { runner: randomUUID(), pid: 1 }],
    ["DELETE", "/runner/lease", { runner: randomUUID() }],
    ["PUT", "/supervisor", { pid: 1 }],
    ["GET", "/ops", undefined],
    ["POST", "/ops", { action: "up" }],
    ["PUT", "/checkout", { status: "current", base: "main", commit: null, behind: null, reason: null }],
    ["GET", "/checkout", undefined],
    ["GET", "/disk", undefined],
    ["GET", "/stacks", undefined],
    ["POST", "/runs/claim", undefined],
    ["POST", "/runs/claim?kind=ops", undefined],
    ["GET", "/wakeups", undefined],
    ["GET", "/wakeups?kind=ops", undefined],
    ["GET", "/issues/cursor", undefined],
    ["PUT", "/issues/blockers", []],
    ["GET", "/issues/sync", undefined],
    ["POST", "/issues/sync", undefined],
  ] as const)("gives 400 for %s %s", async (method, path, body) => {
    const { call } = await setup();
    const res = await call(method, path, body);
    expect(res.status).toBe(400);
    expect((res.body as { issues: { path: string }[] }).issues[0]?.path).toBe("team");
  });
});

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

  it("is the team of the ops run for an ops watch, WT with no team", async () => {
    const { client } = await setup();
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
    expect(await client.watches.get(run.watchId)).toMatchObject({ team: "WT" });
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const { run: ns } = await client.ops.start({ action: "runner", team: "NS" });
    expect(await client.watches.get(ns.watchId)).toMatchObject({ team: "NS" });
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
    expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: wt.id, status: "running" });
    expect(await client.runs.claim({ team: "WT" })).toBeNull();
    expect(await client.runs.claim({ team: "AB" })).toBeNull();
    expect(await client.runs.claim({ team: "NS" })).toMatchObject({ id: ns.id, status: "running" });
  });

  it("keeps the filter of kind=ops", async () => {
    const { client } = await setup();
    await client.watches.create({ issue: "WT-4" });
    const { run } = await client.ops.start({ action: "pull", team: "WT" });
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
    const { run: ops } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.interrupt(ops.id, "The supervisor restarted.");
    expect((await client.wakeups.pending({ team: "WT" })).map((w) => w.runId)).toEqual([wt.id]);
    expect((await client.wakeups.pending({ team: "NS" })).map((w) => w.runId)).toEqual([ns.id]);
    expect(await client.wakeups.pending({ team: "AB" })).toEqual([]);
    expect((await client.wakeups.pending({ kind: "ops", team: "WT" })).map((w) => w.runId)).toEqual([ops.id]);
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
    const refs = async (team: string) => (await client.wakeups.pending({ team })).map((w) => [w.reason, w.refId]);
    expect(await refs("NS")).toEqual([["file-extraction", toNs.id]]);
    expect(await refs("WT")).toEqual([["file-extraction", toWt.id]]);

    // A File that moves the extraction to WT moves its wakeup to the runner of WT.
    const nsRun = await agentRun(client, "NS-4");
    const fromNs = await client.extractions.record({ runId: nsRun.id, ...extraction, team: "NS" });
    await client.extractions.file(fromNs.id, { team: "WT" });
    expect(await refs("WT")).toEqual([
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
  it("lists only the pending hints of the extractions of the team, and gives 400 with no team (WT-794)", async () => {
    const { call, client } = await setup();
    expect((await call("GET", `/extractions/hints/pending?question=${encodeURIComponent(EXTRACTION_QUESTION)}`)).status).toBe(400);
    await report(client, "NS");
    // A watch on an issue that the store does not have waits for the issue (ISSUE_WAIT_MS).
    await client.issues.upsert([issueInput({ key: "NS-4", team: "NS" })]);
    const run = await agentRun(client, "NS-4");
    const ns = await client.extractions.record({ runId: run.id, ...extraction, team: "NS" });
    const wt = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    const ids = async (team: string) => (await client.extractions.pendingHints(EXTRACTION_QUESTION, team)).map((h) => h.extractionId);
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

  // No fixed list of teams: any team of GET /runners takes an extraction and its File.
  it("records and files an extraction to a team that is not NS or WT, once it has a runner report", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-4");
    expect((await call("POST", "/extractions", { runId: run.id, ...extraction, team: "OPS" })).status).toBe(400);
    await report(client, "OPS");
    const e = await client.extractions.record({ runId: run.id, ...extraction, team: "OPS" });
    expect(e.team).toBe("OPS");
    expect(await client.extractions.file(e.id)).toMatchObject({ team: "OPS", filing: true });
    expect((await client.wakeups.pending({ team: "OPS" })).map((w) => [w.reason, w.refId])).toEqual([["file-extraction", e.id]]);
    expect(await client.extractions.pendingHints(EXTRACTION_QUESTION, "OPS")).toEqual([]);
  });

  it("gives 400 for a File to a team other than WT with no runner report", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-4");
    const e = await client.extractions.record({ runId: run.id, ...extraction, team: "WT" });
    expect((await call("POST", `/extractions/${e.id}/file`, { team: "NS" })).status).toBe(400);
    expect(await client.extractions.get(e.id)).toMatchObject({ team: "WT", filing: false });
    expect(await client.wakeups.pending({ team: "WT" })).toEqual([]);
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

describe("the ops runs by team", () => {
  it("gives 400 for pull, up and release of a team other than WT, and makes no run", async () => {
    const { call, client } = await setup();
    await report(client, "NS");
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    for (const action of ["pull", "up", "release"]) {
      const error = `${action} is only of team WT`;
      expect(await call("POST", "/ops", { action, team: "NS" }), action).toEqual({
        status: 400,
        body: { error, issues: [{ path: "action", message: error }] },
      });
    }
    expect(await client.runs.list()).toEqual([]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("gives 400 for a team other than WT with no supervisor report, also with a runner report, and makes no run", async () => {
    const { call, client } = await setup();
    const error = "team NS has no current supervisor report";
    expect(await call("POST", "/ops", { action: "runner", team: "NS" })).toEqual({
      status: 400,
      body: { error, issues: [{ path: "team", message: error }] },
    });
    // Only a supervisor claims an ops run: a runner report does not count.
    await report(client, "NS");
    expect(await call("POST", "/ops", { action: "runner", team: "NS" })).toEqual({
      status: 400,
      body: { error, issues: [{ path: "team", message: error }] },
    });
    // A report of another team does not count.
    await client.supervisor.report({ pid: 42 }, { team: "AB" });
    expect((await call("POST", "/ops", { action: "runner", team: "NS" })).status).toBe(400);
    expect((await call("POST", "/ops", { action: "runner", team: "ns" })).status).toBe(400);
    expect(await client.runs.list()).toEqual([]);
    expect(await client.watches.list()).toEqual([]);
  });

  // Only a supervisor claims an ops run, and an ops run cannot be stopped: with a stopped supervisor, the run stays
  // queued and each later POST /ops of the team gets 409.
  it("gives 400 for a team other than WT whose supervisor report is older than the limit of the web app", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-13T09:00:00.000Z"));
      const { call, client } = await setup();
      await client.supervisor.report({ pid: 42 }, { team: "NS" });
      vi.setSystemTime(new Date("2026-11-13T09:00:00.000Z").getTime() + SUPERVISOR_STALE_MS + 1);
      const error = "team NS has no current supervisor report";
      expect(await call("POST", "/ops", { action: "runner", team: "NS" })).toEqual({
        status: 400,
        body: { error, issues: [{ path: "team", message: error }] },
      });
      expect(await client.runs.list()).toEqual([]);
      vi.setSystemTime(new Date("2026-11-13T09:00:00.000Z").getTime() + SUPERVISOR_STALE_MS);
      expect((await call("POST", "/ops", { action: "runner", team: "NS" })).status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts an ops run of a team with a supervisor report", async () => {
    const { call, client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "AB" });
    const ab = await call("POST", "/ops", { action: "runner", team: "AB" });
    expect(ab).toMatchObject({ status: 201, body: { kind: "ops", opsAction: "runner", status: "queued" } });
    expect(await client.watches.get((ab.body as { watchId: string }).watchId)).toMatchObject({ team: "AB" });
  });

  it("gives 409 with the active ops run of the same team, and 201 while only an ops run of another team is active", async () => {
    const { call, client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const wt = await call("POST", "/ops", { action: "pull", team: "WT" });
    expect(wt.status).toBe(201);
    const ns = await call("POST", "/ops", { action: "runner", team: "NS" });
    expect(ns.status).toBe(201);
    expect(await call("POST", "/ops", { action: "runner", team: "WT" })).toEqual({ status: 409, body: wt.body });
    expect(await call("POST", "/ops", { action: "runner", team: "NS" })).toEqual({ status: 409, body: ns.body });
  });

  it("does not resume a done ops run of a team while another ops run of the team is active, whatever the other teams", async () => {
    const { call, client, db } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const { run: a } = await client.ops.start({ action: "runner", team: "NS" });
    await client.runs.update(a.id, { status: "done" });
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, a.watchId));
    await client.ops.start({ action: "pull", team: "WT" });
    expect(await client.runs.update(a.id, { status: "queued" })).toMatchObject({ id: a.id, status: "queued" });
    await client.runs.update(a.id, { status: "done" });
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, a.watchId));
    const { run: b } = await client.ops.start({ action: "runner", team: "NS" });
    expect(await call("PATCH", `/runs/${a.id}`, { status: "queued" })).toMatchObject({
      status: 409,
      body: { error: `another ops run is active: ${b.id}` },
    });
  });

  it("claims for the supervisor only the ops runs of its team", async () => {
    const { client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const { run: wt } = await client.ops.start({ action: "pull", team: "WT" });
    const { run: ns } = await client.ops.start({ action: "runner", team: "NS" });
    expect(await client.runs.claim({ kind: "ops", team: "NS" })).toMatchObject({ id: ns.id, status: "running" });
    expect(await client.runs.claim({ kind: "ops", team: "NS" })).toBeNull();
    expect(await client.runs.claim({ kind: "ops", team: "WT" })).toMatchObject({ id: wt.id, status: "running" });
  });

  it("keeps one supervisor report for each team: a report replaces only the report of its team", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-13T09:00:00.000Z"));
      const { call, client } = await setup();
      const wt = await client.supervisor.report({ pid: 42 }, { team: "WT" });
      expect(await call("PUT", "/supervisor?team=NS", { pid: 43 })).toEqual({
        status: 200,
        body: { pid: 43, reportedAt: "2026-11-13T09:00:00.000Z" },
      });
      vi.setSystemTime(new Date("2026-11-13T09:01:00.000Z"));
      const ns = await client.supervisor.report({ pid: 44 }, { team: "NS" });
      expect(ns).toEqual({ pid: 44, reportedAt: "2026-11-13T09:01:00.000Z" });
      expect((await client.ops.get({ team: "WT" })).supervisor).toEqual(wt);
      expect((await client.ops.get({ team: "WT" })).supervisor).toEqual(wt);
      expect((await client.ops.get({ team: "NS" })).supervisor).toEqual(ns);
      expect((await client.ops.get({ team: "AB" })).supervisor).toBeNull();
      expect((await call("PUT", "/supervisor?team=ns", { pid: 45 })).status).toBe(400);
      expect((await call("GET", "/ops?team=ns")).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives in GET /ops the newest ops run of the team for each action", async () => {
    const { client } = await setup();
    await client.supervisor.report({ pid: 42 }, { team: "NS" });
    const { run: pull } = await client.ops.start({ action: "pull", team: "WT" });
    await client.runs.update(pull.id, { status: "done" });
    const { run: ns1 } = await client.ops.start({ action: "runner", team: "NS" });
    await client.runs.update(ns1.id, { status: "done" });
    const { run: ns2 } = await client.ops.start({ action: "runner", team: "NS" });
    expect((await client.ops.get({ team: "NS" })).last).toEqual({
      runner: await client.runs.get(ns2.id),
      pull: null,
      up: null,
      release: null,
    });
    expect((await client.ops.get({ team: "WT" })).last).toEqual({ runner: null, pull: await client.runs.get(pull.id), up: null, release: null });
    expect((await client.ops.get({ team: "AB" })).last).toEqual({ runner: null, pull: null, up: null, release: null });
  });
});
