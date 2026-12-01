import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, DEFAULT_TEAM_SETTINGS, type MergeMain, type Team } from "@watchtower/contract";
import { createFetchQueue } from "../src/fetch-queue.ts";
import type { GitHubPort } from "../src/github.ts";
import { createPrFlow } from "../src/pr-flow.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { fakeContext, deferred, fakeGitHub, release, settled } from "./fakes.ts";

function prFlowOf({
  github = fakeGitHub(),
  queue = createFetchQueue(github as unknown as GitHubPort),
  mergeMain = "always" as MergeMain,
  publishCwd = undefined as string | undefined,
  leaseGone = (): boolean => false,
  now = Date.now,
  team = "WT" as Team,
} = {}) {
  const client = {
    inProgress: { list: vi.fn(async () => []) },
    checks: { waiting: vi.fn(async () => []) },
    watches: {
      prState: vi.fn(async (_id: string, input: { prUrl: string; state: string; at: string }) => ({
        url: input.prUrl,
        openedAt: input.at,
        mergedAt: null,
        closedAt: input.state === "closed" ? input.at : null,
      })),
      merged: vi.fn(async (id: string, input: { prUrl: string; mergedAt: string }) => ({
        watch: { id, mergeDoneAt: null, prMergedAt: input.mergedAt as string | null },
        blocked: null,
      })),
      unsettledPrs: vi.fn(async (_input: { team: string }): Promise<Array<{ watchId: string; prUrl: string }>> => []),
      dropChecks: vi.fn(async (_id: string, _input: { prUrl: string; reason: string }): Promise<unknown[]> => []),
    },
    releases: { unpublished: vi.fn(async () => [release({ status: "done", number: 7, sha: "a".repeat(40) })]), publish: vi.fn() },
  };
  let stopped = false;
  const logs: string[] = [];
  const flow = createPrFlow(fakeContext({ client, team, github, now, log: (line: string) => logs.push(line), lifecycle: { stopped: () => stopped, leaseGone } }), {
    queue,
    repos: undefined,
    samePrOfRepo: createSamePrOfRepo({ github: github as unknown as GitHubPort, cwd: "/repo" }),
    mergeMs: 60_000,
    maxMergeRuns: 2,
    settings: () => ({ ...DEFAULT_TEAM_SETTINGS, mergeMain, autoMerge: "never", mergeHoldPaths: [], releaseCheckWrites: false }),
    publishCwd,
  });
  return { flow, client, github, logs, stop: () => ((stopped = true), flow.stop()) };
}

