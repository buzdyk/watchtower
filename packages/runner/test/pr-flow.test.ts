import { describe, expect, it, vi } from "vitest";
import { type Client, DEFAULT_TEAM_SETTINGS, type MergeMain } from "@watchtower/contract";
import { createFetchQueue } from "../src/fetch-queue.ts";
import type { GitHubPort } from "../src/github.ts";
import type { LinearPort } from "../src/linear.ts";
import { createPrFlow } from "../src/pr-flow.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { deferred, fakeGitHub, fakeLinear, release, settled } from "./fakes.ts";

function prFlowOf({
  github = fakeGitHub(),
  queue = createFetchQueue(github as unknown as GitHubPort),
  mergeMain = "always" as MergeMain,
  publishCwd = undefined as string | undefined,
  leaseGone = (): boolean => false,
  now = Date.now,
} = {}) {
  const client = {
    inProgress: { list: vi.fn(async () => []) },
    checks: { waiting: vi.fn(async () => []) },
    releases: { unpublished: vi.fn(async () => [release({ status: "done", number: 7, sha: "a".repeat(40) })]), publish: vi.fn() },
  };
  let stopped = false;
  const flow = createPrFlow({
    team: "WT",
    client: client as unknown as Client,
    github: github as unknown as GitHubPort,
    linear: fakeLinear() as unknown as LinearPort,
    root: "/repo",
    queue,
    prBase: "main",
    repos: undefined,
    samePrOfRepo: createSamePrOfRepo({ github: github as unknown as GitHubPort, cwd: "/repo" }),
    mergeMs: 60_000,
    maxMergeRuns: 2,
    settings: () => ({ ...DEFAULT_TEAM_SETTINGS, mergeMain, autoMerge: "never", mergeHoldPaths: [], releaseTestPr: null }),
    publishCwd,
    stopped: () => stopped,
    leaseGone,
    now,
    log: () => {},
  });
  return { flow, client, github, stop: () => ((stopped = true), flow.stop()) };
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

  // The count of the open PRs does not count a PR that closed with no merge (WT-924).
  it("keeps the PR that the merged check saw closed", async () => {
    const { flow, client, github } = prFlowOf();
    const url = "https://github.com/buzdyk/watchtower/pull/9";
    client.inProgress.list.mockImplementation(async () => [{ id: "w1", issue: "WT-12", team: "WT", prUrl: url, prMergedAt: null, mergeDoneAt: null }] as never);
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main" });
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
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main" });
    await check();
    expect(flow.closedPr("w1", url)).toBe(true);
    github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "main" });
    await check();
    expect(flow.closedPr("w1", url)).toBe(false);
    github.prState.mockResolvedValueOnce({ state: "CLOSED", mergedAt: null, base: "main" });
    await check();
    expect(flow.closedPr("w1", url)).toBe(true);
    client.inProgress.list.mockImplementation(async () => [] as never);
    await check();
    expect(flow.closedPr("w1", url)).toBe(false);
  });
});
