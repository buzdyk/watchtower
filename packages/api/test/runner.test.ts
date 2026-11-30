import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, DRAIN_MS, isRunnerState, LEASE_TTL_MS, type LinearCheck, type RunnerDrain, type RunnerLease, type RunnerState, type TargetRepo } from "@watchtower/contract";
import { runnerReport } from "../src/db/schema.ts";
import { setup } from "./helpers.ts";

const stopped = {
  claimStop: {
    reason: "The claimed run without an ID does not parse: id: expected string",
    since: "2026-10-26T09:00:00.000Z",
    retryAt: "2026-10-26T09:01:00.000Z",
  },
  usageLimit: null,
};

// A report with no repo, no contract, no slots, no host, no code, no target repo and no check of the Linear team, as an older runner sends.
const none = { repo: null, contract: null, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null };

const paused = {
  claimStop: null,
  usageLimit: { since: "2026-10-26T09:00:00.000Z", resetsAt: "2026-10-26T14:00:00.000Z", limit: "five_hour" },
};

describe("runner", () => {
  it("gives no report before the first one", async () => {
    const { client } = await setup();
    expect(await client.runner.get({ team: "WT" })).toEqual({ team: "WT", report: null, lease: null, drain: null, heartbeatAt: null });
  });

  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    const { call, client } = await setup();
    const before = Date.now();
    // A reportedAt in the body does not set the time.
    const put = await call("PUT", "/runner?team=WT", { ...stopped, reportedAt: "2000-01-01T00:00:00.000Z" });
    const after = Date.now();
    expect(put.status).toBe(200);
    const first = put.body as RunnerState;
    expect(first).toEqual({ team: "WT", report: { ...stopped, ...none, reportedAt: expect.any(String) }, lease: null, drain: null, heartbeatAt: null });
    expect(first.report!.reportedAt).not.toBe("2000-01-01T00:00:00.000Z");
    expect(Date.parse(first.report!.reportedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(first.report!.reportedAt)).toBeLessThanOrEqual(after);
    expect(await client.runner.get({ team: "WT" })).toEqual(first);

    // The wait makes the time of the next report later than the first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await client.runner.report({ claimStop: null, usageLimit: null }, { team: "WT" });
    expect(second.report).toEqual({ claimStop: null, usageLimit: null, ...none, reportedAt: expect.any(String) });
    expect(second.report!.reportedAt > first.report!.reportedAt).toBe(true);
    expect(await client.runner.get({ team: "WT" })).toEqual(second);
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.runner.report(stopped, { team: "WT" });
    const stop = stopped.claimStop;
    for (const body of [
      { claimStop: { ...stop, reason: "" } },
      { claimStop: { ...stop, retryAt: "soon" } },
      { claimStop: { reason: stop.reason } },
      { claimStop: null },
      { claimStop: null, usageLimit: { ...paused.usageLimit, resetsAt: "later" } },
      { claimStop: null, usageLimit: { since: paused.usageLimit.since, limit: null } },
      { ...stopped, repo: "watchtower" },
      { ...stopped, repo: "buzdyk/watch tower" },
      { ...stopped, repo: "buzdyk/watchtower/x" },
      { ...stopped, contract: "" },
      {},
    ]) {
      expect((await call("PUT", "/runner?team=WT", body)).status).toBe(400);
    }
    expect(await client.runner.get({ team: "WT" })).toEqual(first);
  });

  it("stores the pause at a usage limit, with or without the limit, and clears it on a report with none", async () => {
    const { client } = await setup();
    const first = await client.runner.report(paused, { team: "WT" });
    expect(first.report).toEqual({ ...paused, ...none, reportedAt: expect.any(String) });
    expect(await client.runner.get({ team: "WT" })).toEqual(first);
    const unknown = { ...paused, usageLimit: { ...paused.usageLimit, limit: null } };
    expect((await client.runner.report(unknown, { team: "WT" })).report).toEqual({ ...unknown, ...none, reportedAt: expect.any(String) });
    const both = { ...stopped, usageLimit: paused.usageLimit };
    expect((await client.runner.report(both, { team: "WT" })).report).toEqual({ ...both, ...none, reportedAt: expect.any(String) });
    const cleared = await client.runner.report({ claimStop: null, usageLimit: null }, { team: "WT" });
    expect(cleared.report).toEqual({ claimStop: null, usageLimit: null, ...none, reportedAt: expect.any(String) });
  });

  it("stores the open PRs and the limit, and gives null for a report with none", async () => {
    const { client, call } = await setup();
    const openPrs = { count: 3, limit: 2 };
    expect((await client.runner.report({ claimStop: null, usageLimit: null, openPrs }, { team: "WT" })).report).toMatchObject({ openPrs });
    expect((await client.runner.get({ team: "WT" })).report?.openPrs).toEqual(openPrs);
    expect((await client.runner.report({ claimStop: null, usageLimit: null }, { team: "WT" })).report?.openPrs).toBeNull();
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, openPrs: { count: 1, limit: 0 } })).status).toBe(400);
  });

  it("stores the state of the target repo through PUT /runner and GET /runners, and gives null for a report with none (WT-1059)", async () => {
    const { client, call } = await setup();
    const worktreeFailure = {
      at: "2026-11-28T09:00:00.000Z",
      runId: "run-1",
      name: "wt-12",
      branch: "greg/wt-12-store",
      path: "/repo/.worktrees/wt-12",
      error: "scripts/worktree: no",
    };
    const unmatchedPaths = { settingsVersionId: "settings-v3", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] };
    const states: TargetRepo[] = [
      { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null },
      { mode: "no-stack", missing: [], error: null, worktreeFailure, unmatchedPaths: null },
      { mode: "partial", missing: ["worktree", "down"], error: null, worktreeFailure: null, unmatchedPaths: null },
      { mode: "unreadable", missing: [], error: "The Makefile of /repo does not read: EISDIR", worktreeFailure: null, unmatchedPaths: null },
      // The hold and full review paths that match no file of the target repo (WT-1071).
      { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths },
      { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: { settingsVersionId: null, mergeHoldPaths: [], fullReviewPaths: ["a/*", "b/**"] } },
    ];
    for (const targetRepo of states) {
      expect((await client.runner.report({ claimStop: null, usageLimit: null, targetRepo }, { team: "WT" })).report?.targetRepo).toEqual(targetRepo);
      const [listed] = await client.runner.list();
      expect(isRunnerState(listed!) && listed.report?.targetRepo).toEqual(targetRepo);
    }
    // A report with no targetRepo, from an older runner, stores and gives null.
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null })).status).toBe(200);
    const [listed] = await client.runner.list();
    expect(isRunnerState(listed!) && listed.report?.targetRepo).toBeNull();
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, targetRepo: { ...states[0], mode: "other" } })).status).toBe(400);
    // A targetRepo with no unmatchedPaths, from a runner before WT-1071, stores and gives unmatchedPaths null.
    const { unmatchedPaths: _, ...older } = states[0]!;
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, targetRepo: older })).status).toBe(200);
    const [olderListed] = await client.runner.list();
    expect(isRunnerState(olderListed!) && olderListed.report?.targetRepo).toEqual(states[0]);
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, targetRepo: { ...states[0], unmatchedPaths: { ...unmatchedPaths, mergeHoldPaths: [1] } } })).status).toBe(400);
  });

  it("gives unmatchedPaths null in GET /runners for a stored targetRepo with no unmatchedPaths (WT-1071)", async () => {
    const { call, db } = await setup();
    const unmatchedPaths = { settingsVersionId: "settings-v3", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] };
    const targetRepo = { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths };
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, targetRepo })).status).toBe(200);
    // The stored value with no unmatchedPaths key, as the contract parse does not fill it.
    const stored = { mode: "stack", missing: [], error: null, worktreeFailure: null };
    await db.update(runnerReport).set({ targetRepo: stored as unknown as TargetRepo });
    const { status, body } = await call("GET", "/runners");
    expect(status).toBe(200);
    const listed = body.find((state: RunnerState) => state.team === "WT");
    expect(listed.report.targetRepo).toHaveProperty("unmatchedPaths", null);
    expect(listed.report.targetRepo).toEqual({ ...stored, unmatchedPaths: null });
  });

  it("stores the check of the Linear team through PUT /runner and GET /runners, and gives null for a report with none (WT-1073)", async () => {
    const { client, call } = await setup();
    const checks: LinearCheck[] = [
      { key: "NS", problem: null, checkedAt: "2026-11-28T09:00:00.000Z" },
      { key: "NS", problem: "team", checkedAt: "2026-11-28T09:01:00.000Z" },
      { key: "NS", problem: "token", checkedAt: "2026-11-28T09:02:00.000Z" },
    ];
    for (const linear of checks) {
      expect((await client.runner.report({ claimStop: null, usageLimit: null, linear }, { team: "NS" })).report?.linear).toEqual(linear);
      const [listed] = await client.runner.list();
      expect(isRunnerState(listed!) && listed.report?.linear).toEqual(linear);
    }
    // A report with no linear, from an older runner, stores and gives null.
    expect((await call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null })).status).toBe(200);
    const [listed] = await client.runner.list();
    expect(isRunnerState(listed!) && listed.report?.linear).toBeNull();
    expect((await call("PUT", "/runner?team=NS", { claimStop: null, usageLimit: null, linear: { ...checks[0], problem: "other" } })).status).toBe(400);
  });

  it("stores the turns of the runner, and gives null slots for a report with none (WT-817)", async () => {
    const { call, client } = await setup();
    const slots = { maxRuns: 5, active: 6, forced: 1, chats: 2 };
    const state = await client.runner.report({ claimStop: null, usageLimit: null, slots }, { team: "WT" });
    expect(state.report).toMatchObject({ slots });
    expect((await client.runner.get({ team: "WT" })).report?.slots).toEqual(slots);
    // A runner from before the chat turns sends no chats (WT-929): 0.
    await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, slots: { maxRuns: 5, active: 4, forced: 0 } });
    expect((await client.runner.get({ team: "WT" })).report?.slots).toEqual({ maxRuns: 5, active: 4, forced: 0, chats: 0 });
    expect((await client.runner.report({ claimStop: null, usageLimit: null }, { team: "WT" })).report?.slots).toBeNull();
    expect((await call("PUT", "/runner?team=WT", { claimStop: null, usageLimit: null, slots: { maxRuns: 5, active: -1, forced: 0 } })).status).toBe(400);
  });

  it("stores the host and the code of the runner, and gives null for a report with none (WT-553)", async () => {
    const { client } = await setup();
    const commit = "c".repeat(40);
    const digest = "d".repeat(64);
    const both = { claimStop: null, usageLimit: null, host: "devbox", code: { commit, digest } };
    expect((await client.runner.report(both, { team: "WT" })).report).toMatchObject({ host: "devbox", code: { commit, digest } });
    expect((await client.runner.get({ team: "WT" })).report).toMatchObject({ host: "devbox", code: { commit, digest } });
    const package_ = { ...both, code: { commit: null, digest } };
    expect((await client.runner.report(package_, { team: "WT" })).report).toMatchObject({ code: { commit: null, digest } });
    const checkout = { ...both, code: { commit, digest: null } };
    expect((await client.runner.report(checkout, { team: "WT" })).report).toMatchObject({ code: { commit, digest: null } });
    // A code with both null is a code that the runner does not know: it reads as null.
    const unknown = { ...both, code: { commit: null, digest: null } };
    expect((await client.runner.report(unknown, { team: "WT" })).report).toMatchObject({ host: "devbox", code: null });
    // An older runner sends neither.
    expect((await client.runner.report({ claimStop: null, usageLimit: null }, { team: "WT" })).report).toMatchObject({ host: null, code: null });
  });

  it("rejects a host or a code that is not valid (WT-553)", async () => {
    const { call, client } = await setup();
    const first = await client.runner.report({ ...stopped, host: "devbox" }, { team: "WT" });
    for (const body of [
      { ...stopped, host: "" },
      { ...stopped, host: "h".repeat(201) },
      { ...stopped, code: { commit: "abc1234", digest: null } },
      { ...stopped, code: { commit: "C".repeat(40), digest: null } },
      { ...stopped, code: { commit: null, digest: "d".repeat(63) } },
      { ...stopped, code: { commit: null } },
    ]) {
      expect((await call("PUT", "/runner?team=WT", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await client.runner.get({ team: "WT" })).toEqual(first);
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/runner?team=WT", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/runner?team=WT", stopped, null)).status).toBe(401);
  });
});

