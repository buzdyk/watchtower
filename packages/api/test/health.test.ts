import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, HEARTBEAT_GAP_MS, LEASE_TTL_MS, type RunKind } from "@watchtower/contract";
import type { Store } from "../src/db/index.ts";
import { runnerLeaseLog, runnerReport, runs } from "../src/db/schema.ts";
import { errorGroup } from "../src/routes/health.ts";
import { setup, startRun } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

const A = { runner: "00000000-0000-4000-8000-00000000000a", pid: 101 };
const B = { runner: "00000000-0000-4000-8000-00000000000b", pid: 202 };

const T0 = Date.parse("2026-11-15T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

// The clock of the API at ms.
const at = (ms: number) => vi.setSystemTime(new Date(ms));

const zero = { scoping: 0, dev: 0, review: 0, handoff: 0, merge: 0, answer: 0, chat: 0, ops: 0, check: 0 };

// A run of a new watch on the issue, with these columns.
async function runWith(client: Client, db: Store, issue: string, set: Partial<typeof runs.$inferInsert>) {
  const run = await startRun(client, issue);
  await db.update(runs).set(set).where(eq(runs.id, run.id));
  return run.id;
}

describe("GET /teams/:team/health", () => {
  it("gives null slots and empty lists for a team with no runner report", async () => {
    const { client } = await setup();
    expect(await client.teams.health("WT")).toEqual({
      slots: { maxRuns: null, forced: null, active: zero, queued: zero, oldestQueuedAt: null },
      failedLastHour: [],
      restarts: [],
      heartbeatGaps: [],
    });
  });

  it("gives null slots when only the lease made the row, and the slots of the last report after it", async () => {
    const { client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    expect((await client.teams.health("WT")).slots).toMatchObject({ maxRuns: null, forced: null });
    await client.runner.report({ claimStop: null, usageLimit: null, slots: { maxRuns: 5, active: 2, forced: 1 } }, { team: "WT" });
    expect((await client.teams.health("WT")).slots).toMatchObject({ maxRuns: 5, forced: 1 });
  });

  it("gives 400 for a team or a since that is not valid", async () => {
    const { call } = await setup();
    expect((await call("GET", "/teams/wt/health")).status).toBe(400);
    expect((await call("GET", "/teams/WT/health?since=yesterday")).status).toBe(400);
  });

  it("counts the running and the queued runs of the team by kind", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "dev", status: "running" });
    await runWith(client, db, "WT-2", { kind: "dev", status: "running" });
    await runWith(client, db, "WT-3", { kind: "review", status: "queued" });
    // A waiting run holds no slot, and a run of another team is not counted.
    await runWith(client, db, "WT-4", { kind: "merge", status: "waiting" });
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await runWith(client, db, "NS-1", { kind: "dev", status: "running" });
    const { slots } = await client.teams.health("WT");
    expect(slots.active).toEqual({ ...zero, dev: 2 } satisfies Record<RunKind, number>);
    expect(slots.queued).toEqual({ ...zero, review: 1 });
    expect((await client.teams.health("NS")).slots.active).toEqual({ ...zero, dev: 1 });
  });

  it("counts a queued run that a blocker holds or that waits for a check in queued, but not in oldestQueuedAt", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "dev", status: "queued", statusAt: iso(T0), heldBy: ["WT-9"] });
    await runWith(client, db, "WT-2", { kind: "check", status: "running", statusAt: iso(T0 + 1_000) });
    await runWith(client, db, "WT-3", { kind: "check", status: "queued", statusAt: iso(T0 + 2_000) });
    await runWith(client, db, "WT-4", { kind: "review", status: "queued", statusAt: iso(T0 + 3_000) });
    await runWith(client, db, "WT-5", { kind: "dev", status: "queued", statusAt: iso(T0 + 4_000) });
    const { slots } = await client.teams.health("WT");
    expect(slots.queued).toEqual({ ...zero, dev: 2, check: 1, review: 1 });
    expect(slots.oldestQueuedAt).toBe(iso(T0 + 3_000));
  });

  it("gives a queued check run as the oldest when no check run of the team is active", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "check", status: "queued", statusAt: iso(T0) });
    await runWith(client, db, "WT-2", { kind: "dev", status: "queued", statusAt: iso(T0 + 1_000) });
    // A running check run of another team does not hold the queued check run of WT.
    await client.runner.report({ claimStop: null, usageLimit: null }, { team: "NS" });
    await runWith(client, db, "NS-1", { kind: "check", status: "running", statusAt: iso(T0 - 1_000) });
    expect((await client.teams.health("WT")).slots.oldestQueuedAt).toBe(iso(T0));
  });

  it("gives null oldestQueuedAt when each queued run is held", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "dev", status: "queued", heldBy: ["WT-9"] });
    const { slots } = await client.teams.health("WT");
    expect(slots.queued.dev).toBe(1);
    expect(slots.oldestQueuedAt).toBeNull();
  });

  it("gives null oldestQueuedAt when an overlap of paths holds the queued run, and its statusAt when the run is forced", async () => {
    const { client, db } = await setup();
    const heldByPaths = [{ issue: "WT-9", paths: ["docs/"] }];
    await runWith(client, db, "WT-1", { kind: "dev", status: "queued", statusAt: iso(T0), heldByPaths });
    expect((await client.teams.health("WT")).slots.oldestQueuedAt).toBeNull();
    await db.update(runs).set({ forcedAt: iso(T0) });
    expect((await client.teams.health("WT")).slots.oldestQueuedAt).toBe(iso(T0));
  });

  it("gives the statusAt of a run that went back to queued as its oldestQueuedAt, not its createdAt", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "dev", status: "queued", createdAt: iso(T0), statusAt: iso(T0 + 20 * 60_000) });
    expect((await client.teams.health("WT")).slots.oldestQueuedAt).toBe(iso(T0 + 20 * 60_000));
  });

  it("counts the ops runs by kind but not in oldestQueuedAt: the supervisor claims them, not the runner", async () => {
    const { client, db } = await setup();
    await runWith(client, db, "WT-1", { kind: "ops", status: "running", statusAt: iso(T0) });
    await runWith(client, db, "WT-2", { kind: "ops", status: "queued", statusAt: iso(T0 + 1_000) });
    const { slots } = await client.teams.health("WT");
    expect(slots.active).toEqual({ ...zero, ops: 1 });
    expect(slots.queued).toEqual({ ...zero, ops: 1 });
    expect(slots.oldestQueuedAt).toBeNull();
  });

  it("groups the failures of the last hour by error, with IDs, SHAs and numbers as a placeholder, newest first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(T0);
    const { client, db } = await setup();
    const failed = (issue: string, error: string | null, ago: number) =>
      runWith(client, db, issue, { kind: "dev", status: "failed", error, statusAt: iso(T0 - ago) });
    const old = await failed("WT-1", "git fetch failed: exit 128", 2 * 60 * 60_000);
    const a1 = await failed("WT-2", "run 2f1c7e4a-0b1d-4c3e-9f5a-6b7c8d9e0f12 lost its worktree at abc1234", 50 * 60_000);
    const b1 = await failed("WT-3", "git fetch failed: exit 128", 40 * 60_000);
    const a2 = await failed("WT-4", "run 9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a lost its worktree at 0fedcba98765", 30 * 60_000);
    const b2 = await failed("WT-5", "git fetch failed: exit 1", 20 * 60_000);
    const c1 = await failed("WT-6", null, 10 * 60_000);
    // A done run of the last hour is no failure.
    await runWith(client, db, "WT-7", { kind: "dev", status: "done", error: "git fetch failed: exit 128", statusAt: iso(T0) });
    const { failedLastHour } = await client.teams.health("WT");
    expect(failedLastHour).toEqual([
      { error: "", count: 1, runIds: [c1] },
      { error: "git fetch failed: exit <n>", count: 2, runIds: [b2, b1] },
      { error: "run <id> lost its worktree at <sha>", count: 2, runIds: [a2, a1] },
    ]);
    expect(failedLastHour.flatMap((g) => g.runIds)).not.toContain(old);
  });

  it("keeps words with only hex letters in the error group", () => {
    expect(errorGroup("deadbeef cafe facade 2026-11-15 at 10:00")).toBe("deadbeef cafe facade <n>-<n>-<n> at <n>:<n>");
    expect(errorGroup("PR #541 of WT-957 at 5ef0e9bd")).toBe("PR #<n> of WT-<n> at <sha>");
  });
});

