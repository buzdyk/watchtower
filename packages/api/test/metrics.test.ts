import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Client, type CreateUsage, DEFAULT_TEAM_SETTINGS, drainedError, MetricsPr } from "@watchtower/contract";
import { bundles, bundleVersions, runs, teamSettingsVersions, wakeups, watches } from "../src/db/schema.ts";
import { agentRun, setup, syncTodo } from "./helpers.ts";

const RUNNER = randomUUID();
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
// The range of the tests: the merges are on 2026-11-10.
const range = { team: "WT", from: "2026-11-01T00:00:00.000Z", to: "2026-11-15T00:00:00.000Z" };

const usage = (costUsd: number): CreateUsage => ({
  key: randomUUID(),
  sessionId: randomUUID(),
  source: "turn",
  models: { "claude-opus-5-5": { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 40, costUsd, costBasis: "list" } },
  at: "2026-11-10T09:00:00.000Z",
});

type Db = Awaited<ReturnType<typeof setup>>["db"];

// Two versions of bundle wt: their ids, by number.
async function versions(db: Db) {
  await db.insert(bundles).values({ name: "wt", createdAt: "2026-11-01T00:00:00.000Z" });
  const v = (number: number) => ({ id: randomUUID(), bundle: "wt", number, note: `v${number}`, createdAt: "2026-11-01T00:00:00.000Z" });
  const [v1, v2] = [v(1), v(2)];
  await db.insert(bundleVersions).values([v1, v2]);
  return { v1: v1.id, v2: v2.id };
}

// Sets the times of the run: created, claimed and the last change of status.
const times = (db: Db, id: string, t: { createdAt: string; claimedAt: string | null; statusAt: string }, more: Partial<typeof runs.$inferInsert> = {}) =>
  db.update(runs).set({ ...t, ...more }).where(eq(runs.id, id));

// A watch with its PR merged at mergedAt.
async function merge(client: Client, watchId: string, n: number, mergedAt: string) {
  await client.watches.setPr(watchId, { prUrl: PR(n) });
  await client.watches.merged(watchId, { prUrl: PR(n), mergedAt });
}

