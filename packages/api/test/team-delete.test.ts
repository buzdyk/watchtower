import { createTeamWriter, defaultTeamSettings, NO_SETTINGS_VERSION_ERROR, WRITER_HEADERS } from "@watchtower/contract";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  bundles,
  checkoutReport,
  chats,
  diskReport,
  extractions,
  issueBlockers,
  issues,
  issueStatusSpans,
  issueSync,
  issueSyncStatus,
  runnerLeaseLog,
  runnerReport,
  runs,
  sightingHints,
  sightings,
  stacksReport,
  supervisorReport,
  teamBundles,
  teams,
  teamSettingsVersions,
  teamTokens,
  watches,
} from "../src/db/schema.ts";
import { addTeams, issueInput, setup, TOKEN } from "./helpers.ts";

const at = () => new Date().toISOString();

// A store with team NS: its row of the teams table, a token, a runner report with no lease, the other reports, a lease log row, a bundle link, two
// settings versions, the issue rows NS-1 and WT-50 (a key of another prefix under NS, WT-1075) with a blocker and a
// status span, a sighting of NS-1 with a hint, a dismissed sighting of NS-9 with no issue row, the issue sync rows, and
// a done watch whose run loaded settings version 2. WT has the same rows: a row in each team table, the issue WT-1 with
// a blocker, a status span and a sighting, and a done watch whose run loaded the WT settings version.
async function teamNs() {
  const ctx = await setup();
  const { call, client, db } = ctx;
  const made = await call("POST", "/team-tokens", { team: "NS" });
  expect(made.status).toBe(201);
  expect((await call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null })).status).toBe(200);
  const settings = defaultTeamSettings("NS");
  expect((await call("POST", "/teams/NS/settings/versions", { base: null, note: "first", settings })).status).toBe(201);
  const second = await call("POST", "/teams/NS/settings/versions", { base: 1, note: "second", settings: { ...settings, maxRuns: settings.maxRuns + 1 } });
  expect(second.status).toBe(201);
  await db.insert(bundles).values({ name: "light", createdAt: at() });
  expect((await call("PUT", "/teams/NS/bundle", { bundle: "light" })).status).toBe(200);

  await client.issues.upsert([issueInput({ key: "NS-1", team: "NS" }), issueInput({ key: "WT-50", team: "NS" }), issueInput({ key: "WT-1" })]);
  await db.insert(issueBlockers).values({ issue: "NS-1", blocker: "NS-2", status: "Todo", closedAt: null });
  await db.insert(issueStatusSpans).values({ issue: "WT-50", n: 0, status: "Todo", startedAt: at(), endedAt: null });
  const [sighting] = await db
    .insert(sightings)
    .values([
      { id: crypto.randomUUID(), issue: "NS-1", team: "NS", status: "open", createdAt: at() },
      { id: crypto.randomUUID(), issue: "WT-1", team: "WT", status: "open", createdAt: at() },
      { id: crypto.randomUUID(), issue: "NS-9", team: "NS", status: "dismissed", createdAt: at(), decidedAt: at() },
    ])
    .returning();
  await db.insert(sightingHints).values({ id: crypto.randomUUID(), sightingId: sighting!.id, forUpdatedAt: at(), model: "jev", pDev: 0.5, answer: "dev", createdAt: at() });
  await db.insert(issueSync).values({ team: "NS", firstSyncAt: at() }).onConflictDoNothing();
  await db.insert(issueSyncStatus).values({ team: "NS", lastSyncAt: at() }).onConflictDoNothing();
  await db.insert(checkoutReport).values({ team: "NS", status: "updated", base: "main", reportedAt: at() });
  await db.insert(diskReport).values({ team: "NS", minFree: 1, disks: [], held: false, reportedAt: at() });
  await db.insert(stacksReport).values({ team: "NS", stacks: [], reportedAt: at() });
  await db.insert(supervisorReport).values({ team: "NS", pid: 1, reportedAt: at() });
  await db.insert(runnerLeaseLog).values({ team: "NS", at: at(), runner: "r", pid: 1, restart: false });

  const { watch, run } = await client.watches.create({ issue: "NS-1" }, { team: "NS" });
  await db.update(runs).set({ status: "done", settingsVersionId: second.body.id }).where(eq(runs.id, run.id));
  await db.update(watches).set({ doneAt: at() }).where(eq(watches.id, watch.id));

  expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null })).status).toBe(200);
  expect((await call("PUT", "/teams/WT/bundle", { bundle: "light" })).status).toBe(200);
  await db.insert(issueBlockers).values({ issue: "WT-1", blocker: "WT-2", status: "Todo", closedAt: null });
  await db.insert(issueStatusSpans).values({ issue: "WT-1", n: 0, status: "Todo", startedAt: at(), endedAt: null });
  await db.insert(issueSync).values({ team: "WT", firstSyncAt: at() }).onConflictDoNothing();
  await db.insert(issueSyncStatus).values({ team: "WT", lastSyncAt: at() }).onConflictDoNothing();
  await db.insert(checkoutReport).values({ team: "WT", status: "updated", base: "main", reportedAt: at() }).onConflictDoNothing();
  await db.insert(diskReport).values({ team: "WT", minFree: 1, disks: [], held: false, reportedAt: at() }).onConflictDoNothing();
  await db.insert(stacksReport).values({ team: "WT", stacks: [], reportedAt: at() }).onConflictDoNothing();
  await db.insert(supervisorReport).values({ team: "WT", pid: 1, reportedAt: at() }).onConflictDoNothing();
  await db.insert(runnerLeaseLog).values({ team: "WT", at: at(), runner: "r", pid: 1, restart: false });
  const [wtVersion] = await db.select({ id: teamSettingsVersions.id }).from(teamSettingsVersions).where(eq(teamSettingsVersions.team, "WT"));
  const wt = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
  await db.update(runs).set({ status: "done", settingsVersionId: wtVersion!.id }).where(eq(runs.id, wt.run.id));
  await db.update(watches).set({ doneAt: at() }).where(eq(watches.id, wt.watch.id));
  return { ...ctx, token: made.body.token as string, tokenId: made.body.id as string, watch, run, wtWatch: wt.watch, wtRun: wt.run, wtVersionId: wtVersion!.id };
}

