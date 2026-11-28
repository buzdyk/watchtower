import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  CANCELED_BY_OVERSEER,
  CANCELED_BY_USER,
  type Client,
  type CreateUsage,
  DEFAULT_TEAM_SETTINGS,
  drainedError,
  EXTRACTION_QUESTION,
  type ExtractionAction,
  type ExtractionDecider,
  type ExtractionStatus,
  type FileThen,
  type HandoffOutcome,
  type HandoffShape,
  JevAgreement,
  MetricsPr,
  type RunKind,
  WRITER_HEADERS,
} from "@watchtower/contract";
import { bundles, bundleVersions, extractionHints, extractions, findings, reviews, runs, runTurns, teamSettingsVersions, wakeups, watches } from "../src/db/schema.ts";
import { agentRun, decisionInput, findingInput, questionInput, setup, syncTodo, TOKEN, prefixTeam } from "./helpers.ts";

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
            turns: [expect.objectContaining({ n: 1, endStatus: "done", wakeupReason: null })],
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
            // The test sets the status done in the store, so the turn stays open.
            turns: [expect.objectContaining({ n: 1, endedAt: null, endStatus: null })],
          },
        ],
        rework: {
          rounds: 0,
          blockingFindings: 0,
          regrillBlocking: null,
          proofDefects: null,
          handoffRuns: 0,
          outcomes: 0,
          mergeRuns: 0,
          answerRuns: 0,
          handBacks: 0,
          extractions: { recorded: 0, filed: 0, dropped: 0, fixed: 0 },
          questions: 0,
          notTaken: { user: 0, overseer: 0 },
        },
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
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
      ["WT-1", "WT-2", "WT-3", "WT-4", "WT-5", "WT-6"].map((issue) => client.watches.create({ issue }, { team: prefixTeam(issue) }).then((r) => r.run)),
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
    const recent = (await client.watches.create({ issue: "WT-1" }, { team: "WT" })).run;
    const old = (await client.watches.create({ issue: "WT-2" }, { team: "WT" })).run;
    const future = (await client.watches.create({ issue: "WT-3" }, { team: "WT" })).run;
    await merge(client, recent.watchId!, 1, new Date(Date.now() - 29 * 86_400_000).toISOString());
    await merge(client, old.watchId!, 2, new Date(Date.now() - 31 * 86_400_000).toISOString());
    // A merge after now is out of the range.
    await merge(client, future.watchId!, 3, new Date(Date.now() + 86_400_000).toISOString());
    expect((await client.metrics.prs({ team: "WT" })).map((p) => p.prUrl)).toEqual([PR(1)]);
  });

  it("a run that failed in the queue has no claim, no slot wait and no span, and keeps its usage", async () => {
    const { client, db } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
        turns: [],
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
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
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

  it("gives the turns of a run in order, and null for a claimed run from before the turn log", async () => {
    const { client, db } = await setup();
    await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.watches.create({ issue: "WT-2" }, { team: "WT" });
    const logged = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    const interrupted = await client.runs.interrupt(logged.id, drainedError("Next: open the PR."), { drained: true, runner: RUNNER });
    const [wakeup] = await client.wakeups.pending({ team: "WT" });
    const second = await client.runs.update(logged.id, { status: "running", error: null, wakeupId: wakeup!.id, runner: RUNNER });
    await client.wakeups.ack(wakeup!.id);
    const done = await client.runs.update(logged.id, { status: "done", runner: RUNNER });
    const old = (await client.runs.claim({ runner: RUNNER, team: "WT" }))!;
    await client.runs.update(old.id, { status: "done", runner: RUNNER });
    await db.delete(runTurns).where(eq(runTurns.runId, old.id));
    const now = new Date().toISOString();
    await merge(client, logged.watchId!, 1, now);
    await merge(client, old.watchId!, 2, now);
    const prs = await client.metrics.prs({ team: "WT" });
    const runOf = (prUrl: string) => prs.find((p) => p.prUrl === prUrl)!.runs[0]!;
    expect(runOf(PR(1)).turns).toEqual([
      { n: 1, queuedAt: logged.createdAt, startedAt: logged.claimedAt, endedAt: interrupted.statusAt, endStatus: "interrupted", wakeupReason: null },
      // The interrupt writes the drained wakeup before the end of turn 1: turn 2 waits from that end.
      { n: 2, queuedAt: interrupted.statusAt, startedAt: second.statusAt, endedAt: done.statusAt, endStatus: "done", wakeupReason: "drained" },
    ]);
    expect(runOf(PR(2))).toMatchObject({ id: old.id, turns: null });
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
      const { run } = await client.watches.create({ issue: c.issue }, { team: prefixTeam(c.issue) });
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

  it("leaves out a canceled run, and keeps a failed run with the cancel error and no stop and a stopped run with no error", async () => {
    const { client, db } = await setup();
    await syncTodo(client);
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "done" });
    const watchId = run.watchId!;
    const canceled = await client.watches.startRun(watchId, { kind: "handoff" });
    expect(await client.runs.cancel(canceled.id)).toMatchObject({ status: "failed", error: CANCELED_BY_USER, stoppedAt: expect.any(String) });
    const at = new Date().toISOString();
    const row = (more: { status: "failed"; error: string | null; stoppedAt: string | null }) => ({ id: randomUUID(), watchId, issue: "WT-1", kind: "dev" as const, prompt: "", createdAt: at, updatedAt: at, statusAt: at, ...more });
    const overseer = row({ status: "failed", error: CANCELED_BY_OVERSEER, stoppedAt: at });
    const noStop = row({ status: "failed", error: CANCELED_BY_USER, stoppedAt: null });
    const noError = row({ status: "failed", error: null, stoppedAt: at });
    await db.insert(runs).values([overseer, noStop, noError]);
    await merge(client, watchId, 1, new Date().toISOString());
    const [pr] = await client.metrics.prs({ team: "WT" });
    expect(new Set(pr!.runs.map((r) => r.id))).toEqual(new Set([run.id, noStop.id, noError.id]));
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

  describe("rework", () => {
    const at = "2026-11-10T09:00:00.000Z";
    // A done run of the watch. more overrides the columns.
    async function doneRun(db: Db, watchId: string, kind: RunKind, more: Partial<typeof runs.$inferInsert> = {}) {
      const id = randomUUID();
      await db.insert(runs).values({ id, watchId, issue: "WT-1", kind, status: "done", createdAt: at, updatedAt: at, statusAt: at, ...more });
      return id;
    }
    // A review round on repo#pr, with the findings of the labels.
    async function round(db: Db, reviewerRunId: string, repo: string, pr: number, labels: string[]) {
      const id = randomUUID();
      await db.insert(reviews).values({ id, repo, pr, headSha: "abc1234", reviewerRunId, createdAt: at });
      for (const label of labels) {
        const { severity, ...f } = findingInput(label);
        await db.insert(findings).values({ id: randomUUID(), reviewId: id, ...f, severity: severity as "blocking", side: "RIGHT", createdAt: at });
      }
    }
    const reworkOf = async (client: Client) => (await client.metrics.prs({ team: "WT" }))[0]!.rework;

    it("counts the rounds and the blocking findings of the PR, also a round from before the current PR URL, and not a round of another PR", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      const watchId = run.watchId!;
      const handoff = await doneRun(db, watchId, "handoff");
      await round(db, handoff, "buzdyk/watchtower", 1, ["B1", "B2", "N1"]);
      // The same PR, with the repo in other letter case.
      await round(db, handoff, "Buzdyk/WatchTower", 1, ["B1", "N1"]);
      await round(db, handoff, "buzdyk/watchtower", 2, ["B1"]);
      await round(db, handoff, "buzdyk/other", 1, ["B1"]);
      // The watch had PR 2 before its PR 1: the rounds of PR 2 are of another PR.
      await client.watches.setPr(watchId, { prUrl: PR(2) });
      await merge(client, watchId, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ rounds: 2, blockingFindings: 3 });
    });

    it("gives no rounds for a PR number above the range of a Postgres integer", async () => {
      const { call, client } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      const prUrl = "https://github.com/buzdyk/watchtower/pull/3000000000";
      await client.watches.setPr(run.watchId!, { prUrl });
      await client.watches.merged(run.watchId!, { prUrl, mergedAt: new Date().toISOString() });
      const { status, body } = await call("GET", "/metrics/prs?team=WT");
      expect(status).toBe(200);
      expect(body[0].rework.rounds).toBe(0);
    });

    it("counts a round of the PR from a run of another watch", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      const other = (await client.watches.create({ issue: "WT-2" }, { team: "WT" })).run;
      await round(db, await doneRun(db, other.watchId!, "handoff"), "buzdyk/watchtower", 1, ["B1"]);
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ rounds: 1, blockingFindings: 1 });
    });

    it("counts each handoff, merge and answer run, the hand-backs, and the sums of the handoff outcomes", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      const watchId = run.watchId!;
      const outcome = (regrillBlocking: number, proofDefects: number) => ({
        sliceBlocking: null,
        sliceNonBlocking: null,
        regrillBlocking,
        proofDefects,
        shotOnlyDefects: null,
        rounds: 0,
      });
      await doneRun(db, watchId, "handoff", { handoffOutcome: outcome(2, 1), handedBack: true });
      // The second handoff run of the PR.
      await doneRun(db, watchId, "handoff", { handoffOutcome: outcome(1, 3) });
      await doneRun(db, watchId, "handoff", { status: "failed" });
      await doneRun(db, watchId, "merge");
      await doneRun(db, watchId, "answer");
      await doneRun(db, watchId, "answer");
      await merge(client, watchId, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({
        handoffRuns: 3,
        outcomes: 2,
        mergeRuns: 1,
        answerRuns: 2,
        handBacks: 1,
        regrillBlocking: 3,
        proofDefects: 4,
      });
    });

    it("gives null sums of the handoff outcomes for a PR whose handoff runs have no outcome", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      await doneRun(db, run.watchId!, "handoff", { handedBack: true });
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ handoffRuns: 1, outcomes: 0, regrillBlocking: null, proofDefects: null });
    });

    it("counts the extractions of the watch by status", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
      const watchId = run.watchId!;
      const other = (await client.watches.create({ issue: "WT-2" }, { team: "WT" })).run;
      const extraction = (watch: string, runId: string, status: "unfiled" | "filed" | "dropped" | "fixing" | "fixed") =>
        db.insert(extractions).values({ id: randomUUID(), watchId: watch, runId, title: "T", body: "", team: "WT", status, createdAt: at });
      for (const status of ["unfiled", "filed", "filed", "dropped", "fixing", "fixed"] as const) await extraction(watchId, run.id, status);
      await extraction(other.watchId!, other.id, "filed");
      await merge(client, watchId, 1, new Date().toISOString());
      expect((await reworkOf(client)).extractions).toEqual({ recorded: 6, filed: 2, dropped: 1, fixed: 1 });
    });

    it("counts the questions and the answers that did not take the recommendation, by user or overseer, and not a recorded decision", async () => {
      const { app, client } = await setup();
      const run = await agentRun(client, "WT-1");
      const ask = () => client.questions.create(questionInput(run.id));
      const answer = (id: string, body: object, headers: Record<string, string> = {}) =>
        app.request(`/questions/${id}/answer`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      // Taken: the key of the recommendation.
      expect((await answer((await ask()).id, { optionKey: "a", text: null })).status).toBe(200);
      // Not taken by the user: another key, and a free-text answer only.
      expect((await answer((await ask()).id, { optionKey: "b", text: null })).status).toBe(200);
      expect((await answer((await ask()).id, { optionKey: null, text: "Neither." })).status).toBe(200);
      // Not taken by the overseer, and by the overseer on behalf of the user, which is the user (ADR 0040).
      expect((await answer((await ask()).id, { optionKey: "b", text: null }, { [WRITER_HEADERS.actor]: "overseer" })).status).toBe(200);
      const onBehalf = { [WRITER_HEADERS.actor]: "overseer", [WRITER_HEADERS.onBehalf]: "user" };
      expect((await answer((await ask()).id, { optionKey: "b", text: null }, onBehalf)).status).toBe(200);
      // A recorded decision is not a question, also with a pick that is not the first option.
      await client.questions.record(decisionInput(run.id));
      await client.questions.record({ ...decisionInput(run.id), pick: "b" });
      // An open question of a run that is then stopped.
      await ask();
      await client.runs.stop(run.id);
      // A question of a watch that is not merged, with an answer that does not take the recommendation.
      const other = await agentRun(client, "WT-2");
      const otherQuestion = await client.questions.create(questionInput(other.id));
      expect((await answer(otherQuestion.id, { optionKey: "b", text: null })).status).toBe(200);
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ questions: 6, notTaken: { user: 3, overseer: 1 } });
    });

    it("a question that a failed run closes counts in questions and not in notTaken", async () => {
      const { client } = await setup();
      const run = await agentRun(client, "WT-1");
      await client.questions.create(questionInput(run.id));
      // The run fails: watchtower answers the open question with no option key.
      await client.runs.update(run.id, { status: "failed", error: "The run crashed.", closeQuestions: "The run failed." });
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ questions: 1, notTaken: { user: 0, overseer: 0 } });
    });
  });
});