const A = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
const B = { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 };

describe("the runner lease", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("gives the lease to the first runner, until the API clock plus LEASE_TTL", async () => {
    const { call } = await setup();
    const before = Date.now();
    const res = await call("PUT", "/runner/lease?team=WT", A);
    const after = Date.now();
    expect(res.status).toBe(200);
    const lease = res.body as RunnerLease;
    expect(lease).toEqual({ ...A, expiresAt: expect.any(String) });
    expect(Date.parse(lease.expiresAt)).toBeGreaterThanOrEqual(before + LEASE_TTL_MS);
    expect(Date.parse(lease.expiresAt)).toBeLessThanOrEqual(after + LEASE_TTL_MS);
  });

  it("moves expiresAt on when the holder takes it again", async () => {
    const { client } = await setup();
    const first = await client.runner.lease(A, { team: "WT" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await client.runner.lease(A, { team: "WT" });
    expect(second.held).toBe(true);
    expect(second.lease.expiresAt > first.lease.expiresAt).toBe(true);
  });

  // The supervisor reads the lease without a take (ADR 0017). A read does not take a free lease.
  it("gives the holder of the lease in GET /runner, also when it expired, and null after the release", async () => {
    const { client, db } = await setup();
    expect((await client.runner.get({ team: "WT" })).lease).toBeNull();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    expect(await client.runner.get({ team: "WT" })).toEqual({ team: "WT", report: null, lease, drain: null, heartbeatAt: expect.any(String) });
    await db.update(runnerReport).set({ leaseExpiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await client.runner.get({ team: "WT" })).lease).toEqual({ ...lease, expiresAt: "2000-01-01T00:00:00.000Z" });
    await db.update(runnerReport).set({ leaseExpiresAt: null });
    expect((await client.runner.get({ team: "WT" })).lease).toBeNull();
    await client.runner.lease(A, { team: "WT" });
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    expect((await client.runner.get({ team: "WT" })).lease).toBeNull();
    expect((await client.runner.lease(B, { team: "WT" })).held).toBe(true);
  });

  it("answers 409 with the holder to another runner while the lease did not expire", async () => {
    const { call, client } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    const res = await call("PUT", "/runner/lease?team=WT", B);
    expect(res).toEqual({ status: 409, body: lease });
    expect(await client.runner.lease(B, { team: "WT" })).toEqual({ held: false, lease });
  });

  it("gives an expired lease to another runner", async () => {
    const { db, client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    await db.update(runnerReport).set({ leaseExpiresAt: new Date(Date.now() - 1).toISOString() });
    const taken = await client.runner.lease(B, { team: "WT" });
    expect(taken).toEqual({ held: true, lease: { ...B, expiresAt: expect.any(String) } });
    expect((await client.runner.lease(A, { team: "WT" })).held).toBe(false);
  });

  it("gives a lease with a holder and no expiry to another runner", async () => {
    const { db, client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    await db.update(runnerReport).set({ leaseExpiresAt: null });
    expect(await client.runner.lease(B, { timeoutMs: 2_000, team: "WT" })).toEqual({ held: true, lease: { ...B, expiresAt: expect.any(String) } });
  });

  it("takes the lease again when it expires between the write of the take and the check of the holder", async () => {
    const { call, client, db } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    const expiresAt = Date.parse(lease.expiresAt);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(expiresAt - 1_000);
    const transaction = db.transaction.bind(db);
    // The lease of A expires after the write of the take of B, and before the check of the holder.
    vi.spyOn(db, "transaction").mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => {
      const result = await transaction(...args);
      vi.setSystemTime(expiresAt + 1);
      return result;
    }) as typeof db.transaction);
    const res = await call("PUT", "/runner/lease?team=WT", B);
    expect(res).toEqual({ status: 200, body: { ...B, expiresAt: new Date(expiresAt + 1 + LEASE_TTL_MS).toISOString() } });
  });

  it("gives the lease to one of two runners that take it at the same time", async () => {
    const { call } = await setup();
    const results = await Promise.all([call("PUT", "/runner/lease?team=WT", A), call("PUT", "/runner/lease?team=WT", B)]);
    expect(results.map((r) => r.status).toSorted()).toEqual([200, 409]);
    const won = results.find((r) => r.status === 200)!.body as RunnerLease;
    const lost = results.find((r) => r.status === 409)!.body as RunnerLease;
    expect(lost).toEqual(won);
  });

  it("removes the lease on a release by the holder, so the next runner takes it at once", async () => {
    const { call, client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    expect((await call("DELETE", "/runner/lease?team=WT", { runner: A.runner })).status).toBe(204);
    expect((await client.runner.lease(B, { team: "WT" })).held).toBe(true);
  });

  it("keeps the lease on a release by another runner", async () => {
    const { call, client } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    expect((await call("DELETE", "/runner/lease?team=WT", { runner: B.runner })).status).toBe(204);
    await client.runner.release({ runner: B.runner }, { team: "WT" });
    expect(await client.runner.lease(B, { team: "WT" })).toEqual({ held: false, lease });
  });

  it("answers 204 to a release when no runner holds the lease", async () => {
    const { call } = await setup();
    expect((await call("DELETE", "/runner/lease?team=WT", { runner: A.runner })).status).toBe(204);
  });

  it("keeps the report apart from the lease", async () => {
    const { client } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    expect(await client.runner.get({ team: "WT" })).toEqual({ team: "WT", report: null, lease, drain: null, heartbeatAt: expect.any(String) });
    const report = await client.runner.report(stopped, { team: "WT" });
    expect(report.lease).toEqual(lease);
    expect((await client.runner.lease(B, { team: "WT" })).held).toBe(false);
    await client.runner.release(A, { team: "WT" });
    expect(await client.runner.get({ team: "WT" })).toEqual({ ...report, lease: null });
  });

  it("sets heartbeatAt with the API clock at each take that holds, keeps it on a release and on a 409 (WT-553)", async () => {
    const { call, client } = await setup();
    const heartbeat = async () => (await client.runner.get({ team: "WT" })).heartbeatAt;
    const before = Date.now();
    await client.runner.lease(A, { team: "WT" });
    const after = Date.now();
    const first = await heartbeat();
    expect(Date.parse(first!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(first!)).toBeLessThanOrEqual(after);
    // The renew moves it on.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await client.runner.lease(A, { team: "WT" });
    const renewed = await heartbeat();
    expect(renewed! > first!).toBe(true);
    // A take of another runner gets 409 and does not change it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await call("PUT", "/runner/lease?team=WT", B)).status).toBe(409);
    expect(await heartbeat()).toBe(renewed);
    // The release keeps it, and a report does not change it.
    await client.runner.release(A, { team: "WT" });
    expect(await heartbeat()).toBe(renewed);
    await client.runner.report(stopped, { team: "WT" });
    expect(await heartbeat()).toBe(renewed);
    expect((await client.runner.list()).filter(isRunnerState).find((r) => r.team === "WT")?.heartbeatAt).toBe(renewed);
  });

  it("rejects a body that is not valid, and needs the token", async () => {
    const { call } = await setup();
    for (const body of [{}, { runner: "x", pid: 1 }, { runner: A.runner }, { runner: A.runner, pid: 0 }]) {
      expect((await call("PUT", "/runner/lease?team=WT", body)).status).toBe(400);
    }
    expect((await call("DELETE", "/runner/lease?team=WT", {})).status).toBe(400);
    expect((await call("PUT", "/runner/lease?team=WT", A, null)).status).toBe(401);
    expect((await call("DELETE", "/runner/lease?team=WT", A, null)).status).toBe(401);
  });
});

describe("the lease check of the runner report (WT-893)", () => {
  // The stored report and its reportedAt do not change.
  const unchanged = async (client: Client, before: RunnerState) => expect(await client.runner.get({ team: "WT" })).toEqual(before);

  it("stores the report of the holder of a lease that did not expire", async () => {
    const { call, client } = await setup();
    await client.runner.lease(A, { team: "WT" });
    const res = await call("PUT", "/runner?team=WT", { ...stopped, runner: A.runner });
    expect(res.status).toBe(200);
    expect((res.body as RunnerState).report).toEqual({ ...stopped, ...none, reportedAt: expect.any(String) });
    expect(await client.runner.get({ team: "WT" })).toEqual(res.body);
  });

  it("answers 409 with the holder to another runner while the lease did not expire, and keeps the row", async () => {
    const { call, client } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    await client.runner.report({ ...stopped, runner: A.runner }, { team: "WT" });
    const before = await client.runner.get({ team: "WT" });
    expect(await call("PUT", "/runner?team=WT", { ...paused, runner: B.runner })).toEqual({ status: 409, body: lease });
    await unchanged(client, before);
    await expect(client.runner.report({ ...paused, runner: B.runner }, { team: "WT" })).rejects.toMatchObject({ status: 409 });
    await unchanged(client, before);
  });

  it("stores the report of a runner when no runner holds the lease, the lease expired, or it has no expiry", async () => {
    const { call, client, db } = await setup();
    // A row with no lease: a report made it.
    await client.runner.report(stopped, { team: "WT" });
    expect((await call("PUT", "/runner?team=WT", { ...paused, runner: B.runner })).status).toBe(200);
    // A lease that expired.
    await client.runner.lease(A, { team: "WT" });
    await db.update(runnerReport).set({ leaseExpiresAt: new Date(Date.now() - 1).toISOString() });
    const expired = await call("PUT", "/runner?team=WT", { ...stopped, runner: B.runner });
    expect(expired.status).toBe(200);
    expect((expired.body as RunnerState).report?.claimStop).toEqual(stopped.claimStop);
    // A lease with a holder and no expiry.
    await db.update(runnerReport).set({ leaseExpiresAt: null });
    const noExpiry = await call("PUT", "/runner?team=WT", { ...paused, runner: B.runner });
    expect(noExpiry.status).toBe(200);
    expect((noExpiry.body as RunnerState).report?.usageLimit).toEqual(paused.usageLimit);
    // A release leaves no holder.
    await client.runner.lease(A, { team: "WT" });
    await client.runner.release(A, { team: "WT" });
    expect((await call("PUT", "/runner?team=WT", { ...stopped, runner: B.runner })).status).toBe(200);
  });

  it("makes the row of a team with no row", async () => {
    const { call, client } = await setup();
    const res = await call("PUT", "/runner?team=WT", { ...stopped, runner: B.runner });
    expect(res.status).toBe(200);
    expect((res.body as RunnerState).report).toEqual({ ...stopped, ...none, reportedAt: expect.any(String) });
    expect(await client.runner.get({ team: "WT" })).toEqual(res.body);
  });

  it("does not check the lease for a report with no runner or a null runner, as from an older runner", async () => {
    const { call, client } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    const res = await call("PUT", "/runner?team=WT", stopped);
    expect(res.status).toBe(200);
    expect((res.body as RunnerState).lease).toEqual(lease);
    expect((await call("PUT", "/runner?team=WT", { ...paused, runner: null })).status).toBe(200);
    expect((await client.runner.get({ team: "WT" })).report?.usageLimit).toEqual(paused.usageLimit);
  });

  it("does not keep the runner in the stored report", async () => {
    const { call } = await setup();
    const res = await call("PUT", "/runner?team=WT", { ...stopped, runner: A.runner });
    expect(res.status).toBe(200);
    expect((res.body as RunnerState).report).not.toHaveProperty("runner");
    const get = await call("GET", "/runner?team=WT");
    expect((get.body as RunnerState).report).not.toHaveProperty("runner");
  });

  it("answers 400 to a runner that is not a UUID, and keeps the last report", async () => {
    const { call, client } = await setup();
    await client.runner.report(stopped, { team: "WT" });
    const before = await client.runner.get({ team: "WT" });
    for (const runner of ["x", 1, ""]) expect((await call("PUT", "/runner?team=WT", { ...paused, runner })).status).toBe(400);
    await unchanged(client, before);
  });

  it("stores the report when the lease expires between the write of the report and the check of the holder", async () => {
    const { call, client, db } = await setup();
    const { lease } = await client.runner.lease(A, { team: "WT" });
    const expiresAt = Date.parse(lease.expiresAt);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(expiresAt - 1_000);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => {
      const result = await transaction(...args);
      vi.setSystemTime(expiresAt + 1);
      return result;
    }) as typeof db.transaction);
    const res = await call("PUT", "/runner?team=WT", { ...stopped, runner: B.runner });
    expect(res.status).toBe(200);
    expect((res.body as RunnerState).report?.reportedAt).toBe(new Date(expiresAt + 1).toISOString());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});

const C = { runner: "9a3c6e1d-4b2f-4e8a-8c7d-1f2e3d4c5b03", pid: 303 };
const repo = "buzdyk/novel-site";
const contract = "a".repeat(64);

describe("the runner of each team", () => {
  it("stores the repo and the contract of the report, and null when the report has none", async () => {
    const { client } = await setup();
    const sent = await client.runner.report({ ...stopped, repo, contract }, { team: "NS" });
    expect(sent).toEqual({ team: "NS", report: { ...stopped, repo, contract, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null, reportedAt: expect.any(String) }, lease: null, drain: null, heartbeatAt: null });
    expect(await client.runner.get({ team: "NS" })).toEqual(sent);
    expect((await client.runner.report(stopped, { team: "NS" })).report).toEqual({ ...stopped, ...none, reportedAt: expect.any(String) });
  });

  it("keeps one report for each team, and reads WT with no team", async () => {
    const { client } = await setup();
    const ns = await client.runner.report({ ...paused, repo }, { team: "NS" });
    const wt = await client.runner.report(stopped, { team: "WT" });
    expect(await client.runner.get({ team: "NS" })).toEqual(ns);
    expect(await client.runner.get({ team: "WT" })).toEqual(wt);
    expect(wt.team).toBe("WT");
    expect(await client.runner.get({ team: "OPS" })).toEqual({ team: "OPS", report: null, lease: null, drain: null, heartbeatAt: null });
  });

  it("gives the lease of a team while a runner of another team holds its own, and 409 to a second runner of the team", async () => {
    const { call, client } = await setup();
    const wt = await client.runner.lease(A, { team: "WT" });
    const ns = await client.runner.lease(B, { team: "NS" });
    expect(ns).toEqual({ held: true, lease: { ...B, expiresAt: expect.any(String) } });
    expect(await call("PUT", "/runner/lease?team=NS", C)).toEqual({ status: 409, body: ns.lease });
    expect(await client.runner.lease(C, { team: "WT" })).toEqual({ held: false, lease: wt.lease });
    expect((await client.runner.get({ team: "NS" })).lease).toEqual(ns.lease);
    expect((await client.runner.get({ team: "WT" })).lease).toEqual(wt.lease);
  });

  it("releases the lease of the team only", async () => {
    const { client } = await setup();
    await client.runner.lease(A, { team: "NS" });
    const wt = await client.runner.lease(B, { team: "WT" });
    // A release by A of the lease of WT keeps the lease of B, and the lease of A on NS.
    await client.runner.release({ runner: A.runner }, { team: "WT" });
    expect((await client.runner.get({ team: "WT" })).lease).toEqual(wt.lease);
    expect((await client.runner.get({ team: "NS" })).lease).toMatchObject(A);
    await client.runner.release({ runner: A.runner }, { team: "NS" });
    expect((await client.runner.get({ team: "NS" })).lease).toBeNull();
    expect((await client.runner.get({ team: "WT" })).lease).toEqual(wt.lease);
  });

  it("lists each team with a runner report in GET /runners, in the order of team, and not a team with only a lease or a drain record", async () => {
    const { client } = await setup({ teams: ["NS", "OPS"] });
    expect(await client.runner.list()).toEqual([]);
    const wt = await client.runner.report(stopped, { team: "WT" });
    const ns = await client.runner.report({ ...paused, repo, contract }, { team: "NS" });
    const { lease } = await client.runner.lease(A, { team: "NS" });
    await client.runner.lease(B, { team: "OPS" });
    await client.runner.drain({ opsRunId: null, runner: B.runner }, { team: "AB" });
    expect(await client.runner.list()).toEqual([{ ...ns, lease, heartbeatAt: expect.any(String) }, wt]);
  });

  it("answers 400 for a team that is not a team key", async () => {
    const { call } = await setup();
    for (const team of ["wt", "1W", "W-T", ""]) {
      const q = `team=${encodeURIComponent(team)}`;
      expect((await call("GET", `/runner?${q}`)).status).toBe(400);
      expect((await call("PUT", `/runner?${q}`, stopped)).status).toBe(400);
      expect((await call("PUT", `/runner/lease?${q}`, A)).status).toBe(400);
      expect((await call("DELETE", `/runner/lease?${q}`, { runner: A.runner })).status).toBe(400);
    }
  });

  it("keeps the state of a team whose key has a digit", async () => {
    const { client } = await setup({ teams: ["AB2"] });
    const ab2 = await client.runner.report(stopped, { team: "AB2" });
    expect(ab2).toMatchObject({ team: "AB2" });
    const { lease } = await client.runner.lease(A, { team: "AB2" });
    expect(await client.runner.get({ team: "AB2" })).toEqual({ ...ab2, lease, heartbeatAt: expect.any(String) });
  });

  // The runner does not make the row of its team (WT-1150): a person makes it with POST /teams.
  it("answers 400 no team to a report and a lease take of a team with no row, and writes no row", async () => {
    const { call, client } = await setup();
    for (const [path, body] of [["/runner?team=ZZ", stopped], ["/runner/lease?team=ZZ", A]] as const) {
      const res = await call("PUT", path, body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: "no team ZZ", issues: [{ path: "team", message: "no team ZZ" }] });
    }
    expect(await client.runner.get({ team: "ZZ" })).toEqual({ team: "ZZ", report: null, lease: null, drain: null, heartbeatAt: null });
  });

  it("needs the token for GET /runners", async () => {
    const { call } = await setup();
    expect((await call("GET", "/runners", undefined, null)).status).toBe(401);
  });
});

// The ops run of the team, claimed by the supervisor: running. A team other than WT needs a supervisor report.
async function runningOps(client: Client, team = "WT") {
  if (team !== "WT") await client.supervisor.report({ pid: 40 }, { team });
  const { run } = await client.ops.start({ action: "runner", team });
  await client.runs.claim({ kind: "ops", team });
  return run;
}

describe("the drain record of the runner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stores the record of a running ops run of the team, from the API clock until DRAIN_MS later", async () => {
    const { call, client } = await setup();
    const run = await runningOps(client);
    const before = Date.now();
    const res = await call("PUT", "/runner/drain?team=WT", { opsRunId: run.id, runner: A.runner, since: "2000-01-01T00:00:00.000Z" });
    const after = Date.now();
    expect(res.status).toBe(200);
    const drain = res.body as RunnerDrain;
    expect(drain).toEqual({ opsRunId: run.id, runner: A.runner, since: expect.any(String), until: expect.any(String), stopAt: null });
    expect(Date.parse(drain.since)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(drain.since)).toBeLessThanOrEqual(after);
    expect(Date.parse(drain.until)).toBe(Date.parse(drain.since) + DRAIN_MS);
    expect(await client.runner.get({ team: "WT" })).toEqual({ team: "WT", report: null, lease: null, drain, heartbeatAt: null });
  });

  it("replaces an older record", async () => {
    const { client } = await setup();
    const run = await runningOps(client);
    const at = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    const first = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    expect(first.since).toBe(new Date(at).toISOString());
    vi.setSystemTime(at + 1_000);
    const second = await client.runner.drain({ opsRunId: run.id, runner: B.runner }, { team: "WT" });
    vi.useRealTimers();
    expect(second.since).toBe(new Date(at + 1_000).toISOString());
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(second);
  });

  it("stores a record with no ops run, for make runner or make up in a console, and keeps it at the end of an ops run", async () => {
    const { client } = await setup();
    const report = await client.runner.report(stopped, { team: "WT" });
    const drain = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    expect(drain).toMatchObject({ opsRunId: null, runner: A.runner });
    expect(await client.runner.get({ team: "WT" })).toEqual({ ...report, drain });
    expect(await client.runner.list()).toEqual([{ ...report, drain }]);
    const run = await runningOps(client);
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(drain);
  });

  it("answers 400 to an opsRunId that is not an active ops run of the team, and keeps the record", async () => {
    const { call, client } = await setup();
    const kept = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    const ended = await runningOps(client);
    await client.runs.update(ended.id, { status: "done" });
    const ns = await runningOps(client, "NS");
    const { run: agent } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    // WT has an active ops run, so a check that takes any id while an ops run is active fails here.
    await runningOps(client);
    for (const opsRunId of ["4c1f6a2e-8b3d-4e5f-9a7b-0c1d2e3f4a5b", ended.id, ns.id, agent.id]) {
      const res = await call("PUT", "/runner/drain?team=WT", { opsRunId, runner: B.runner });
      expect(res.status, opsRunId).toBe(400);
    }
    for (const body of [{}, { opsRunId: null }, { opsRunId: null, runner: "a" }, { opsRunId: "a", runner: B.runner }]) {
      expect((await call("PUT", "/runner/drain?team=WT", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("PUT", "/runner/drain?team=wt", { opsRunId: null, runner: B.runner })).status).toBe(400);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(kept);
    // The ops run of NS drains NS, not WT.
    expect((await client.runner.drain({ opsRunId: ns.id, runner: B.runner }, { team: "NS" })).opsRunId).toBe(ns.id);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(kept);
  });

  it("answers 204 to a DELETE with no record, 200 with the record that goes, and removes the record of the team only", async () => {
    const { call, client } = await setup();
    expect((await call("DELETE", "/runner/drain?team=WT")).status).toBe(204);
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
    const wt = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    const ns = await client.runner.drain({ opsRunId: null, runner: B.runner }, { team: "NS" });
    const res = await call("DELETE", "/runner/drain?team=WT");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(wt);
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
    expect((await client.runner.get({ team: "NS" })).drain).toEqual(ns);
    await client.runner.endDrain({ team: "NS" });
    expect((await client.runner.get({ team: "NS" })).drain).toBeNull();
  });

  it("removes only the record with the since of the DELETE, and any record with no since", async () => {
    const { call, client } = await setup();
    const run = await runningOps(client);
    const at = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    // A drain from a console, then the drain of the ops run, which replaces it.
    const older = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    vi.setSystemTime(at + 1_000);
    const newer = await client.runner.drain({ opsRunId: run.id, runner: A.runner }, { team: "WT" });
    vi.useRealTimers();
    // The late end of the console drain keeps the record of the ops run.
    await client.runner.endDrain({ team: "WT", since: older.since });
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(newer);
    await client.runner.endDrain({ team: "WT", since: newer.since });
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
    // With no since, the DELETE removes any record, for a caller that ends each drain.
    await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    await client.runner.endDrain({ team: "WT" });
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
    for (const since of ["a", "2026-10-26", "0000-01-01T00:00:00.000Z"]) {
      expect((await call("DELETE", `/runner/drain?team=WT&since=${since}`)).status, since).toBe(400);
    }
  });

  it("gives drain null in GET /runner after until", async () => {
    const { client } = await setup();
    const drain = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(drain.until) - 1);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(drain);
    vi.setSystemTime(Date.parse(drain.until));
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
  });

  it("clears the record in the write that ends its ops run, done or failed", async () => {
    for (const status of ["done", "failed"] as const) {
      const { client } = await setup();
      const run = await runningOps(client);
      await client.runner.drain({ opsRunId: run.id, runner: A.runner }, { team: "WT" });
      // A turn that waits does not end the run.
      await client.runs.update(run.id, { status: "waiting" });
      expect((await client.runner.get({ team: "WT" })).drain, status).not.toBeNull();
      await client.runs.update(run.id, { status: "running" });
      await client.runs.update(run.id, status === "failed" ? { status, error: "make runner failed" } : { status });
      expect((await client.runner.get({ team: "WT" })).drain, status).toBeNull();
    }
  });

  it("keeps the record of another ops run at the end of an ops run", async () => {
    const { client } = await setup();
    const wt = await runningOps(client);
    const ns = await runningOps(client, "NS");
    const drain = await client.runner.drain({ opsRunId: wt.id, runner: A.runner }, { team: "WT" });
    await client.runs.update(ns.id, { status: "done" });
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(drain);
  });

  it("sets stopAt of the record of an ops run on a stop, from the API clock, and keeps the first stopAt", async () => {
    const { call, client } = await setup();
    const run = await runningOps(client);
    const drain = await client.runner.drain({ opsRunId: run.id, runner: A.runner }, { team: "WT" });
    const before = Date.now();
    const stopped = await client.runner.stopDrain({ team: "WT", since: drain.since });
    const after = Date.now();
    expect(stopped).toEqual({ ...drain, stopAt: expect.any(String) });
    expect(Date.parse(stopped.stopAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(stopped.stopAt!)).toBeLessThanOrEqual(after);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(stopped);
    // A second stop keeps the first stopAt.
    expect(await client.runner.stopDrain({ team: "WT", since: drain.since })).toEqual(stopped);
    // A new record has no stop.
    const next = await client.runner.drain({ opsRunId: run.id, runner: A.runner }, { team: "WT" });
    expect(next.stopAt).toBeNull();
    expect((await client.runner.get({ team: "WT" })).drain?.stopAt).toBeNull();
    // The removal clears the stop with the record, and gives the record with its stopAt: the drain then does not
    // restart, also when the stop came after its last read of the record.
    const nextStopped = await client.runner.stopDrain({ team: "WT", since: next.since });
    expect(await client.runner.endDrain({ team: "WT", since: next.since })).toEqual(nextStopped);
    expect(nextStopped.stopAt).not.toBeNull();
    expect((await client.runner.get({ team: "WT" })).drain).toBeNull();
    expect(await client.runner.endDrain({ team: "WT", since: next.since })).toBeNull();
    expect((await call("POST", "/runner/drain/stop?team=WT&since=2000-01-01T00:00:00.000Z")).status).toBe(404);
  });

  it("answers 404 to a stop with no record of that since, or after until, and 409 to a stop of a record with no ops run", async () => {
    const { call, client } = await setup();
    const since = new Date().toISOString();
    expect((await call("POST", `/runner/drain/stop?team=WT&since=${since}`)).status).toBe(404);
    const drain = await client.runner.drain({ opsRunId: null, runner: A.runner }, { team: "WT" });
    expect((await call("POST", `/runner/drain/stop?team=WT&since=${new Date(Date.parse(drain.since) - 1_000).toISOString()}`)).status).toBe(404);
    // make runner or make up in a console: no stop. The record stays as it was.
    expect((await call("POST", `/runner/drain/stop?team=WT&since=${drain.since}`)).status).toBe(409);
    expect((await client.runner.get({ team: "WT" })).drain).toEqual(drain);
    // Another team has no record with that since.
    expect((await call("POST", `/runner/drain/stop?team=NS&since=${drain.since}`)).status).toBe(404);
    for (const query of ["team=WT", `since=${drain.since}`, "team=WT&since=a"]) {
      expect((await call("POST", `/runner/drain/stop?${query}`)).status, query).toBe(400);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(drain.until));
    expect((await call("POST", `/runner/drain/stop?team=WT&since=${drain.since}`)).status).toBe(404);
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("PUT", "/runner/drain?team=WT", { opsRunId: null, runner: A.runner }, null)).status).toBe(401);
    expect((await call("DELETE", "/runner/drain?team=WT", undefined, null)).status).toBe(401);
    expect((await call("POST", `/runner/drain/stop?team=WT&since=${new Date().toISOString()}`, undefined, null)).status).toBe(401);
  });
});
