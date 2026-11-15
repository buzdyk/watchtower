import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { type Client, type CreateUsage, drainedError, MetricsPr, type RunKind, WRITER_HEADERS } from "@watchtower/contract";
import { bundles, bundleVersions, extractions, findings, reviews, runs, runTurns, wakeups, watches } from "../src/db/schema.ts";
import { agentRun, decisionInput, findingInput, questionInput, setup, syncTodo, TOKEN } from "./helpers.ts";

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

  it("gives the turns of a run in order, and null for a claimed run from before the turn log", async () => {
    const { client, db } = await setup();
    await client.watches.create({ issue: "WT-1" });
    await client.watches.create({ issue: "WT-2" });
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
      const { run } = await client.watches.create({ issue: "WT-1" });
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
      const { run } = await client.watches.create({ issue: "WT-1" });
      const prUrl = "https://github.com/buzdyk/watchtower/pull/3000000000";
      await client.watches.setPr(run.watchId!, { prUrl });
      await client.watches.merged(run.watchId!, { prUrl, mergedAt: new Date().toISOString() });
      const { status, body } = await call("GET", "/metrics/prs?team=WT");
      expect(status).toBe(200);
      expect(body[0].rework.rounds).toBe(0);
    });

    it("counts a round of the PR from a run of another watch", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" });
      const other = (await client.watches.create({ issue: "WT-2" })).run;
      await round(db, await doneRun(db, other.watchId!, "handoff"), "buzdyk/watchtower", 1, ["B1"]);
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ rounds: 1, blockingFindings: 1 });
    });

    it("counts each handoff, merge and answer run, the hand-backs, and the sums of the handoff outcomes", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" });
      const watchId = run.watchId!;
      const outcome = (regrillBlocking: number, proofDefects: number) => ({
        sliceBlocking: null,
        sliceNonBlocking: null,
        regrillBlocking,
        proofDefects,
        shotOnlyDefects: null,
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
      const { run } = await client.watches.create({ issue: "WT-1" });
      await doneRun(db, run.watchId!, "handoff", { handedBack: true });
      await merge(client, run.watchId!, 1, new Date().toISOString());
      expect(await reworkOf(client)).toMatchObject({ handoffRuns: 1, outcomes: 0, regrillBlocking: null, proofDefects: null });
    });

    it("counts the extractions of the watch by status", async () => {
      const { client, db } = await setup();
      const { run } = await client.watches.create({ issue: "WT-1" });
      const watchId = run.watchId!;
      const other = (await client.watches.create({ issue: "WT-2" })).run;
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