describe("createPrFlow", () => {
  it("queues no merge check when mergeMain is never", async () => {
    const { flow, github, client } = prFlowOf({ mergeMain: "never" });
    await flow.queueMerges();
    expect(github.fetch).not.toHaveBeenCalled();
    expect(client.inProgress.list).not.toHaveBeenCalled();
  });

  it("fetches origin for the merge check in the queue of the fetches", async () => {
    const github = fakeGitHub();
    const queue = createFetchQueue(github as unknown as GitHubPort);
    const first = deferred();
    const before = queue.inFetchQueue(() => first.promise);
    const { flow, client } = prFlowOf({ github, queue });
    const queued = flow.queueMerges();
    await settled();
    expect(github.fetch).not.toHaveBeenCalled();
    first.resolve();
    await Promise.all([before, queued]);
    expect(github.fetch).toHaveBeenCalledWith({ cwd: "/repo" });
    expect(client.inProgress.list).toHaveBeenCalledOnce();
  });

  it("checks the merged PRs and the waiting checks", async () => {
    const { flow, client } = prFlowOf();
    await flow.checkMergedPrs();
    expect(client.inProgress.list).toHaveBeenCalledOnce();
    expect(client.checks.waiting).toHaveBeenCalledOnce();
  });

  // WT-1172: the runner of each team polls the waiting checks of its team, and publishes the releases of its team.
  it.each(["WT", "NS"] as const)("polls the waiting checks and reads the unpublished releases of its team in the runner of %s", async (team) => {
    const { flow, client } = prFlowOf({ team, publishCwd: "/cli" });
    await flow.checkMergedPrs();
    await flow.checkPublishes();
    expect(client.checks.waiting).toHaveBeenCalledExactlyOnceWith({ team });
    expect(client.releases.unpublished).toHaveBeenCalledExactlyOnceWith({ team });
  });

  it("polls the waiting checks also after the merged check fails", async () => {
    const { flow, client } = prFlowOf();
    client.inProgress.list.mockRejectedValueOnce(new Error("down"));
    await flow.checkMergedPrs();
    expect(client.inProgress.list).toHaveBeenCalledOnce();
    expect(client.checks.waiting).toHaveBeenCalledOnce();
  });

  it("publishes no release without publishCwd", async () => {
    const { flow, client } = prFlowOf();
    await flow.checkPublishes();
    expect(client.releases.unpublished).not.toHaveBeenCalled();
  });

  it("publishes no release after the lease is gone", async () => {
    const { flow, client, github } = prFlowOf({ publishCwd: "/cli", leaseGone: () => true });
    await flow.checkPublishes();
    expect(client.releases.unpublished).toHaveBeenCalledOnce();
    expect(github.createRelease).not.toHaveBeenCalled();
    expect(client.releases.publish).not.toHaveBeenCalled();
  });

  it("stop waits for the merge check in flight, and no check starts after it", async () => {
    const github = fakeGitHub();
    const fetched = deferred();
    github.fetch.mockImplementationOnce(() => fetched.promise);
    const { flow, client, stop } = prFlowOf({ github, publishCwd: "/cli" });
    void flow.queueMerges();
    let done = false;
    const stopping = stop().then(() => (done = true));
    await settled();
    expect(done).toBe(false);
    fetched.resolve();
    await stopping;
    // Only the merge queue in flight read the watches.
    expect(client.inProgress.list).toHaveBeenCalledOnce();
    await Promise.all([flow.queueMerges(), flow.checkMergedPrs(), flow.checkMergeVerdicts(), flow.checkPublishes()]);
    expect(github.fetch).toHaveBeenCalledOnce();
    expect(client.inProgress.list).toHaveBeenCalledOnce();
    expect(client.checks.waiting).not.toHaveBeenCalled();
    expect(client.releases.unpublished).not.toHaveBeenCalled();
  });

  // The count of the open PRs does not count a PR that closed with no merge.
  it("keeps the PR that the merged check saw closed", async () => {
    const { flow, client, github } = prFlowOf();
    const url = "https://github.com/buzdyk/watchtower/pull/9";
    client.inProgress.list.mockImplementation(async () => [{ id: "w1", issue: "WT-12", team: "WT", prUrl: url, prMergedAt: null, mergeDoneAt: null }] as never);
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    await flow.checkMergedPrs();
    expect(flow.closedPr("w1", url)).toBe(true);
    expect(flow.closedPr("w1", "https://github.com/buzdyk/watchtower/pull/10")).toBe(false);
  });

  // A PR that opens again after a close counts again. A watch that leaves the open watches drops its closed PR.
  it("forgets the closed PR when the merged check sees it open again, or the watch is gone", async () => {
    // The merged check runs at most once each mergeMs.
    const clock = { now: Date.now() };
    const { flow, client, github } = prFlowOf({ now: () => clock.now });
    const check = async () => {
      clock.now += 60_000;
      await flow.checkMergedPrs();
    };
    const url = "https://github.com/buzdyk/watchtower/pull/9";
    const watch = { id: "w1", issue: "WT-12", team: "WT", prUrl: url, prMergedAt: null, mergeDoneAt: null };
    client.inProgress.list.mockImplementation(async () => [watch] as never);
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    await check();
    expect(flow.closedPr("w1", url)).toBe(true);
    github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    await check();
    expect(flow.closedPr("w1", url)).toBe(false);
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    await check();
    expect(flow.closedPr("w1", url)).toBe(true);
    client.inProgress.list.mockImplementation(async () => [] as never);
    await check();
    expect(flow.closedPr("w1", url)).toBe(false);
  });

  describe("the report of the PR state", () => {
    const url = "https://github.com/buzdyk/watchtower/pull/9";
    const watch = { id: "w1", issue: "WT-12", team: "WT", prUrl: url, prMergedAt: null, mergeDoneAt: null };

    // The close time of GitHub, before the time of each check.
    const closedAt = "2026-10-28T08:30:00.000Z";

    function withWatch() {
      // The merged check runs at most once each mergeMs.
      const clock = { now: Date.parse("2026-10-28T09:00:00.000Z") };
      const t = prFlowOf({ now: () => clock.now });
      t.client.inProgress.list.mockImplementation(async () => [watch] as never);
      const check = async (state: "OPEN" | "CLOSED" | "MERGED") => {
        clock.now += 60_000;
        const mergedAt = state === "MERGED" ? "2026-10-28T08:00:00.000Z" : null;
        t.github.prState.mockResolvedValueOnce({ state, mergedAt, base: "main", closedAt: state === "CLOSED" ? closedAt : mergedAt } as never);
        await t.flow.checkMergedPrs();
      };
      const at = () => new Date(clock.now).toISOString();
      return { ...t, check, at };
    }

    it("reports closed with the close time of GitHub, not the time of the check, when it sees the PR closed, once", async () => {
      const { client, check } = withWatch();
      await check("CLOSED");
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w1", { prUrl: url, state: "closed", at: closedAt });
      await check("CLOSED");
      expect(client.watches.prState).toHaveBeenCalledOnce();
    });

    it("reports closed with the close time of GitHub for a done watch with waiting checks, then drops its checks", async () => {
      const { client, check } = withWatch();
      client.inProgress.list.mockImplementation(async () => [] as never);
      client.checks.waiting.mockImplementation(async () => [{ watchId: "w2", prUrl: url, doneAt: "2026-10-28T07:00:00.000Z", prMergedAt: null }] as never);
      await check("CLOSED");
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w2", { prUrl: url, state: "closed", at: closedAt });
      expect(client.watches.dropChecks).toHaveBeenCalledExactlyOnceWith("w2", { prUrl: url, reason: "closed" });
    });

    it("logs a closed PR with no close time of GitHub, reports nothing, and keeps the waiting checks", async () => {
      const { client, github, flow, logs } = withWatch();
      client.inProgress.list.mockImplementation(async () => [] as never);
      client.checks.waiting.mockImplementation(async () => [{ watchId: "w2", prUrl: url, doneAt: "2026-10-28T07:00:00.000Z", prMergedAt: null }] as never);
      github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt: null });
      await flow.checkMergedPrs();
      expect(client.watches.prState).not.toHaveBeenCalled();
      expect(client.watches.dropChecks).not.toHaveBeenCalled();
      expect(logs).toEqual([`merged check watch w2: report of ${url} closed: Error: GitHub gave no close time`]);
    });

    it("reports open with the time of the check when it sees a closed PR open again, once", async () => {
      const { client, check, at } = withWatch();
      await check("CLOSED");
      await check("OPEN");
      expect(client.watches.prState).toHaveBeenLastCalledWith("w1", { prUrl: url, state: "open", at: at() });
      await check("OPEN");
      expect(client.watches.prState).toHaveBeenCalledTimes(2);
    });

    it("reports open for a closed PR that merged", async () => {
      const { client, check, at } = withWatch();
      await check("CLOSED");
      await check("MERGED");
      expect(client.watches.prState).toHaveBeenLastCalledWith("w1", { prUrl: url, state: "open", at: at() });
      expect(client.watches.merged).toHaveBeenCalledOnce();
    });

    // A PR that opened again while the runner was down gets its open at the first check.
    it("reports the state of the PR at the first check after a start", async () => {
      const { client, check, at } = withWatch();
      await check("OPEN");
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w1", { prUrl: url, state: "open", at: at() });
    });

    it("logs a failed report, goes on with the check, and reports again at the next check", async () => {
      const { client, check, logs, flow } = withWatch();
      client.watches.prState.mockRejectedValueOnce(new Error("down"));
      await check("CLOSED");
      expect(logs).toContain(`merged check WT-12: report of ${url} closed: Error: down`);
      expect(flow.closedPr("w1", url)).toBe(true);
      await check("CLOSED");
      expect(client.watches.prState).toHaveBeenCalledTimes(2);
    });
  });

  describe("the pass over the unsettled PRs of the done watches", () => {
    const pr = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    const mergedAt = "2026-10-28T09:00:00.000Z";
    const closedAt = "2026-10-28T10:00:00.000Z";

    function withPrs(...numbers: number[]) {
      const t = prFlowOf();
      t.client.watches.unsettledPrs.mockResolvedValue(numbers.map((n) => ({ watchId: `w${n}`, prUrl: pr(n) })));
      return t;
    }

    it("lists the unsettled PRs of the team of the runner", async () => {
      const { flow, client, github, logs } = prFlowOf();
      await flow.checkUnsettledPrs();
      expect(client.watches.unsettledPrs).toHaveBeenCalledExactlyOnceWith({ team: "WT" });
      expect(github.prState).not.toHaveBeenCalled();
      expect(logs).toEqual([]);
    });

    it("writes a merged PR through the merged write, with the merge time of GitHub", async () => {
      const { flow, client, github, logs } = withPrs(9);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      await flow.checkUnsettledPrs();
      expect(github.prState).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo", url: pr(9) });
      expect(client.watches.merged).toHaveBeenCalledExactlyOnceWith("w9", { prUrl: pr(9), mergedAt });
      expect(client.watches.prState).not.toHaveBeenCalled();
      expect(logs).toEqual(["unsettled PRs: read 1 PRs of done watches: 1 merged, 0 closed"]);
    });

    // The watch got another PR, or a merge, since the list: the API writes nothing and gives its own prMergedAt.
    it("counts no merge when the merged write gives another prMergedAt", async () => {
      const { flow, client, github, logs } = withPrs(9);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      client.watches.merged.mockResolvedValueOnce({ watch: { id: "w9", mergeDoneAt: null, prMergedAt: "2026-10-27T09:00:00.000Z" }, blocked: null });
      await flow.checkUnsettledPrs();
      expect(client.watches.merged).toHaveBeenCalledExactlyOnceWith("w9", { prUrl: pr(9), mergedAt });
      expect(logs).toEqual(["unsettled PRs: read 1 PRs of done watches: 0 merged, 0 closed"]);
    });

    it("writes a closed PR to the PR log, with the close time of GitHub", async () => {
      const { flow, client, github } = withPrs(9);
      github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt });
      await flow.checkUnsettledPrs();
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w9", { prUrl: pr(9), state: "closed", at: closedAt });
      expect(client.watches.merged).not.toHaveBeenCalled();
    });

    it("writes nothing for an open PR", async () => {
      const { flow, client, github } = withPrs(9);
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      await flow.checkUnsettledPrs();
      expect(client.watches.prState).not.toHaveBeenCalled();
      expect(client.watches.merged).not.toHaveBeenCalled();
    });

    it("writes no merge for a stacked PR whose base PR did not land", async () => {
      const { flow, client, github, logs } = withPrs(9);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      await flow.checkUnsettledPrs();
      expect(client.watches.merged).not.toHaveBeenCalled();
      expect(logs).toContain(`unsettled PRs watch w9: ${pr(9)} merged into greg/wt-11, but no merge goes to the PR log: greg/wt-11 has no PR`);
    });

    it("logs a gh error for one PR, and goes on with the next PR", async () => {
      const { flow, client, github, logs } = withPrs(9, 10);
      github.prState.mockRejectedValueOnce(new Error("gh pr failed: HTTP 502"));
      github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main", closedAt });
      await flow.checkUnsettledPrs();
      expect(logs).toContain(`unsettled PRs watch w9: ${pr(9)}: Error: gh pr failed: HTTP 502`);
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w10", { prUrl: pr(10), state: "closed", at: closedAt });
    });

    it("logs an api error for one PR, and goes on with the next PR", async () => {
      const { flow, client, github, logs } = withPrs(9, 10);
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      client.watches.merged.mockRejectedValueOnce(new Error("HTTP 503"));
      await flow.checkUnsettledPrs();
      expect(logs).toContain(`unsettled PRs watch w9: ${pr(9)}: Error: HTTP 503`);
      expect(client.watches.merged).toHaveBeenLastCalledWith("w10", { prUrl: pr(10), mergedAt });
      expect(logs.at(-1)).toBe("unsettled PRs: read 2 PRs of done watches: 1 merged, 0 closed");
    });

    // A watch that got another PR after the list: the API keeps the rules of the two writes. The merged write of
    // another URL writes nothing, the close of a URL with no row gives 404.
    it("logs a 404 of the close of a PR that is no longer in the log, and goes on", async () => {
      const { flow, client, github, logs } = withPrs(9, 10);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt });
      client.watches.prState.mockRejectedValueOnce(new ApiRequestError(404, { error: "PR of the watch not found" }));
      await flow.checkUnsettledPrs();
      expect(logs.filter((l) => l.startsWith("unsettled PRs watch w9:"))).toHaveLength(1);
      expect(client.watches.prState).toHaveBeenLastCalledWith("w10", { prUrl: pr(10), state: "closed", at: closedAt });
    });

    it("runs once for each start of the runner", async () => {
      const { flow, client } = withPrs(9);
      await flow.checkUnsettledPrs();
      await flow.checkUnsettledPrs();
      expect(client.watches.unsettledPrs).toHaveBeenCalledOnce();
    });

    it("runs again after a failed list, at most once each mergeMs, and not after a list that succeeded", async () => {
      const clock = { now: Date.parse("2026-10-28T09:00:00.000Z") };
      const { flow, client, github, logs } = prFlowOf({ now: () => clock.now });
      client.watches.unsettledPrs.mockRejectedValueOnce(new Error("HTTP 503"));
      client.watches.unsettledPrs.mockResolvedValue([{ watchId: "w9", prUrl: pr(9) }]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt });
      await flow.checkUnsettledPrs();
      expect(logs).toEqual(["unsettled PRs: Error: HTTP 503"]);
      await flow.checkUnsettledPrs();
      expect(client.watches.unsettledPrs).toHaveBeenCalledOnce();
      clock.now += 60_000;
      await flow.checkUnsettledPrs();
      expect(client.watches.unsettledPrs).toHaveBeenCalledTimes(2);
      expect(client.watches.prState).toHaveBeenCalledExactlyOnceWith("w9", { prUrl: pr(9), state: "closed", at: closedAt });
      clock.now += 60_000;
      await flow.checkUnsettledPrs();
      expect(client.watches.unsettledPrs).toHaveBeenCalledTimes(2);
      expect(github.prState).toHaveBeenCalledOnce();
    });

    it("stops at the stop of the runner, and reads no more PRs", async () => {
      const github = fakeGitHub();
      const read = deferred();
      github.prState.mockImplementationOnce(async () => {
        await read.promise;
        return { state: "OPEN", mergedAt: null, base: "main", closedAt: null };
      });
      const t = prFlowOf({ github });
      t.client.watches.unsettledPrs.mockResolvedValue([9, 10].map((n) => ({ watchId: `w${n}`, prUrl: pr(n) })));
      const pass = t.flow.checkUnsettledPrs();
      await settled();
      let done = false;
      const stopping = t.stop().then(() => (done = true));
      await settled();
      expect(done).toBe(false);
      read.resolve();
      await Promise.all([stopping, pass]);
      expect(github.prState).toHaveBeenCalledOnce();
    });
  });
});