// The team tables of the delete, each with its team column.
const teamTables = [
  [issueSync, issueSync.team],
  [issueSyncStatus, issueSyncStatus.team],
  [teamBundles, teamBundles.team],
  [runnerReport, runnerReport.team],
  [runnerLeaseLog, runnerLeaseLog.team],
  [checkoutReport, checkoutReport.team],
  [diskReport, diskReport.team],
  [stacksReport, stacksReport.team],
  [supervisorReport, supervisorReport.team],
] as const;

const del = (ctx: Awaited<ReturnType<typeof setup>>, team = "NS", token?: string) => ctx.call("DELETE", `/teams/${team}`, undefined, token);

describe("DELETE /teams/:team", () => {
  it("revokes the tokens and removes the rows of the team, and keeps the done watch and its runs", async () => {
    const ctx = await teamNs();
    const { call, db } = ctx;
    expect((await call("GET", `/runs/${ctx.run.id}`)).body.settingsVersion).toEqual({ team: "NS", number: 2 });
    const wtCounts = [];
    for (const [table, column] of teamTables) wtCounts.push(await db.$count(table, eq(column, "WT")));
    expect(wtCounts.every((n) => n > 0)).toBe(true);
    const res = await del(ctx);
    expect(res).toEqual({ status: 200, body: { team: "NS", revokedTokens: 1, issues: 2, sightings: 2, settingsVersions: 2 } });

    // The token stays in the list with revokedAt, and gets 401.
    const tokens = (await call("GET", "/team-tokens")).body;
    expect(tokens).toEqual([expect.objectContaining({ id: ctx.tokenId, team: "NS", revokedAt: expect.any(String) })]);
    expect((await call("GET", "/token", undefined, ctx.token)).status).toBe(401);

    for (const [table, column] of [...teamTables, [teamSettingsVersions, teamSettingsVersions.team], [issues, issues.team]] as const) {
      expect(await db.$count(table, eq(column, "NS"))).toBe(0);
    }
    expect(await db.$count(sightingHints)).toBe(0);
    expect((await call("GET", "/sightings?team=NS")).body).toEqual([]);
    // The row of the team goes in the same write. The row of WT stays.
    expect((await call("GET", "/teams")).body.map((t: { team: string }) => t.team)).toEqual(["WT"]);

    // The rows of WT stay.
    const wtAfter = [];
    for (const [table, column] of teamTables) wtAfter.push(await db.$count(table, eq(column, "WT")));
    expect(wtAfter).toEqual(wtCounts);
    expect((await db.select({ issue: issueBlockers.issue }).from(issueBlockers)).map((b) => b.issue)).toEqual(["WT-1"]);
    expect((await db.select({ issue: issueStatusSpans.issue }).from(issueStatusSpans)).map((b) => b.issue)).toEqual(["WT-1"]);
    expect((await db.select({ issue: sightings.issue }).from(sightings)).map((s) => s.issue)).toEqual(["WT-1"]);
    expect((await db.select({ key: issues.key }).from(issues)).map((i) => i.key)).toEqual(["WT-1"]);
    expect(await db.$count(teamSettingsVersions, eq(teamSettingsVersions.team, "WT"))).toBe(1);
    expect((await call("GET", `/runs/${ctx.wtRun.id}`)).body.settingsVersionId).toBe(ctx.wtVersionId);

    const runners = (await call("GET", "/runners")).body.map((r: { team: string }) => r.team);
    expect(runners).not.toContain("NS");
    expect(runners).toContain("WT");
    expect(await call("GET", "/teams/NS/settings")).toEqual({ status: 404, body: { error: NO_SETTINGS_VERSION_ERROR } });
    expect((await call("GET", "/teams/WT/settings")).status).toBe(200);

    // The done watch and its run stay readable. The run has no settings version.
    const watch = await call("GET", `/watches/${ctx.watch.id}`);
    expect(watch.status).toBe(200);
    expect(watch.body.doneAt).not.toBeNull();
    const run = await call("GET", `/runs/${ctx.run.id}`);
    expect(run.status).toBe(200);
    expect([run.body.settingsVersionId, run.body.settingsVersion]).toEqual([null, null]);

    // A second delete finds no row of the team.
    expect(await del(ctx)).toEqual({ status: 404, body: { error: "team NS not found" } });
  });

  it("keeps the done watch done and the closed chat closed after the delete: the team has no runner", async () => {
    const ctx = await teamNs();
    const { call, db } = ctx;
    const { chat, run } = await ctx.client.chats.start({ prompt: "Look", team: "NS" });
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, run.id));
    await db.update(chats).set({ closedAt: at() }).where(eq(chats.id, chat.id));
    expect((await del(ctx)).status).toBe(200);

    const noRunner = { status: 400, body: { error: "team NS has no runner", issues: [{ path: "team", message: "team NS has no runner" }] } };
    expect(await call("POST", `/watches/${ctx.watch.id}/reopen`)).toEqual(noRunner);
    expect((await call("GET", `/watches/${ctx.watch.id}`)).body.doneAt).toEqual(expect.any(String));
    expect(await call("POST", `/chats/${chat.id}/open`)).toEqual(noRunner);
    expect((await call("GET", `/chats/${chat.id}`)).body.closedAt).toEqual(expect.any(String));
    expect(await db.$count(runs, eq(runs.chatId, chat.id))).toBe(1);
    expect(await del(ctx)).toEqual({ status: 404, body: { error: "team NS not found" } });
  });

  it("lets the same key start again after the delete, from a new row of the team", async () => {
    const ctx = await teamNs();
    expect((await del(ctx)).status).toBe(200);
    expect((await ctx.call("POST", "/team-tokens", { team: "NS" })).status).toBe(400);
    expect((await ctx.call("POST", "/teams", { team: "NS" })).status).toBe(201);
    const made = await ctx.call("POST", "/team-tokens", { team: "NS" });
    expect(made.status).toBe(201);
    expect((await ctx.call("GET", "/token", undefined, made.body.token)).body).toEqual({ team: "NS" });
    expect((await ctx.call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null })).status).toBe(200);
    expect((await ctx.call("GET", "/runners")).body.map((r: { team: string }) => r.team)).toContain("NS");
  });

  it("gives 403 to a team token, also of the team", async () => {
    const ctx = await teamNs();
    const only = { status: 403, body: { error: "only the global token deletes a team" } };
    expect(await del(ctx, "NS", ctx.token)).toEqual(only);
    expect(await del(ctx, "WT", ctx.token)).toEqual(only);
  });

  it("gives 403 to the headers of the overseer, with or without on behalf", async () => {
    const ctx = await teamNs();
    const marks: Record<string, string>[] = [{ [WRITER_HEADERS.actor]: "overseer" }, { [WRITER_HEADERS.actor]: "overseer", [WRITER_HEADERS.onBehalf]: "user" }];
    for (const headers of marks) {
      const res = await ctx.app.request("/teams/NS", { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
      expect([res.status, await res.json()]).toEqual([403, { error: "only a person deletes a team" }]);
    }
    expect(await ctx.db.$count(teamTokens, eq(teamTokens.team, "NS"))).toBe(1);
    expect((await del(ctx)).status).toBe(200);
  });

  it("gives 400 for WT and for a team that is not a key", async () => {
    const ctx = await setup();
    expect(await del(ctx, "WT")).toEqual({ status: 400, body: { error: "the WT team cannot be deleted" } });
    expect((await del(ctx, "ns")).status).toBe(400);
  });

  it("gives 404 for a team with no row, and for a team with only revoked tokens", async () => {
    const ctx = await setup();
    expect(await del(ctx, "XY")).toEqual({ status: 404, body: { error: "team XY not found" } });
    await ctx.db.insert(teamTokens).values({ id: crypto.randomUUID(), team: "XY", repo: null, tokenHash: "h", createdAt: at(), revokedAt: at() });
    expect((await del(ctx, "XY")).status).toBe(404);
  });

  // The rows of the teams from before the teams table have no row in it: the delete still finds them.
  it("finds a team by each kind of row, also a team with only its row of the teams table", async () => {
    const ctx = await setup();
    const { db, client } = ctx;
    await db.insert(teamTokens).values({ id: crypto.randomUUID(), team: "TA", repo: null, tokenHash: "h", createdAt: at(), revokedAt: null });
    await db.insert(teamSettingsVersions).values({ id: crypto.randomUUID(), team: "TB", number: 1, note: "n", settings: defaultTeamSettings("TB"), createdAt: at() });
    await db.insert(bundles).values({ name: "light", createdAt: at() });
    await db.insert(teamBundles).values({ team: "TC", bundle: "light" });
    await addTeams(db, "TG");
    await db.insert(diskReport).values({ team: "TD", minFree: 1, disks: [], held: false, reportedAt: at() });
    await client.issues.upsert([issueInput({ key: "TE-1", team: "TE" })]);
    await db.insert(sightings).values({ id: crypto.randomUUID(), issue: "TF-1", team: "TF", status: "dismissed", createdAt: at(), decidedAt: at() });
    for (const team of ["TA", "TB", "TC", "TD", "TE", "TF", "TG"]) expect([team, (await del(ctx, team)).status]).toEqual([team, 200]);
    expect(await db.$count(teams, eq(teams.team, "TG"))).toBe(0);
  });

  it("gives 409 while the runner of the team holds its lease, and passes after the lease expires while WT holds its lease", async () => {
    const ctx = await teamNs();
    const lease = { leaseRunner: "r", leasePid: 1, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() };
    await ctx.db.update(runnerReport).set(lease).where(eq(runnerReport.team, "WT"));
    await ctx.db.update(runnerReport).set(lease).where(eq(runnerReport.team, "NS"));
    expect(await del(ctx)).toEqual({ status: 409, body: { error: "the runner of the team holds its lease" } });
    await ctx.db.update(runnerReport).set({ leaseExpiresAt: new Date(Date.now() - 1000).toISOString() }).where(eq(runnerReport.team, "NS"));
    expect((await del(ctx)).status).toBe(200);
  });

  it("gives 409 while the team has an open watch or an open chat, and removes nothing, and passes while WT has both", async () => {
    const ctx = await teamNs();
    const { db } = ctx;
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, ctx.wtWatch.id));
    const wtChat = await ctx.client.chats.start({ prompt: "Look", team: "WT" });
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, wtChat.run.id));
    await db.update(watches).set({ doneAt: null }).where(eq(watches.id, ctx.watch.id));
    const open = { status: 409, body: { error: "the team has open watches or chats" } };
    expect(await del(ctx)).toEqual(open);
    expect(await db.$count(teamTokens, eq(teamTokens.team, "NS"))).toBe(1);
    expect(await db.$count(issues, eq(issues.team, "NS"))).toBe(2);
    await db.update(watches).set({ doneAt: at() }).where(eq(watches.id, ctx.watch.id));

    const { chat } = await ctx.client.chats.start({ prompt: "Look", team: "NS" });
    await db.update(runs).set({ status: "done" }).where(eq(runs.chatId, chat.id));
    expect(await del(ctx)).toEqual(open);
    await db.update(chats).set({ closedAt: at() }).where(eq(chats.id, chat.id));
    expect((await del(ctx)).status).toBe(200);
  });

  it("gives 409 while a run of a watch or a chat of the team is queued or running, and passes while WT has both", async () => {
    const ctx = await teamNs();
    const { db } = ctx;
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, ctx.wtRun.id));
    const wtChat = await ctx.client.chats.start({ prompt: "Look", team: "WT" });
    await db.update(chats).set({ closedAt: at() }).where(eq(chats.id, wtChat.chat.id));
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, wtChat.run.id));
    const active = { status: 409, body: { error: "the team has active runs" } };
    for (const status of ["queued", "running"] as const) {
      await db.update(runs).set({ status }).where(eq(runs.id, ctx.run.id));
      expect(await del(ctx)).toEqual(active);
    }
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, ctx.run.id));

    const { chat, run } = await ctx.client.chats.start({ prompt: "Look", team: "NS" });
    await db.update(chats).set({ closedAt: at() }).where(eq(chats.id, chat.id));
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, run.id));
    expect(await del(ctx)).toEqual(active);
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, run.id));
    expect((await del(ctx)).status).toBe(200);
  });

  // A store of teamNs with an extraction into NS and an unfiled extraction into WT, both of a run of WT.
  async function withExtraction() {
    const ctx = await teamNs();
    const { run } = await ctx.client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const e = await ctx.client.extractions.record({ runId: run.id, title: "Later", team: "NS" });
    const wt = await ctx.client.extractions.record({ runId: run.id, title: "Later", team: "WT" });
    await ctx.db.update(runs).set({ status: "done" }).where(eq(runs.id, run.id));
    expect((await ctx.db.select({ status: extractions.status }).from(extractions).where(eq(extractions.id, wt.id)))[0]!.status).toBe("unfiled");
    return { ...ctx, extractionId: e.id };
  }

  it("gives 409 while an extraction waits to file into the team", async () => {
    const ctx = await withExtraction();
    const waits = { status: 409, body: { error: "extractions wait to file into the team" } };
    for (const status of ["unfiled", "fixing"] as const) {
      await ctx.db.update(extractions).set({ status }).where(eq(extractions.id, ctx.extractionId));
      expect([status, await del(ctx)]).toEqual([status, waits]);
    }
  });

  it.each(["filed", "dropped", "fixed"] as const)("passes with a %s extraction into the team while an extraction into WT waits", async (status) => {
    const ctx = await withExtraction();
    await ctx.db.update(extractions).set({ status }).where(eq(extractions.id, ctx.extractionId));
    expect((await del(ctx)).status).toBe(200);
  });

  it("has the client calls in createTeamWriter: the make and the delete", async () => {
    const ctx = await teamNs();
    const writer = createTeamWriter({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(ctx.app.request(input instanceof Request ? input : String(input), init)),
    });
    expect((await writer.delete("NS")).settingsVersions).toBe(2);
    expect(await writer.create({ team: "NS" })).toEqual({ team: "NS", createdAt: expect.any(String) });
  });
});