const JEV = "jev-latest@1.14.0";
const JEV_OLD = "jev-latest@1.13.0";
// Mondays of the weeks of the tests.
const WEEK_1 = "2026-11-02";
const WEEK_2 = "2026-11-09";

// The probabilities of a hint whose top action is top.
const sure = (top: ExtractionAction) => ({ file: 0.05, drop: 0.05, fix: 0.05, scope: 0.05, dev: 0.05, [top]: 0.8 });

// An extraction of the run with a hint of Jev, then the final status at decidedAt. then: the start after a filing.
// by: the decider, the user when not given.
async function decided(
  client: Client,
  db: Db,
  runId: string,
  hint: { top: ExtractionAction; model?: string } | null,
  final: { status: ExtractionStatus; at: string | null; then?: FileThen; by?: ExtractionDecider },
) {
  const e = await client.extractions.record({ runId, title: "Retry the sync", body: "It stops.", team: "WT" });
  if (hint) await client.extractions.addHint(e.id, { question: EXTRACTION_QUESTION, model: hint.model ?? JEV, probabilities: sure(hint.top) });
  await db.update(extractions).set({ status: final.status, decidedAt: final.at, decidedBy: final.by ?? "user" }).where(eq(extractions.id, e.id));
  if (final.then) {
    const at = final.at ?? "2026-11-10T09:00:00.000Z";
    await db.insert(wakeups).values({ id: randomUUID(), runId, reason: "file-extraction", refId: e.id, createdAt: at, ackedAt: at, then: final.then });
  }
  return e;
}