describe("the runner lease log", () => {
  it("writes a restart row for the first take, a new pid and a new runner, and no row for a renew on time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + 10_000);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + 20_000);
    await client.runner.lease(A, { team: "WT" });
    // The same runner with a new pid.
    at(T0 + 25_000);
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    await client.runner.lease({ ...A, pid: 102 }, { team: "WT" });
    // A new runner after a release.
    at(T0 + 30_000);
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    await client.runner.lease(B, { team: "WT" });
    const health = await client.teams.health("WT");
    expect(health.restarts).toEqual([
      { at: iso(T0 + 30_000), ...B },
      { at: iso(T0 + 25_000), ...A, pid: 102 },
      { at: iso(T0), ...A },
    ]);
    expect(health.heartbeatGaps).toEqual([]);
  });

  it("writes no row for a take that another runner holds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + 5_000);
    expect((await client.runner.lease(B, { team: "WT" })).held).toBe(false);
    expect((await client.teams.health("WT")).restarts).toEqual([{ at: iso(T0), ...A }]);
  });

  it("writes a gap row for a renew more than 3 renew intervals after the last, and none at the limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    // At the limit: no gap.
    at(T0 + HEARTBEAT_GAP_MS);
    await client.runner.lease(A, { team: "WT" });
    const from = T0 + HEARTBEAT_GAP_MS;
    at(from + HEARTBEAT_GAP_MS + 1);
    await client.runner.lease(A, { team: "WT" });
    const health = await client.teams.health("WT");
    // The renew after the gap is no restart: the same runner and pid.
    expect(health.restarts).toEqual([{ at: iso(T0), ...A }]);
    expect(health.heartbeatGaps).toEqual([{ from: iso(from), to: iso(from + HEARTBEAT_GAP_MS + 1) }]);
  });

  it("writes a restart with a gap for a new runner long after the last heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    at(T0 + 5 * 60_000);
    await client.runner.lease(B, { team: "WT" });
    const health = await client.teams.health("WT");
    expect(health.restarts).toEqual([{ at: iso(T0 + 5 * 60_000), ...B }, { at: iso(T0), ...A }]);
    expect(health.heartbeatGaps).toEqual([{ from: iso(T0), to: iso(T0 + 5 * 60_000) }]);
  });

  it("gives an open gap first when a runner took the lease and its heartbeat stopped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + 5 * 60_000);
    expect((await client.teams.health("WT")).heartbeatGaps[0]).toEqual({ from: iso(T0), to: null });
  });

  it("gives no open gap while the heartbeat of the runner is fresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + HEARTBEAT_GAP_MS);
    expect((await client.teams.health("WT")).heartbeatGaps).toEqual([]);
  });

  it("compares a take with the last row of the log by seq, so a backward step of the clock of the API writes no false restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0 + 60_000);
    await client.runner.lease(A, { team: "WT" });
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    at(T0);
    await client.runner.lease(B, { team: "WT" });
    at(T0 + 10_000);
    await client.runner.lease(B, { team: "WT" });
    expect((await client.teams.health("WT")).restarts).toHaveLength(2);
  });

  it("compares the first take with the lease of runner_report when the team has no row of the log", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, db } = await setup();
    at(T0);
    await db.insert(runnerReport).values({
      team: "WT",
      leaseRunner: A.runner,
      leasePid: A.pid,
      leaseExpiresAt: iso(T0 + LEASE_TTL_MS - 5_000),
      heartbeatAt: iso(T0 - 5_000),
    });
    await client.runner.lease(A, { team: "WT" });
    const health = await client.teams.health("WT");
    expect(health.restarts).toEqual([]);
    expect(health.heartbeatGaps).toEqual([]);
  });

  it("gives the rows since the query, and since now - 24 h by default", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup();
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    at(T0 + 2 * 60 * 60_000);
    await client.runner.lease(B, { team: "WT" });
    at(T0 + 25 * 60 * 60_000);
    expect((await client.teams.health("WT")).restarts).toEqual([{ at: iso(T0 + 2 * 60 * 60_000), ...B }]);
    expect((await client.teams.health("WT", { since: iso(T0) })).restarts).toHaveLength(2);
    // Another team has its own log.
    expect((await client.teams.health("NS", { since: iso(T0) })).restarts).toEqual([]);
  });
});