describe("GET /metrics/prs", () => {
  it("gives one MetricsPr for a watch with prMergedAt in the range, with all its runs oldest first, their times, versions and usage", async () => {
    const { call, client, db } = await setup();
    const { v1, v2 } = await versions(db);
    await syncTodo(client);
    const scoping = await agentRun(client, "WT-1");
    await client.runs.addUsage(scoping.id, usage(0.5));
    await client.runs.update(scoping.id, { status: "done" });
    const watchId = scoping.watchId!;
    const dev = await client.watches.startRun(watchId, { kind: "dev" });
    await client.runs.update(dev.id, { status: "running" });
    await db.update(watches).set({ createdAt: "2026-11-10T08:00:00.000Z" }).where(eq(watches.id, watchId));
    await times(db, scoping.id, { createdAt: "2026-11-10T08:00:00.000Z", claimedAt: "2026-11-10T08:05:00.000Z", statusAt: "2026-11-10T08:15:00.000Z" }, { bundleVersionId: v1 });
    await times(db, dev.id, { createdAt: "2026-11-10T08:15:00.000Z", claimedAt: "2026-11-10T08:16:00.000Z", statusAt: "2026-11-10T08:46:00.000Z" }, { status: "done", bundleVersionId: v2 });
    await merge(client, watchId, 1, "2026-11-10T10:00:00.000Z");
    const watch = await client.watches.get(watchId);

    const { status, body } = await call("GET", "/metrics/prs?team=WT&from=2026-11-01T00:00:00.000Z&to=2026-11-15T00:00:00.000Z");
    expect(status).toBe(200);
    expect(body).toEqual([
      {
        watchId,
        issue: "WT-1",
        prUrl: PR(1),
        createdAt: "2026-11-10T08:00:00.000Z",
        prOpenedAt: watch.prOpenedAt,
        mergedAt: "2026-11-10T10:00:00.000Z",
        runs: [
          {
            id: scoping.id,
            kind: "scoping",
            status: "done",
            error: null,
            createdAt: "2026-11-10T08:00:00.000Z",
            claimedAt: "2026-11-10T08:05:00.000Z",
            endedAt: "2026-11-10T08:15:00.000Z",
            slotWaitMs: 5 * 60_000,
            spanMs: 10 * 60_000,
            resumed: false,
            bundleVersion: { bundle: "wt", number: 1 },
            settingsVersion: null,
            modelSetting: null,
            usedModels: ["claude-opus-5-5"],
            usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheCreationTokens: 40, costUsd: 0.5, queries: 1 },
          },
          {
            id: dev.id,
            kind: "dev",
            status: "done",
            error: null,
            createdAt: "2026-11-10T08:15:00.000Z",
            claimedAt: "2026-11-10T08:16:00.000Z",
            endedAt: "2026-11-10T08:46:00.000Z",
            slotWaitMs: 60_000,
            spanMs: 30 * 60_000,
            resumed: false,
            bundleVersion: { bundle: "wt", number: 2 },
            settingsVersion: null,
            modelSetting: null,
            usedModels: [],
            usage: null,
          },
        ],
      },
    ]);
    expect(body.map((row: unknown) => MetricsPr.parse(row))).toEqual(body);
    expect(await client.metrics.prs(range)).toEqual(body);
  });

  it("gives the settings version of each run, the runModels entry of its kind in that version, and the distinct models of its usage", async () => {
    const { call, client, db } = await setup();
    const res = await call("POST", "/teams/WT/settings/versions", {
      base: 1,
      note: "models",
      settings: { ...DEFAULT_TEAM_SETTINGS, runModels: { dev: { model: "claude-opus-5-5", effort: "high" }, handoff: { model: null, effort: "low" } } },
    });
    expect(res.status).toBe(201);
    const [v2, v1] = (await call("GET", "/teams/WT/settings/versions")).body as { id: string }[];
    await syncTodo(client);
    // Five runs of one watch: each a dev run, then set to its kind and its settings version in the store.
    const scoping = await agentRun(client, "WT-1");
    await client.runs.update(scoping.id, { status: "done" });
    const watchId = scoping.watchId!;
    const cases = [
      { kind: "dev", version: v2!.id },
      { kind: "handoff", version: v2!.id },
      { kind: "merge", version: v2!.id },
      { kind: "review", version: v2!.id },
      { kind: "dev", version: v1!.id },
    ] as const;
    const ids: string[] = [];
    for (const c of cases) {
      const run = await client.watches.startRun(watchId, { kind: "dev" });
      await db.update(runs).set({ kind: c.kind, status: "done", settingsVersionId: c.version }).where(eq(runs.id, run.id));
      ids.push(run.id);
    }
    // The dev run used its model and a subagent model; a model shows once, and the models are in code point order, not
    // in the order of the rows. The handoff run used only the subagent model.
    const twoModels: CreateUsage = {
      ...usage(0.1),
      models: { ...usage(0.1).models, "claude-haiku-5-5": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0.01, costBasis: "list" } },
    };
    const haiku: CreateUsage = { ...usage(0.1), models: { "claude-haiku-5-5": twoModels.models["claude-haiku-5-5"]! } };
    await client.runs.addUsage(ids[0]!, usage(0.2));
    await client.runs.addUsage(ids[0]!, twoModels);
    await client.runs.addUsage(ids[0]!, usage(0.3));
    await client.runs.addUsage(ids[1]!, haiku);
    await merge(client, watchId, 1, "2026-11-10T10:00:00.000Z");

    const [pr] = await client.metrics.prs(range);
    const byId = new Map(pr!.runs.map((r) => [r.id, r]));
    const fields = (id: string) => {
      const r = byId.get(id)!;
      return { kind: r.kind, settingsVersion: r.settingsVersion, modelSetting: r.modelSetting, usedModels: r.usedModels };
    };
    const v = (number: number) => ({ team: "WT", number });
    expect(fields(scoping.id)).toEqual({ kind: "scoping", settingsVersion: null, modelSetting: null, usedModels: [] });
    expect(ids.map(fields)).toEqual([
      { kind: "dev", settingsVersion: v(2), modelSetting: { model: "claude-opus-5-5", effort: "high" }, usedModels: ["claude-haiku-5-5", "claude-opus-5-5"] },
      { kind: "handoff", settingsVersion: v(2), modelSetting: { model: null, effort: "low" }, usedModels: ["claude-haiku-5-5"] },
      // A kind with no entry: the defaults.
      { kind: "merge", settingsVersion: v(2), modelSetting: { model: null, effort: null }, usedModels: [] },
      // A kind that is not a model kind does not read run_models: no setting, also with a settings version.
      { kind: "review", settingsVersion: v(2), modelSetting: null, usedModels: [] },
      // Version 1, the seed, has no runModels entry.
      { kind: "dev", settingsVersion: v(1), modelSetting: { model: null, effort: null }, usedModels: [] },
    ]);
  });

  it("reads the runModels of a stored version as the settings read does: it drops an entry that does not parse", async () => {
    const { call, client, db } = await setup();
    const [v1] = (await call("GET", "/teams/WT/settings/versions")).body as { id: string }[];
    await db
      .update(teamSettingsVersions)
      .set({ settings: { ...DEFAULT_TEAM_SETTINGS, runModels: { dev: { model: 7, effort: "high" }, scoping: { model: "claude-opus-5-5", effort: null } } } as never })
      .where(eq(teamSettingsVersions.id, v1!.id));
    const { run } = await client.watches.create({ issue: "WT-1" });
    await db.update(runs).set({ status: "done", settingsVersionId: v1!.id }).where(eq(runs.id, run.id));
    // A dev run on version 1: its entry does not parse, so it gets the defaults.
    await syncTodo(client);
    const dev = await client.watches.startRun(run.watchId!, { kind: "dev" });
    await db.update(runs).set({ status: "done", settingsVersionId: v1!.id }).where(eq(runs.id, dev.id));
    await merge(client, run.watchId!, 1, "2026-11-10T10:00:00.000Z");
    const [pr] = await client.metrics.prs(range);
    expect(pr!.runs.map((r) => ({ kind: r.kind, settingsVersion: r.settingsVersion, modelSetting: r.modelSetting }))).toEqual([
      { kind: "scoping", settingsVersion: { team: "WT", number: 1 }, modelSetting: { model: "claude-opus-5-5", effort: null } },
      { kind: "dev", settingsVersion: { team: "WT", number: 1 }, modelSetting: { model: null, effort: null } },
    ]);
  });

  it("leaves out a PR that is not merged, a new PR after a merge, a merge out of the range and a watch of another team, and puts the newest merge first", async () => {
    const { client, db } = await setup();
    const [older, newer, open, again, early, other] = await Promise.all(
      ["WT-1", "WT-2", "WT-3", "WT-4", "WT-5", "WT-6"].map((issue) => client.watches.create({ issue }).then((r) => r.run)),
    );
    await merge(client, older!.watchId!, 1, "2026-11-09T10:00:00.000Z");
    await merge(client, newer!.watchId!, 2, "2026-11-10T10:00:00.000Z");
    await client.watches.setPr(open!.watchId!, { prUrl: PR(3) });
    // A new PR clears prMergedAt.
    await merge(client, again!.watchId!, 4, "2026-11-10T11:00:00.000Z");
    await client.watches.setPr(again!.watchId!, { prUrl: PR(40) });
    await merge(client, early!.watchId!, 5, "2026-10-01T10:00:00.000Z");
    await merge(client, other!.watchId!, 6, "2026-11-10T12:00:00.000Z");
    await db.update(watches).set({ team: "NS" }).where(eq(watches.id, other!.watchId!));

    expect((await client.metrics.prs(range)).map((p) => p.prUrl)).toEqual([PR(2), PR(1)]);
    expect((await client.metrics.prs({ team: "NS", ...{ from: range.from, to: range.to } })).map((p) => p.prUrl)).toEqual([PR(6)]);
    // Both ends are in the range.
    expect((await client.metrics.prs({ team: "WT", from: "2026-11-09T10:00:00.000Z", to: "2026-11-10T10:00:00.000Z" })).map((p) => p.prUrl)).toEqual([
      PR(2),
      PR(1),
    ]);
  });

  it("defaults to the last 30 days up to now", async () => {
    const { client } = await setup();
    const recent = (await client.watches.create({ issue: "WT-1" })).run;
    const old = (await client.watches.create({ issue: "WT-2" })).run;
    const future = (await client.watches.create({ issue: "WT-3" })).run;
    await merge(client, recent.watchId!, 1, new Date(Date.now() - 29 * 86_400_000).toISOString());
    await merge(client, old.watchId!, 2, new Date(Date.now() - 31 * 86_400_000).toISOString());
    // A merge after now is out of the range.
    await merge(client, future.watchId!, 3, new Date(Date.now() + 86_400_000).toISOString());
    expect((await client.metrics.prs({ team: "WT" })).map((p) => p.prUrl)).toEqual([PR(1)]);
  });

  it("a run that failed in the queue has no claim, no slot wait and no span, and keeps its usage", async () => {
    const { client, db } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.addUsage(run.id, usage(0.25));
    await times(db, run.id, { createdAt: "2026-11-10T08:00:00.000Z", claimedAt: null, statusAt: "2026-11-10T08:30:00.000Z" }, { status: "failed", error: "no slot" });
    await merge(client, run.watchId!, 1, "2026-11-10T10:00:00.000Z");
    const [pr] = await client.metrics.prs(range);
    expect(pr!.runs).toEqual([
      expect.objectContaining({
        id: run.id,
        status: "failed",
        error: "no slot",
        claimedAt: null,
        endedAt: "2026-11-10T08:30:00.000Z",
        slotWaitMs: null,
        spanMs: null,
        resumed: false,
        bundleVersion: null,
        usage: expect.objectContaining({ costUsd: 0.25, queries: 1 }),
      }),
    ]);
  });

  it("a run that is not over has no end and no span", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    await times(db, run.id, { createdAt: "2026-11-10T08:00:00.000Z", claimedAt: "2026-11-10T08:01:00.000Z", statusAt: "2026-11-10T08:01:00.000Z" });
    await merge(client, run.watchId!, 1, "2026-11-10T10:00:00.000Z");
    const [pr] = await client.metrics.prs(range);
    expect(pr!.runs[0]).toMatchObject({ status: "running", endedAt: null, slotWaitMs: 60_000, spanMs: null });
  });

  it("marks resumed a run whose runner gave a turn wakeup after the claim and before the end", async () => {
    const { client } = await setup();
    await client.watches.create({ issue: "WT-1" });
    await client.watches.create({ issue: "WT-2" });
    const resumed = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    await client.runs.interrupt(resumed.id, drainedError("Next: open the PR."), { drained: true, runner: RUNNER });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    await client.runs.update(resumed.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER });
    await client.wakeups.ack(wakeup!.id);
    await client.runs.update(resumed.id, { status: "done", runner: RUNNER });
    const plain = (await client.runs.claim({ runner: randomUUID(), team: "WT" }))!;
    await client.runs.update(plain.id, { status: "done" });
    const now = new Date().toISOString();
    await merge(client, resumed.watchId!, 1, now);
    await merge(client, plain.watchId!, 2, now);
    const prs = await client.metrics.prs({ team: "WT" });
    const runOf = (prUrl: string) => prs.find((p) => p.prUrl === prUrl)!.runs[0]!;
    expect(runOf(PR(1))).toMatchObject({ id: resumed.id, resumed: true });
    expect(runOf(PR(2))).toMatchObject({ id: plain.id, resumed: false });
    expect(runOf(PR(1)).spanMs).not.toBeNull();
  });

  it("does not mark resumed a run whose turn wakeup came after its end, or was not acked or not delivered", async () => {
    const { client, db } = await setup();
    const cases = [
      { issue: "WT-1", at: "2026-11-10T08:40:00.000Z", ackedAt: "2026-11-10T08:41:00.000Z", delivered: true, resumed: true },
      { issue: "WT-2", at: "2026-11-10T09:00:00.000Z", ackedAt: "2026-11-10T09:01:00.000Z", delivered: true, resumed: false },
      { issue: "WT-3", at: "2026-11-10T08:40:00.000Z", ackedAt: null, delivered: true, resumed: false },
      { issue: "WT-4", at: "2026-11-10T08:40:00.000Z", ackedAt: "2026-11-10T08:41:00.000Z", delivered: false, resumed: false },
      { issue: "WT-5", at: "2026-11-10T08:00:30.000Z", ackedAt: "2026-11-10T08:41:00.000Z", delivered: true, resumed: false },
    ];
    // Each run: claimed at 08:01, done at 08:50. Each has one drained wakeup at its time.
    const ids: string[] = [];
    for (const [i, c] of cases.entries()) {
      const { run } = await client.watches.create({ issue: c.issue });
      await times(db, run.id, { createdAt: "2026-11-10T08:00:00.000Z", claimedAt: "2026-11-10T08:01:00.000Z", statusAt: "2026-11-10T08:50:00.000Z" }, { status: "done" });
      await db.insert(wakeups).values({ id: randomUUID(), runId: run.id, reason: "drained", refId: run.id, createdAt: c.at, ackedAt: c.ackedAt, delivered: c.delivered });
      await merge(client, run.watchId!, i + 1, "2026-11-10T10:00:00.000Z");
      ids.push(run.id);
    }
    const prs = await client.metrics.prs(range);
    const resumedOf = (n: number) => prs.find((p) => p.prUrl === PR(n))!.runs[0]!;
    expect(cases.map((c, i) => [c.issue, resumedOf(i + 1).id, resumedOf(i + 1).resumed])).toEqual(cases.map((c, i) => [c.issue, ids[i], c.resumed]));
  });

  it("leaves out a run of kind chat", async () => {
    const { client, db } = await setup();
    await syncTodo(client);
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "done" });
    const second = await client.watches.startRun(run.watchId!, { kind: "dev" });
    await db.update(runs).set({ kind: "chat", status: "done" }).where(eq(runs.id, second.id));
    await merge(client, run.watchId!, 1, new Date().toISOString());
    const [pr] = await client.metrics.prs({ team: "WT" });
    expect(pr!.runs.map((r) => r.id)).toEqual([run.id]);
  });

  it("gives 200 for an early to with no from: the default from is not before the year 1", async () => {
    const { call } = await setup();
    const early = await call("GET", "/metrics/prs?team=WT&to=0001-01-05T00:00:00.000Z");
    expect(early.status).toBe(200);
    expect(early.body).toEqual([]);
  });

  it("gives 400 for from after to, a date that is not valid, or no team", async () => {
    const { call } = await setup();
    const after = await call("GET", "/metrics/prs?team=WT&from=2026-11-15T00:00:00.000Z&to=2026-11-01T00:00:00.000Z");
    expect(after.status).toBe(400);
    expect(after.body.issues).toEqual([{ path: "from", message: "from is after to" }]);
    expect((await call("GET", "/metrics/prs?team=WT&from=yesterday")).status).toBe(400);
    expect((await call("GET", "/metrics/prs?team=WT&to=2026-13-01T00:00:00.000Z")).status).toBe(400);
    expect((await call("GET", "/metrics/prs")).status).toBe(400);
  });
});