const jev = { pOutput: 0.92, pLight: 0.85, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 30, testLines: 10, maxRounds: 2 };
const shapes = {
  noJev: { proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2 },
  outputLight: { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: JEV, ...jev },
  outputSkim: { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", model: JEV, ...jev, pLight: 0.5 },
  pathFull: { proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path", model: JEV, ...jev, reviewPaths: ["packages/api/src/db/schema.ts"] },
  shotsFull: { proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "jev-unsure", model: JEV, ...jev, pOutput: 0.5, pLight: 0.5 },
} satisfies Record<string, HandoffShape>;
const outcomes = {
  clean: { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 0, proofDefects: 0, shotOnlyDefects: null, rounds: 0 },
  regrill: { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 1, proofDefects: 0, shotOnlyDefects: null, rounds: 0 },
  defect: { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 0, proofDefects: 2, shotOnlyDefects: null, rounds: 0 },
  fullClean: { sliceBlocking: 0, sliceNonBlocking: 1, regrillBlocking: 0, proofDefects: 0, shotOnlyDefects: 0, rounds: 0 },
  sliceBlocker: { sliceBlocking: 3, sliceNonBlocking: 1, regrillBlocking: 0, proofDefects: 0, shotOnlyDefects: 0, rounds: 0 },
} satisfies Record<string, HandoffOutcome>;

// A handoff run on a new watch of the issue, created at createdAt, with the shape and the outcome.
async function handoff(client: Client, db: Db, issue: string, createdAt: string, shape: HandoffShape | null, outcome: HandoffOutcome | null) {
  const { run } = await client.watches.create({ issue, kind: "handoff" }, { team: prefixTeam(issue) });
  await db.update(runs).set({ createdAt, handoffShape: shape, handoffOutcome: outcome }).where(eq(runs.id, run.id));
  return run;
}

describe("GET /metrics/jev", () => {
  it("counts the top action of each hint against the final action, by Jev model and week, the newest week first", async () => {
    const { call, client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    // Matches: the top action is the final action.
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-11T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "fix" }, { status: "fixed", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "file" }, { status: "filed", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "scope" }, { status: "filed", at: "2026-11-10T09:00:00.000Z", then: "scope" });
    // Misses: the user did another action.
    await decided(client, db, run.id, { top: "file" }, { status: "filed", at: "2026-11-10T09:00:00.000Z", then: "dev" });
    await decided(client, db, run.id, { top: "drop", model: JEV_OLD }, { status: "fixed", at: "2026-11-03T09:00:00.000Z" });

    const { status, body } = await call("GET", "/metrics/jev?team=WT&from=2026-11-01T00:00:00.000Z&to=2026-11-15T00:00:00.000Z");
    expect(status).toBe(200);
    expect(body.extraction).toEqual([
      { model: JEV, week: WEEK_2, hint: "drop", final: "drop", count: 2 },
      { model: JEV, week: WEEK_2, hint: "file", final: "dev", count: 1 },
      { model: JEV, week: WEEK_2, hint: "file", final: "file", count: 1 },
      { model: JEV, week: WEEK_2, hint: "fix", final: "fix", count: 1 },
      { model: JEV, week: WEEK_2, hint: "scope", final: "scope", count: 1 },
      { model: JEV_OLD, week: WEEK_1, hint: "drop", final: "fix", count: 1 },
    ]);
    expect(JevAgreement.parse(body)).toEqual(body);
    expect(await client.metrics.jev(range)).toEqual(body);
  });

  it("a plain File after a failed Scope filing counts as file", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const e = await decided(client, db, run.id, { top: "scope" }, { status: "unfiled", at: null });
    await client.extractions.file(e.id, { then: "scope" });
    const scope = (await client.wakeups.pending({ team: "WT" })).find((w) => w.refId === e.id)!;
    await client.extractions.fail(e.id, { wakeupId: scope.id, error: "Linear is down." });
    await client.extractions.file(e.id);
    await client.extractions.link(e.id, { issue: "WT-200" });
    await db.update(extractions).set({ decidedAt: "2026-11-10T09:00:00.000Z" }).where(eq(extractions.id, e.id));
    expect((await client.metrics.jev(range)).extraction).toEqual([{ model: JEV, week: WEEK_2, hint: "scope", final: "file", count: 1 }]);
  });

  it("leaves out an unfiled or a fixing extraction, one with no hint, a decision out of the range and another team", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    // A decidedAt in the range: only the status leaves them out.
    await decided(client, db, run.id, { top: "drop" }, { status: "unfiled", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "fix" }, { status: "fixing", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, null, { status: "dropped", at: "2026-11-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-10-10T09:00:00.000Z" });
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-20T09:00:00.000Z" });
    const other = await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-10T09:00:00.000Z" });
    await db.update(extractions).set({ team: "NS" }).where(eq(extractions.id, other.id));
    expect((await client.metrics.jev(range)).extraction).toEqual([]);
    expect((await client.metrics.jev({ ...range, team: "NS" })).extraction).toEqual([{ model: JEV, week: WEEK_2, hint: "drop", final: "drop", count: 1 }]);
  });

  it("leaves out a decision that the user did not make: an action of Jev, of the overseer, or a leftover of the merge", async () => {
    const { client, db } = await setup({ extractionAuto: true });
    const run = await agentRun(client, "WT-1");
    // With auto, the api drops the extraction for the answer drop of the hint: a decision of Jev.
    const auto = await client.extractions.record({ runId: run.id, title: "Retry the sync", body: "It stops.", team: "WT" });
    await client.extractions.addHint(auto.id, { question: EXTRACTION_QUESTION, model: JEV, probabilities: { ...sure("drop"), drop: 0.97 } });
    expect(await client.extractions.get(auto.id)).toMatchObject({ status: "dropped", decidedBy: "jev" });
    await db.update(extractions).set({ decidedAt: "2026-11-10T09:00:00.000Z" }).where(eq(extractions.id, auto.id));
    await decided(client, db, run.id, { top: "file" }, { status: "filed", at: "2026-11-10T09:00:00.000Z", by: "watchtower" });
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-10T09:00:00.000Z", by: "overseer" });
    expect((await client.metrics.jev(range)).extraction).toEqual([]);
  });

  it("counts an extraction one time: only its newest hint, not the older hint for another question", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const e = await decided(client, db, run.id, { top: "drop" }, { status: "unfiled", at: null });
    await client.extractions.addHint(e.id, { question: "extraction@v2", model: JEV, probabilities: sure("file") });
    // The v2 hint is the newest: its top action file counts, not the drop of the v1 hint.
    await db.update(extractionHints).set({ createdAt: "2026-11-09T09:00:00.000Z" }).where(and(eq(extractionHints.extractionId, e.id), eq(extractionHints.question, EXTRACTION_QUESTION)));
    await db.update(extractionHints).set({ createdAt: "2026-11-09T10:00:00.000Z" }).where(and(eq(extractionHints.extractionId, e.id), eq(extractionHints.question, "extraction@v2")));
    await db.update(extractions).set({ status: "dropped", decidedAt: "2026-11-10T09:00:00.000Z" }).where(eq(extractions.id, e.id));
    expect((await client.metrics.jev(range)).extraction).toEqual([{ model: JEV, week: WEEK_2, hint: "file", final: "drop", count: 1 }]);
  });

  it("counts an extraction with only a hint for an old question", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    const e = await decided(client, db, run.id, null, { status: "unfiled", at: null });
    await client.extractions.addHint(e.id, { question: "extraction@v0", model: JEV_OLD, probabilities: sure("drop") });
    await db.update(extractions).set({ status: "dropped", decidedAt: "2026-11-10T09:00:00.000Z" }).where(eq(extractions.id, e.id));
    expect((await client.metrics.jev(range)).extraction).toEqual([{ model: JEV_OLD, week: WEEK_2, hint: "drop", final: "drop", count: 1 }]);
  });

  it("puts a Sunday in the week of the Monday before it, gives the first action of a tie, and sorts the models of a week", async () => {
    const { client, db } = await setup();
    const run = await agentRun(client, "WT-1");
    // A Sunday late in the UTC day: the week of the Monday before it.
    await decided(client, db, run.id, { top: "drop" }, { status: "dropped", at: "2026-11-08T23:30:00.000Z" });
    // The last millisecond of a Sunday. file and drop have the same probability: file is first in the order of
    // ExtractionAction.
    const tie = await decided(client, db, run.id, null, { status: "unfiled", at: null });
    await client.extractions.addHint(tie.id, { question: EXTRACTION_QUESTION, model: JEV, probabilities: { file: 0.4, drop: 0.4, fix: 0.1, scope: 0.05, dev: 0.05 } });
    await db.update(extractions).set({ status: "dropped", decidedAt: "2026-11-15T23:59:59.999Z" }).where(eq(extractions.id, tie.id));
    // A second model in the same week: the lower model string is first.
    await decided(client, db, run.id, { top: "drop", model: JEV_OLD }, { status: "dropped", at: "2026-11-10T09:00:00.000Z" });

    expect((await client.metrics.jev({ ...range, to: "2026-11-16T00:00:00.000Z" })).extraction).toEqual([
      { model: JEV_OLD, week: WEEK_2, hint: "drop", final: "drop", count: 1 },
      { model: JEV, week: WEEK_2, hint: "file", final: "drop", count: 1 },
      { model: JEV, week: WEEK_1, hint: "drop", final: "drop", count: 1 },
    ]);
  });

  it("counts each handoff run with a Jev answer and an outcome by model, week, review, proof and outcome", async () => {
    const { client, db } = await setup();
    // skim or light with found: the pick was too light.
    await handoff(client, db, "WT-1", "2026-11-10T09:00:00.000Z", shapes.outputLight, outcomes.regrill);
    await handoff(client, db, "WT-2", "2026-11-10T10:00:00.000Z", shapes.outputLight, outcomes.defect);
    // light with clean, twice.
    await handoff(client, db, "WT-3", "2026-11-11T09:00:00.000Z", shapes.outputLight, outcomes.clean);
    await handoff(client, db, "WT-4", "2026-11-12T09:00:00.000Z", shapes.outputLight, outcomes.clean);
    // full with clean: more care than needed.
    await handoff(client, db, "WT-5", "2026-11-03T09:00:00.000Z", shapes.shotsFull, outcomes.fullClean);
    expect((await client.metrics.jev(range)).handoff).toEqual([
      { model: JEV, week: WEEK_2, review: "light", proof: "output", outcome: "clean", count: 2 },
      { model: JEV, week: WEEK_2, review: "light", proof: "output", outcome: "found", count: 2 },
      { model: JEV, week: WEEK_1, review: "full", proof: "shots", outcome: "clean", count: 1 },
    ]);
  });

  it("a full run with a slice-grill blocker and no re-grill blocker or defect is found (ADR 0031)", async () => {
    const { client, db } = await setup();
    await handoff(client, db, "WT-1", "2026-11-10T09:00:00.000Z", shapes.shotsFull, outcomes.sliceBlocker);
    expect((await client.metrics.jev(range)).handoff).toEqual([{ model: JEV, week: WEEK_2, review: "full", proof: "shots", outcome: "found", count: 1 }]);
  });

  it("leaves out a review that a rule forced: a full review for review-path, a skim review for size", async () => {
    const { client, db } = await setup();
    await handoff(client, db, "WT-1", "2026-11-10T09:00:00.000Z", shapes.pathFull, outcomes.clean);
    await handoff(client, db, "WT-2", "2026-11-10T09:00:00.000Z", shapes.outputSkim, outcomes.defect);
    expect((await client.metrics.jev(range)).handoff).toEqual([]);
  });

  it("leaves out a handoff run with no Jev answer, with no outcome, out of the range or of another team", async () => {
    const { client, db } = await setup();
    await handoff(client, db, "WT-1", "2026-11-10T09:00:00.000Z", shapes.noJev, outcomes.fullClean);
    await handoff(client, db, "WT-2", "2026-11-10T09:00:00.000Z", shapes.outputLight, null);
    await handoff(client, db, "WT-3", "2026-10-10T09:00:00.000Z", shapes.outputLight, outcomes.clean);
    await handoff(client, db, "WT-5", "2026-11-20T09:00:00.000Z", shapes.outputLight, outcomes.clean);
    const other = await handoff(client, db, "WT-4", "2026-11-10T09:00:00.000Z", shapes.outputLight, outcomes.clean);
    await db.update(watches).set({ team: "NS" }).where(eq(watches.id, other.watchId!));
    expect((await client.metrics.jev(range)).handoff).toEqual([]);
    expect((await client.metrics.jev({ ...range, team: "NS" })).handoff).toHaveLength(1);
  });

  it("an output proof shows no shot-only defect: the outcome PATCH refuses one", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" }, { team: "WT" });
    await client.runs.claim({ runner: RUNNER, team: "WT" });
    await client.runs.update(run.id, { handoffShape: shapes.outputLight, runner: RUNNER });
    const outcome = { ...outcomes.defect, shotOnlyDefects: 1 };
    await expect(client.runs.update(run.id, { handoffOutcome: outcome, runner: RUNNER })).rejects.toMatchObject({ status: 400 });
    expect((await client.metrics.jev({ team: "WT" })).handoff).toEqual([]);
  });

  it("gives 400 for from after to, or no team", async () => {
    const { call } = await setup();
    expect((await call("GET", "/metrics/jev?team=WT&from=2026-11-15T00:00:00.000Z&to=2026-11-01T00:00:00.000Z")).status).toBe(400);
    expect((await call("GET", "/metrics/jev")).status).toBe(400);
  });
});
