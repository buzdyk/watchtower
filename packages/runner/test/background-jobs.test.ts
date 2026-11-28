import type { TeamClient } from "../src/team.ts";
import { describe, expect, it, vi } from "vitest";
import type { Client, DiskSpace } from "@watchtower/contract";
import type { CheckoutPort, CheckoutUpdate } from "../src/checkout.ts";
import { createCheckoutJob } from "../src/checkout-job.ts";
import { createDiskJob } from "../src/disk-job.ts";
import { createFetchQueue } from "../src/fetch-queue.ts";
import type { GitHubPort } from "../src/github.ts";
import { createLinear, type LinearPort, LinearWorkspaceError } from "../src/linear.ts";
import { createStacksJob } from "../src/stacks-job.ts";
import { createSyncJob } from "../src/sync-job.ts";

// A promise and the functions that settle it.
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const CURRENT: CheckoutUpdate = { status: "current", commit: "abc1234" };

function checkoutPort(overrides: Partial<CheckoutPort> = {}): CheckoutPort {
  return {
    base: "main",
    update: vi.fn(async () => CURRENT),
    blocked: vi.fn(async () => null),
    skip: vi.fn(async () => CURRENT),
    check: vi.fn(async () => CURRENT),
    ...overrides,
  };
}

function checkoutJobOf(port: CheckoutPort, report = vi.fn(async () => {}), leaseGone = () => false) {
  const github = { fetch: vi.fn(async () => {}) } as unknown as GitHubPort;
  const client = { checkout: { report } } as unknown as TeamClient;
  const queue = createFetchQueue(github);
  const job = createCheckoutJob({ client, port, root: "/repo", checkoutMs: 60_000, queue, env: {}, leaseGone, now: Date.now, log: () => {} });
  return { job, report, queue };
}

describe("createFetchQueue", () => {
  it("runs the work one at a time, and a failed work does not stop the next", async () => {
    const order: string[] = [];
    const first = deferred();
    const github = { fetch: vi.fn(async ({ cwd }: { cwd: string }) => void order.push(`fetch ${cwd}`)) } as unknown as GitHubPort;
    const queue = createFetchQueue(github);
    const a = queue.inFetchQueue(async () => {
      await first.promise;
      order.push("a");
      throw new Error("a failed");
    });
    const b = queue.fetchOrigin("/repo");
    await Promise.resolve();
    expect(order).toEqual([]);
    first.resolve();
    await expect(a).rejects.toThrow("a failed");
    await b;
    expect(order).toEqual(["a", "fetch /repo"]);
  });

  // WT-709: the stop of a run during its fetch of origin.
  it("a stop while the fetch waits in the queue: git does not start, the call rejects at once, and the next work starts", async () => {
    const order: string[] = [];
    const first = deferred();
    const github = { fetch: vi.fn(async ({ cwd }: { cwd: string }) => void order.push(`fetch ${cwd}`)) } as unknown as GitHubPort;
    const queue = createFetchQueue(github);
    const a = queue.inFetchQueue(() => first.promise);
    const stop = new AbortController();
    const onStep = vi.fn();
    const stopped = queue.fetchOrigin("/repo", stop.signal, onStep);
    const next = queue.fetchOrigin("/repo/.worktrees/wt-13");
    stop.abort("stopped by the user");
    await expect(stopped).rejects.toBe("stopped by the user");
    first.resolve();
    await a;
    await next;
    expect(order).toEqual(["fetch /repo/.worktrees/wt-13"]);
    // The fetch that waits is not the git fetch step of the log line of a runner stop.
    expect(onStep).not.toHaveBeenCalled();
  });

  it("a stop while git fetch runs: the fetch gets the signal, and the call settles with the fetch", async () => {
    const exited = deferred();
    let signal: AbortSignal | undefined;
    const github = {
      fetch: vi.fn(async (input: { cwd: string; signal?: AbortSignal }) => {
        signal = input.signal;
        await exited.promise;
        throw input.signal!.reason;
      }),
    } as unknown as GitHubPort;
    const queue = createFetchQueue(github);
    const stop = new AbortController();
    let settled = false;
    const onStep = vi.fn();
    const call = queue.fetchOrigin("/repo", stop.signal, onStep).catch((err: unknown) => {
      settled = true;
      return err;
    });
    await vi.waitFor(() => expect(signal).toBe(stop.signal));
    // The step of the log line of a runner stop: git fetch runs, and the abort sends it SIGTERM.
    expect(onStep).toHaveBeenCalledExactlyOnceWith({ name: "git fetch", signal: "SIGTERM" });
    stop.abort("stopped by the user");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    exited.resolve();
    expect(await call).toBe("stopped by the user");
  });

  it("puts the pushes of the queued github in the queue", async () => {
    const order: string[] = [];
    const held = deferred();
    const github = { push: vi.fn(async () => void order.push("push")), pushHead: vi.fn(async () => void order.push("pushHead")) } as unknown as GitHubPort;
    const queue = createFetchQueue(github);
    const blocking = queue.inFetchQueue(() => held.promise);
    const pushes = Promise.all([queue.queuedGithub.push({} as never), queue.queuedGithub.pushHead({} as never)]);
    await Promise.resolve();
    expect(order).toEqual([]);
    held.resolve();
    await Promise.all([blocking, pushes]);
    expect(order).toEqual(["push", "pushHead"]);
  });
});