describe("the prune of the runner lease log (WT-966)", () => {
  const DAY = 24 * 60 * 60_000;
  const X = { runner: "00000000-0000-4000-8000-00000000000c", pid: 303 };
  // A row of the log of the team at ms, as a take of the runner would write it.
  const logRow = (team: string, ms: number, who = X) => ({ team, at: iso(ms), ...who, restart: true, gapFrom: null });
  const logOf = (db: Store) =>
    db
      .select({ team: runnerLeaseLog.team, at: runnerLeaseLog.at, runner: runnerLeaseLog.runner })
      .from(runnerLeaseLog)
      .orderBy(asc(runnerLeaseLog.seq));

  it("deletes the rows of the team older than the retention in a take that writes a row, and the health gives only the rows that are left", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client } = await setup({ activityRetentionDays: 1 });
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    at(T0 + 2 * DAY);
    await client.runner.lease(B, { team: "WT" });
    const health = await client.teams.health("WT", { since: iso(T0 - DAY) });
    expect(health.restarts).toEqual([{ at: iso(T0 + 2 * DAY), ...B }]);
    expect(health.heartbeatGaps).toEqual([{ from: iso(T0), to: iso(T0 + 2 * DAY) }]);
  });

  it("deletes no row in a renew that writes no row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, db } = await setup({ activityRetentionDays: 1 });
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    // An old row of the same runner and pid is the last row by seq, so the renew is no restart.
    await db.insert(runnerLeaseLog).values(logRow("WT", T0 - 2 * DAY, A));
    at(T0 + 10_000);
    await client.runner.lease(A, { team: "WT" });
    expect(await logOf(db)).toEqual([
      { team: "WT", at: iso(T0), runner: A.runner },
      { team: "WT", at: iso(T0 - 2 * DAY), runner: A.runner },
    ]);
  });

  it("keeps the rows of another team, and the rows at or after the cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, db } = await setup({ activityRetentionDays: 1 });
    await db
      .insert(runnerLeaseLog)
      .values([logRow("NS", T0 - 2 * DAY), logRow("WT", T0 - DAY - 1), logRow("WT", T0 - DAY), logRow("WT", T0 - DAY + 1)]);
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    expect(await logOf(db)).toEqual([
      { team: "NS", at: iso(T0 - 2 * DAY), runner: X.runner },
      { team: "WT", at: iso(T0 - DAY), runner: X.runner },
      { team: "WT", at: iso(T0 - DAY + 1), runner: X.runner },
      { team: "WT", at: iso(T0), runner: A.runner },
    ]);
  });

  it("keeps the row of the take, so the restart check after a prune does not change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { client, db } = await setup({ activityRetentionDays: 1 });
    await db.insert(runnerLeaseLog).values(logRow("WT", T0 - 2 * DAY));
    at(T0);
    await client.runner.lease(A, { team: "WT" });
    expect(await logOf(db)).toEqual([{ team: "WT", at: iso(T0), runner: A.runner }]);
    // A renew of the same runner and pid on time is no restart.
    at(T0 + 10_000);
    await client.runner.lease(A, { team: "WT" });
    expect((await client.teams.health("WT", { since: iso(T0 - 3 * DAY) })).restarts).toEqual([{ at: iso(T0), ...A }]);
  });
});