describe("createCheckoutJob", () => {
  it("checks the checkout in place of an update while a turn runs there", async () => {
    const port = checkoutPort();
    const { job, report } = checkoutJobOf(port);
    job.enter("run-1");
    await job.updateCheckout(true);
    await job.stop();
    expect(port.update).not.toHaveBeenCalled();
    expect(port.check).toHaveBeenCalledWith("a turn runs in the checkout");
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("updates after the turn leaves", async () => {
    const port = checkoutPort();
    const { job } = checkoutJobOf(port);
    job.enter("run-1");
    job.leave("run-1");
    await job.updateCheckout(true);
    expect(port.update).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  it("gives the update that runs to a turn, and none when no update runs", async () => {
    const update = deferred<CheckoutUpdate>();
    const port = checkoutPort({ update: vi.fn(() => update.promise) });
    const { job } = checkoutJobOf(port);
    expect(job.running()).toBeUndefined();
    const updating = job.updateCheckout(true);
    let settled = false;
    const running = job.running()!.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    update.resolve(CURRENT);
    await running;
    expect(settled).toBe(true);
    await updating;
    expect(job.running()).toBeUndefined();
    await job.stop();
  });

  it("sends no report of an update that settles in a lapse of the lease", async () => {
    let gone = false;
    const update = deferred<CheckoutUpdate>();
    const port = checkoutPort({ update: vi.fn(() => update.promise) });
    const { job, report } = checkoutJobOf(port, vi.fn(async () => {}), () => gone);
    const updating = job.updateCheckout(true);
    await vi.waitFor(() => expect(port.update).toHaveBeenCalled());
    gone = true;
    update.resolve(CURRENT);
    await updating;
    await job.stop();
    expect(report).not.toHaveBeenCalled();
  });

  it("stop() waits for the skip and its report, and no update starts after it", async () => {
    const skip = deferred<CheckoutUpdate>();
    const report = deferred();
    const reportFn = vi.fn(() => report.promise);
    const port = checkoutPort({ blocked: vi.fn(async () => "a compose stack is up"), skip: vi.fn(() => skip.promise) });
    const { job } = checkoutJobOf(port, reportFn);
    await job.updateCheckout(true);
    await vi.waitFor(() => expect(port.skip).toHaveBeenCalled());
    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    skip.resolve(CURRENT);
    await vi.waitFor(() => expect(reportFn).toHaveBeenCalled());
    expect(stopped).toBe(false);
    report.resolve();
    await stopping;
    await job.updateCheckout(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(port.blocked).toHaveBeenCalledTimes(1);
    expect(port.skip).toHaveBeenCalledTimes(1);
  });

  it("starts no update after stop()", async () => {
    const port = checkoutPort();
    const { job } = checkoutJobOf(port);
    await job.stop();
    await job.updateCheckout(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(port.blocked).not.toHaveBeenCalled();
    expect(port.update).not.toHaveBeenCalled();
  });

  it("starts no check after stop(), when a turn enters the checkout", async () => {
    const port = checkoutPort();
    const { job } = checkoutJobOf(port);
    await job.stop();
    job.enter("r");
    await job.updateCheckout(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(port.check).not.toHaveBeenCalled();
  });

  it("runs no skip that waits in the queue when stop() comes", async () => {
    const port = checkoutPort({ blocked: vi.fn(async () => "a compose stack is up") });
    const { job, report, queue } = checkoutJobOf(port);
    const held = deferred();
    const holding = queue.inFetchQueue(() => held.promise);
    await job.updateCheckout(true);
    expect(port.blocked).toHaveBeenCalledTimes(1);
    const stopping = job.stop();
    held.resolve();
    await Promise.all([holding, stopping]);
    expect(port.skip).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("runs no check that waits in the queue when stop() comes", async () => {
    const port = checkoutPort();
    const { job, report, queue } = checkoutJobOf(port);
    const held = deferred();
    const holding = queue.inFetchQueue(() => held.promise);
    job.enter("r");
    await job.updateCheckout(true);
    const stopping = job.stop();
    held.resolve();
    await Promise.all([holding, stopping]);
    expect(port.check).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });
});

describe("createDiskJob", () => {
  const disks = (free: number): DiskSpace[] => [{ path: "/", free, size: 100, error: null }];

  it("holds the runs while a disk is low, and holds them after stop()", async () => {
    let free = 1;
    const port = { minFree: 10, check: vi.fn(async () => disks(free)), stop: vi.fn() };
    const client = { disk: { report: vi.fn(async () => {}) } } as unknown as TeamClient;
    const job = createDiskJob({ client, port, diskReportMs: 60_000, leaseGone: () => false, now: Date.now, log: () => {} });
    expect(await job.held()).toBe(true);
    free = 50;
    expect(await job.held()).toBe(false);
    await job.stop();
    expect(port.stop).toHaveBeenCalledTimes(1);
    expect(await job.held()).toBe(true);
  });

  it("sends no report of a check that settles in a lapse of the lease, and reports on the next check after it", async () => {
    let gone = false;
    const check = deferred<DiskSpace[]>();
    const port = { minFree: 10, check: vi.fn(() => check.promise) };
    const report = vi.fn(async () => {});
    const client = { disk: { report } } as unknown as TeamClient;
    // Counts each report that the job sends while gone is true.
    let reportsInLapse = 0;
    const leaseGone = vi.fn(() => gone);
    report.mockImplementation(async () => {
      if (gone) reportsInLapse++;
    });
    const job = createDiskJob({ client, port, diskReportMs: 60_000, leaseGone, now: Date.now, log: () => {} });
    const held = job.held();
    gone = true;
    check.resolve(disks(50));
    expect(await held).toBe(false);
    await vi.waitFor(() => expect(leaseGone).toHaveBeenCalled());
    expect(report).not.toHaveBeenCalled();
    // The state did not change, and diskReportMs did not pass: the next check reports as after a failed report.
    gone = false;
    port.check.mockImplementation(async () => disks(50));
    await job.held();
    await job.stop();
    expect(report).toHaveBeenCalledTimes(1);
    expect(reportsInLapse).toBe(0);
  });

  it("stop() waits for the report in flight", async () => {
    const report = deferred();
    const port = { minFree: 10, check: vi.fn(async () => disks(50)) };
    const client = { disk: { report: vi.fn(() => report.promise) } } as unknown as TeamClient;
    const job = createDiskJob({ client, port, diskReportMs: 60_000, leaseGone: () => false, now: Date.now, log: () => {} });
    await job.held();
    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped).toBe(false);
    report.resolve();
    await stopping;
  });
});

describe("createSyncJob", () => {
  // A sync that reads the cursor through cursor(), and finds no issue and no relation in Linear.
  function syncJobOf(cursor: () => Promise<{ at: string | null; keys: string[]; noSpans: string[] }>) {
    const client = { issues: { cursor: vi.fn(cursor), setBlockers: vi.fn(async () => {}), synced: vi.fn(async () => {}) } } as unknown as TeamClient;
    const linear = {
      listIssues: vi.fn(async () => ({ issues: [], gone: [], next: null })),
      listBlockings: vi.fn(async () => ({ blockings: [], next: null })),
      listStatusSpans: vi.fn(async () => []),
      readTeam: vi.fn(async () => true),
    } as unknown as LinearPort;
    return { job: createSyncJob({ team: "WT", client, linear, syncMs: 60_000, hints: undefined, hintMs: 30_000, log: () => {} }), client };
  }

  it("a forced sync during a sync in flight starts one more sync after it", async () => {
    const first = deferred<{ at: string | null; keys: string[]; noSpans: string[] }>();
    let syncs = 0;
    const { job } = syncJobOf(() => (++syncs === 1 ? first.promise : Promise.resolve({ at: null, keys: [], noSpans: [] })));
    const a = job.syncIssues();
    const b = job.syncIssues(true);
    expect(job.syncIssues(true)).toBe(b);
    // The check of the Linear team runs before the sync reads the cursor.
    await new Promise((r) => setTimeout(r, 0));
    expect(syncs).toBe(1);
    first.resolve({ at: null, keys: [], noSpans: [] });
    await Promise.all([a, b]);
    expect(syncs).toBe(2);
    await job.stop();
  });

  it("gives false after stop()", async () => {
    const { job } = syncJobOf(async () => ({ at: null, keys: [], noSpans: [] }));
    await job.stop();
    expect(await job.syncIssues(true)).toBe(false);
  });

  it("stop() aborts the round of hints and waits for it", async () => {
    let aborted = false;
    const hints = {
      hint: (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(void (aborted = true)))),
    };
    const job = createSyncJob({ team: "WT", client: {} as Client, linear: {} as LinearPort, syncMs: 60_000, hints, hintMs: 30_000, log: () => {} });
    void job.hint();
    await job.stop();
    expect(aborted).toBe(true);
  });
});

// The check of the Linear team with LINEAR_TOKEN before each sync (WT-1073), with a fake Linear.
describe("createSyncJob: the check of the Linear team", () => {
  const T0 = Date.parse("2026-11-28T09:00:00.000Z");
  const READS = "linear: LINEAR_TOKEN reads the Linear team NS.";
  const NO_TEAM =
    "linear: LINEAR_TOKEN sees no Linear team NS: the team does not exist, or the token cannot read it. The runner syncs no issues.";

  // readTeam gives the next answer of answers on each call: a boolean, or an error to throw.
  function checkJobOf(...answers: (boolean | Error)[]) {
    return checkJobWith(() => null, ...answers);
  }

  // As checkJobOf, with linear_team of the settings from linearTeam at each sync.
  function checkJobWith(linearTeam: () => string | null, ...answers: (boolean | Error)[]) {
    const client = {
      issues: {
        cursor: vi.fn(async () => ({ at: null, keys: [], noSpans: [] })),
        list: vi.fn(async () => []),
        rescoping: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
        setBlockers: vi.fn(async () => {}),
        synced: vi.fn(async () => {}),
      },
    } as unknown as TeamClient & { issues: Record<"cursor" | "list" | "remove" | "synced", ReturnType<typeof vi.fn>> };
    const readTeam = vi.fn(async (_key: string) => {
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? true;
    });
    const linear = {
      listIssues: vi.fn(async () => ({ issues: [], gone: [], next: null })),
      listBlockings: vi.fn(async () => ({ blockings: [], next: null })),
      listStatusSpans: vi.fn(async () => []),
      readTeam,
    } as unknown as LinearPort & { listIssues: ReturnType<typeof vi.fn> };
    const lines: string[] = [];
    let at = T0;
    const job = createSyncJob({
      team: "NS",
      linearTeam,
      client,
      linear,
      syncMs: 60_000,
      hints: undefined,
      hintMs: 30_000,
      mask: (text) => text.replaceAll("lin_api_secret", "***"),
      now: () => at,
      log: (line) => lines.push(line),
    });
    return { job, client, linear, readTeam, lines, tick: () => (at += 1000) };
  }

  it("the token reads the team: problem null, one line, and the sync runs", async () => {
    const { job, linear, readTeam, lines } = checkJobOf(true, true);
    expect(job.linear()).toBeNull();
    expect(await job.syncIssues(true)).toBe(true);
    expect(readTeam).toHaveBeenCalledWith("NS", expect.any(AbortSignal));
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    expect(job.linear()).toEqual({ key: "NS", problem: null, checkedAt: new Date(T0).toISOString() });
    // The same answer logs no line.
    expect(await job.syncIssues(true)).toBe(true);
    expect(lines).toEqual([READS]);
    await job.stop();
  });

  // The check reads linear_team of the settings at each sync, and a change of the Linear team logs a line (WT-1077).
  it("checks the Linear team of linear_team, not the team key, and logs a change of the Linear team", async () => {
    let linearTeam: string | null = "DEV";
    const { job, readTeam, lines } = checkJobWith(() => linearTeam, true, true, true);
    expect(await job.syncIssues(true)).toBe(true);
    expect(readTeam).toHaveBeenCalledWith("DEV", expect.any(AbortSignal));
    expect(readTeam).not.toHaveBeenCalledWith("NS", expect.anything());
    expect(job.linear()).toMatchObject({ key: "DEV", problem: null });
    linearTeam = null;
    expect(await job.syncIssues(true)).toBe(true);
    expect(readTeam).toHaveBeenLastCalledWith("NS", expect.any(AbortSignal));
    expect(job.linear()).toMatchObject({ key: "NS", problem: null });
    expect(lines).toEqual(["linear: LINEAR_TOKEN reads the Linear team DEV.", READS]);
    await job.stop();
  });

  // linear_team changes while Linear answers the check: the sync uses the Linear team that the check read, not the new
  // setting, so it does not rescope a Linear team that no check ran on (WT-1077).
  it("a change of linear_team during the check: the sync uses the Linear team of the check", async () => {
    let linearTeam: string | null = "DEV";
    const { job, linear, readTeam, client } = checkJobWith(() => linearTeam);
    // The last sync read DEV, and the store holds DEV-1: a sync of XX would read all of XX and remove DEV-1.
    client.issues.cursor.mockResolvedValue({ at: "2026-11-28T08:00:00.000Z", keys: [], noSpans: [], linearTeam: "DEV" });
    client.issues.list.mockResolvedValue([{ key: "DEV-1", team: "NS", updatedAt: "2026-11-28T08:00:00.000Z" }]);
    readTeam.mockImplementationOnce(async () => {
      linearTeam = "XX";
      return true;
    });
    expect(await job.syncIssues(true)).toBe(true);
    expect(readTeam).toHaveBeenCalledWith("DEV", expect.any(AbortSignal));
    expect(linear.listIssues).toHaveBeenCalledWith(expect.objectContaining({ teams: ["DEV"] }));
    expect(linear.listIssues).not.toHaveBeenCalledWith(expect.objectContaining({ teams: ["XX"] }));
    expect(client.issues.synced).toHaveBeenCalledWith(expect.objectContaining({ linearTeam: "DEV" }));
    expect(client.issues.synced).not.toHaveBeenCalledWith(expect.objectContaining({ linearTeam: "XX" }));
    expect(client.issues.remove).not.toHaveBeenCalled();
    await job.stop();
  });

  it("no team with the key, or Entity not found: problem team, one line, and the sync does not run", async () => {
    const { job, linear, lines } = checkJobOf(false, false);
    expect(await job.syncIssues(true)).toBe(false);
    expect(await job.syncIssues(true)).toBe(false);
    expect(linear.listIssues).not.toHaveBeenCalled();
    expect(job.linear()).toMatchObject({ key: "NS", problem: "team" });
    expect(lines).toEqual([NO_TEAM]);
    await job.stop();
  });

  it("a lasting workspace error: problem token, one line with the masked error, and the sync does not run", async () => {
    const { job, linear, lines } = checkJobOf(new LinearWorkspaceError("Linear could not read the team NS: Authentication required (lin_api_secret)."));
    expect(await job.syncIssues(true)).toBe(false);
    expect(linear.listIssues).not.toHaveBeenCalled();
    expect(job.linear()).toMatchObject({ key: "NS", problem: "token" });
    expect(lines).toEqual([
      "linear: Linear refuses LINEAR_TOKEN for the team NS: Linear could not read the team NS: Authentication required (***). The runner syncs no issues.",
    ]);
    await job.stop();
  });

  // The real readTeam over a fake fetch: the answer of Linear goes through the errors of linear.ts.
  function realReadTeam(readTeam: ReturnType<typeof checkJobOf>["readTeam"], status: number, body: unknown) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })));
    readTeam.mockImplementation((key: string) => createLinear("lin_api_secret").readTeam(key as "NS"));
  }

  it("a 403: problem token, one line with the masked error, and the sync does not run", async () => {
    const { job, linear, readTeam, lines } = checkJobOf();
    realReadTeam(readTeam, 403, {});
    try {
      expect(await job.syncIssues(true)).toBe(false);
      expect(linear.listIssues).not.toHaveBeenCalled();
      expect(job.linear()).toMatchObject({ key: "NS", problem: "token" });
      expect(lines).toEqual([
        expect.stringMatching(/^linear: Linear refuses LINEAR_TOKEN for the team NS: Linear could not read the team NS: .*403.*\. The runner syncs no issues\.$/),
      ]);
    } finally {
      vi.unstubAllGlobals();
      await job.stop();
    }
  });

  it("another lasting error, an input error other than Entity not found: no change of the check, one line, and the sync runs", async () => {
    const { job, linear, readTeam, lines } = checkJobOf();
    realReadTeam(readTeam, 400, {
      data: null,
      errors: [{ message: "Argument Validation Error", extensions: { type: "invalid input", code: "INPUT_ERROR", userPresentableMessage: "Bad key." } }],
    });
    try {
      expect(await job.syncIssues(true)).toBe(true);
      expect(linear.listIssues).toHaveBeenCalledTimes(1);
      expect(job.linear()).toBeNull();
      expect(lines).toEqual([expect.stringMatching(/^linear: the check of the Linear team NS failed: Linear could not read the team NS: .*\. It runs again before the next sync\.$/)]);
    } finally {
      vi.unstubAllGlobals();
      await job.stop();
    }
  });

  it("no answer: no change of the check, one line until an answer, and the sync runs", async () => {
    const timeout = new Error("Linear could not read the team NS: The operation was aborted due to timeout");
    const { job, linear, lines, tick } = checkJobOf(timeout, timeout, false, new Error("Linear could not read the team NS: 503"), true);
    // Null before the first answer.
    expect(await job.syncIssues(true)).toBe(true);
    expect(await job.syncIssues(true)).toBe(true);
    expect(job.linear()).toBeNull();
    expect(linear.listIssues).toHaveBeenCalledTimes(2);
    const failed = "linear: the check of the Linear team NS failed: Linear could not read the team NS: The operation was aborted due to timeout. It runs again before the next sync.";
    expect(lines).toEqual([failed]);
    // An answer, then no answer: the check keeps the answer, and the sync runs.
    expect(await job.syncIssues(true)).toBe(false);
    const team = job.linear();
    tick();
    expect(await job.syncIssues(true)).toBe(true);
    expect(job.linear()).toEqual(team);
    expect(lines).toEqual([
      failed,
      NO_TEAM,
      "linear: the check of the Linear team NS failed: Linear could not read the team NS: 503. It runs again before the next sync.",
    ]);
    // A later check that passes.
    expect(await job.syncIssues(true)).toBe(true);
    expect(job.linear()).toEqual({ key: "NS", problem: null, checkedAt: new Date(T0 + 1000).toISOString() });
    await job.stop();
  });

  it("a later check passes: problem null, the line of the first row, and the sync runs", async () => {
    const { job, linear, lines } = checkJobOf(false, true);
    expect(await job.syncIssues(true)).toBe(false);
    expect(await job.syncIssues(true)).toBe(true);
    expect(linear.listIssues).toHaveBeenCalledTimes(1);
    expect(job.linear()).toMatchObject({ problem: null });
    expect(lines).toEqual([NO_TEAM, READS]);
    await job.stop();
  });
});

describe("createStacksJob", () => {
  it("kicks the sweep and the report, and stop() kills the sweep and waits for both", async () => {
    const report = deferred();
    const sweep = deferred();
    const stacks = { sweep: vi.fn(() => sweep.promise), stop: vi.fn(), slot: () => undefined };
    const stacksReport = { report: vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => report.promise.then(resolve)))) };
    const job = createStacksJob({ stacks, stackSweepMs: 60_000, stacksReport, stackReportMs: 30_000, leaseGone: () => false, now: Date.now, log: () => {} });
    job.kick();
    job.kick();
    expect(stacks.sweep).toHaveBeenCalledTimes(1);
    expect(stacksReport.report).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    expect(stacks.stop).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped).toBe(false);
    report.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped).toBe(false);
    sweep.resolve();
    await stopping;
  });

  it("gives the report its leaseGone", async () => {
    let gone = false;
    const stacksReport = { report: vi.fn(async (_signal: AbortSignal, _leaseGone?: () => boolean) => {}) };
    const job = createStacksJob({ stacks: undefined, stackSweepMs: 1, stacksReport, stackReportMs: 30_000, leaseGone: () => gone, now: Date.now, log: () => {} });
    job.kick();
    await job.stop();
    const leaseGone = stacksReport.report.mock.calls[0]![1]!;
    expect(leaseGone()).toBe(false);
    gone = true;
    expect(leaseGone()).toBe(true);
  });

  it("does nothing without the ports", async () => {
    const job = createStacksJob({ stacks: undefined, stackSweepMs: 1, stacksReport: undefined, stackReportMs: 1, leaseGone: () => false, now: Date.now, log: () => {} });
    job.kick();
    await job.stop();
  });
});
