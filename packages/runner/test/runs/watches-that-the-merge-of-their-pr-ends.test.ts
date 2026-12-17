import { ApiRequestError, type InProgressWatch } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { RunnerDeps } from "../../src/runner.ts";
import {
  check as checkOf,
  deferred,
  extraction,
  fakeGitHub,
  PR_OPENED_AT,
  run,
  settled,
  watchWithRuns,
  fixedRepos,
} from "../fakes.ts";
import { setup } from "../runs-harness.ts";

describe("watches that the merge of their PR ends", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const mergedAt = "2026-10-28T09:00:00.000Z";
  const watchRow = (over: Partial<InProgressWatch> = {}): InProgressWatch => ({
    id: "w1",
    issue: "WT-12",
    team: "WT",
    createdAt: run().createdAt,
    doneAt: null,
    prUrl,
    prOpenedAt: run().createdAt,
    prMergedAt: null,
    mergeDoneAt: null,
    mergeVerdict: null,
    startedBy: null,
    startedVia: null,
    fullHandoff: false,
    testPr: false,
    issueTitle: "Store the runs",
    issueStatus: "In Review",
    runCount: 1,
    doneRuns: 1,
    latestRun: run({ kind: "handoff", status: "done" }),
    branch: null,
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
    ...over,
  });
  // A runner with a clock that the test moves. mergeMain is never, so the check of merged PRs runs alone.
  function open(rows: InProgressWatch[], repos?: RunnerDeps["repos"], prBase?: string, team?: string) {
    let at = 0;
    const lines: string[] = [];
    const ctx = setup({ queue: [], now: () => at, mergeMain: "never", log: (line) => lines.push(line), repos, prBase, team });
    ctx.fake.inProgress.list.mockResolvedValue(rows);
    const later = () => (at += 60_000);
    return { ...ctx, lines, later };
  }

  // ADR 0033: the runner of a team ends only the watches of its team.
  it("check only the watches of the team of the runner", async () => {
    const { fake, runner, github } = open([watchRow({ id: "w-ns", issue: "NS-4", team: "NS" }), watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
    expect(fake.watches.merged.mock.calls.map((c) => c[0])).toEqual(["w1"]);
    const ns = open([watchRow({ id: "w-ns", issue: "NS-4", team: "NS" }), watchRow()], undefined, undefined, "NS");
    ns.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await ns.runner.checkMergedPrs();
    expect(ns.fake.watches.merged.mock.calls.map((c) => c[0])).toEqual(["w-ns"]);
  });

  it("call the route with the merge time when the PR merged, also in a watch without an issue", async () => {
    const { fake, runner, github, lines } = open([watchRow(), watchRow({ id: "w2", issue: null })]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.watches.merged.mock.calls).toEqual([
      ["w1", { prUrl, mergedAt }],
      ["w2", { prUrl, mergedAt }],
    ]);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, so the watch is done`,
      `merged check watch w2: ${prUrl} merged, so the watch is done`,
    ]);
  });

  it("log the blocked check once while it stays the same", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const blocked = (reason: string) =>
      fake.watches.merged.mockImplementation(async (id, input) => ({
        watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
        blocked: reason,
      }));
    blocked("a run of the watch has an open question");
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    blocked("the watch has 1 unfiled extraction");
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged).toHaveBeenCalledTimes(3);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, but the watch stays open: a run of the watch has an open question`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 1 unfiled extraction`,
    ]);
  });

  it("call the route with prMergedAt and ask GitHub nothing when the API has the merge", async () => {
    const { fake, runner, github } = open([watchRow({ prMergedAt: mergedAt })]);
    await runner.checkMergedPrs();
    expect(github.prState).not.toHaveBeenCalled();
    expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
  });

  it("do nothing for an open or closed PR, a watch without a PR, or a watch that the merge ended once", async () => {
    const { fake, runner, github, lines, later } = open([
      watchRow(),
      watchRow({ id: "w2", prUrl: null }),
      watchRow({ id: "w3", prMergedAt: mergedAt, mergeDoneAt: "2026-10-28T09:01:00.000Z" }),
    ]);
    await runner.checkMergedPrs();
    github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "main", closedAt: "2026-10-28T08:00:00.000Z" });
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(fake.watches.merged).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("log a failure of gh or of the route, go on to the next watch, and try again on the next check", async () => {
    const other = "https://github.com/buzdyk/watchtower/pull/11";
    const { fake, runner, github, lines, later } = open([watchRow(), watchRow({ id: "w2", issue: "WT-13", prUrl: other })]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    github.prState.mockRejectedValueOnce(new Error("gh pr view failed: HTTP 502"));
    await runner.checkMergedPrs();
    expect(fake.watches.merged.mock.calls).toEqual([["w2", { prUrl: other, mergedAt }]]);
    expect(lines[0]).toBe("merged check WT-12: Error: gh pr view failed: HTTP 502");

    fake.watches.merged.mockRejectedValueOnce(new Error("500 Internal Server Error"));
    later();
    await runner.checkMergedPrs();
    expect(lines).toContain("merged check WT-12: Error: 500 Internal Server Error");
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged.mock.calls.filter(([id]) => id === "w1")).toHaveLength(2);
  });

  it("check at most once each mergeMs, also while mergeMain is never, and nothing after stop", async () => {
    const { runner, github, later } = open([watchRow()]);
    await runner.checkMergedPrs();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
    await runner.stop();
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(2);
  });

  it("serve checks the merged PRs", async () => {
    const { fake, runner, github } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt }));
    stop.abort();
    await serving;
  });

  it("log a failure of the list, and try again on the next check", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    fake.inProgress.list.mockRejectedValueOnce(new Error("503"));
    await runner.checkMergedPrs();
    expect(lines).toEqual(["merged check: Error: 503"]);
    expect(github.prState).not.toHaveBeenCalled();
    later();
    await runner.checkMergedPrs();
    expect(github.prState).toHaveBeenCalledTimes(1);
  });

  it("stop waits for a check that runs, and checks no more watches", async () => {
    const { fake, runner, github } = open([watchRow(), watchRow({ id: "w2" })]);
    const pending = deferred();
    github.prState.mockImplementationOnce(async () => {
      await pending.promise;
      return { state: "MERGED" as const, mergedAt, base: "main", closedAt: mergedAt };
    });
    void runner.checkMergedPrs();
    await vi.waitFor(() => expect(github.prState).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stopping = runner.stop().then(() => (stopped = true));
    await settled();
    expect(stopped).toBe(false);
    pending.resolve();
    await stopping;
    expect(fake.watches.merged.mock.calls.map(([id]) => id)).toEqual(["w1"]);
    expect(github.prState).toHaveBeenCalledTimes(1);
  });

  // The route blocks with the text of the API until the runner linked each issue, then marks the watch done.
  function leftovers(rows: InProgressWatch[], extractions: ReturnType<typeof extraction>[], blocked: string) {
    const ctx = open(rows);
    ctx.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    ctx.fake.watches.extractions.mockResolvedValue(extractions);
    ctx.fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked,
    }));
    return ctx;
  }
  const filedBody = (body: string) => `${body}\n\nFiled by Watch Tower when ${prUrl} merged.`;

  it("file nothing when a check other than the unfiled extractions blocks", async () => {
    for (const blocked of [
      "the watch has a queued, running, waiting or interrupted run",
      "a run of the watch has an open question",
      "a review of the watch has an open finding",
      "a message waits for the agent",
      "an answer waits for its run",
    ]) {
      const { fake, runner, lines } = leftovers([watchRow()], [extraction()], blocked);
      await runner.checkMergedPrs();
      expect(fake.watches.extractions).not.toHaveBeenCalled();
      expect(fake.extractions.file).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, but the watch stays open: ${blocked}`]);
    }
  });

  // leftover tells the API that the merge made the filing, and keeps a drop since the list.
  it("file each unfiled extraction to Backlog with the body line and leftover, and log one line for each filing", async () => {
    const { fake, runner, lines } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2", team: "NS", body: "Cap the retries." })],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    expect(fake.watches.extractions).toHaveBeenCalledWith("w1");
    expect(fake.extractions.file.mock.calls).toEqual([
      ["e1", { body: filedBody("It stops after one error."), leftover: true }],
      ["e2", { body: filedBody("Cap the retries."), leftover: true }],
    ]);
    expect(lines).toEqual([
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e1 to Backlog`,
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 2 unfiled extractions`,
    ]);
  });

  it("file an extraction with no body or a body of only whitespace with only the body line", async () => {
    const { fake, runner } = leftovers(
      [watchRow()],
      [extraction({ body: "" }), extraction({ id: "e2", body: "  \n" })],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls).toEqual([
      ["e1", { body: `Filed by Watch Tower when ${prUrl} merged.`, leftover: true }],
      ["e2", { body: `Filed by Watch Tower when ${prUrl} merged.`, leftover: true }],
    ]);
  });

  it("log the same filing error once, and log a different error again", async () => {
    const { fake, runner, lines, later } = leftovers([watchRow()], [extraction()], "the watch has 1 unfiled extraction");
    fake.extractions.file.mockRejectedValue(new Error("500 Internal Server Error"));
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    fake.extractions.file.mockRejectedValue(new Error("503 Service Unavailable"));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(3);
    expect(lines.filter((l) => l.includes("file extraction"))).toEqual([
      "merged check WT-12: file extraction e1: Error: 500 Internal Server Error",
      "merged check WT-12: file extraction e1: Error: 503 Service Unavailable",
    ]);
  });

  it("stop during a filing files no more extractions", async () => {
    const { fake, runner } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2" })],
      "the watch has 2 unfiled extractions",
    );
    const pending = deferred();
    fake.extractions.file.mockImplementationOnce(async (id) => {
      await pending.promise;
      return extraction({ id, filing: true });
    });
    void runner.checkMergedPrs();
    await vi.waitFor(() => expect(fake.extractions.file).toHaveBeenCalledTimes(1));
    const stopping = runner.stop();
    pending.resolve();
    await stopping;
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1"]);
  });

  it("file no extraction that is filing, failed, fixing, fixed, filed or dropped", async () => {
    const { fake, runner, later } = leftovers(
      [watchRow()],
      [
        extraction({ id: "e1", filing: true }),
        extraction({ id: "e2", error: "Linear said 400" }),
        extraction({ id: "e3", status: "fixing" }),
        extraction({ id: "e4", status: "fixed", sha: "a".repeat(40) }),
        extraction({ id: "e5", status: "filed", issue: "WT-99" }),
        extraction({ id: "e6", status: "dropped" }),
      ],
      "the watch has 2 unfiled extractions",
    );
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    expect(fake.watches.merged).toHaveBeenCalledTimes(2);
    expect(fake.extractions.file).not.toHaveBeenCalled();
  });

  it("file an extraction once, and mark the watch done on a later check after the link", async () => {
    const { fake, runner, lines, later } = leftovers([watchRow()], [extraction()], "the watch has 1 unfiled extraction");
    await runner.checkMergedPrs();
    fake.watches.extractions.mockResolvedValue([extraction({ filing: true })]);
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(1);
    // The runner linked the issue: the route passes the checks.
    fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), doneAt: input.mergedAt, prMergedAt: input.mergedAt, mergeDoneAt: input.mergedAt },
      blocked: null,
    }));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file).toHaveBeenCalledTimes(1);
    expect(lines.at(-1)).toBe(`merged check WT-12: ${prUrl} merged, so the watch is done`);
  });

  it("go on to the next extraction after an error, try again on the next check, and skip a 409 with no line", async () => {
    const { fake, runner, lines, later } = leftovers(
      [watchRow()],
      [extraction(), extraction({ id: "e2" })],
      "the watch has 2 unfiled extractions",
    );
    fake.extractions.file.mockRejectedValueOnce(new Error("500 Internal Server Error"));
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1", "e2"]);
    expect(lines).toEqual([
      "merged check WT-12: file extraction e1: Error: 500 Internal Server Error",
      `merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`,
      `merged check WT-12: ${prUrl} merged, but the watch stays open: the watch has 2 unfiled extractions`,
    ]);

    lines.length = 0;
    fake.extractions.file.mockClear();
    fake.extractions.file.mockRejectedValueOnce(new ApiRequestError(409, { error: "extraction is already dropped" }));
    later();
    await runner.checkMergedPrs();
    expect(fake.extractions.file.mock.calls.map(([id]) => id)).toEqual(["e1", "e2"]);
    // The stays-open line is the same as on the check before, so it does not log again.
    expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the runner files extraction e2 to Backlog`]);
  });

  it("file nothing for a watch with mergeDoneAt, also after a reopen", async () => {
    const { fake, runner } = leftovers(
      [watchRow({ prMergedAt: mergedAt, mergeDoneAt: "2026-10-28T09:01:00.000Z" })],
      [extraction()],
      "the watch has 1 unfiled extraction",
    );
    await runner.checkMergedPrs();
    expect(fake.watches.merged).not.toHaveBeenCalled();
    expect(fake.extractions.file).not.toHaveBeenCalled();
  });

  it("log the blocked check again after the watch left the list and came back", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    fake.watches.merged.mockImplementation(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: "a message waits for the agent",
    }));
    await runner.checkMergedPrs();
    fake.inProgress.list.mockResolvedValueOnce([]);
    later();
    await runner.checkMergedPrs();
    later();
    await runner.checkMergedPrs();
    const line = `merged check WT-12: ${prUrl} merged, but the watch stays open: a message waits for the agent`;
    expect(lines).toEqual([line, line]);
  });

  it("log the blocked check again after a check that the block did not stop", async () => {
    const { fake, runner, github, lines, later } = open([watchRow()]);
    github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
    const blocked = async (id: string, input: { prUrl: string; mergedAt: string }) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: "a message waits for the agent",
    });
    fake.watches.merged.mockImplementationOnce(blocked);
    await runner.checkMergedPrs();
    // The user reopened the watch that the merge ended, so the route writes nothing and blocks nothing.
    fake.watches.merged.mockImplementationOnce(async (id, input) => ({
      watch: { ...watchRow({ id }), prMergedAt: input.mergedAt },
      blocked: null,
    }));
    later();
    await runner.checkMergedPrs();
    fake.watches.merged.mockImplementationOnce(blocked);
    later();
    await runner.checkMergedPrs();
    const line = `merged check WT-12: ${prUrl} merged, but the watch stays open: a message waits for the agent`;
    expect(lines).toEqual([line, line]);
  });

  describe("of a stacked PR", () => {
    const baseUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    const landedAt = "2026-10-28T10:00:00.000Z";
    type BranchPr = Awaited<ReturnType<ReturnType<typeof fakeGitHub>["branchPrs"]>>[number];
    // The PR of each branch, or its PRs with the newest first, as gh pr list gives them. A branch that is not in
    // the map never had a PR.
    function bases(github: ReturnType<typeof fakeGitHub>, prs: Record<string, BranchPr | BranchPr[]>) {
      github.branchPrs.mockImplementation(async ({ branch }) => [prs[branch] ?? []].flat());
    }
    const openPr = (n: number, base: string): BranchPr => ({ url: baseUrl(n), state: "OPEN", mergedAt: null, base });
    const closedPr = (n: number, base: string): BranchPr => ({ url: baseUrl(n), state: "CLOSED", mergedAt: null, base });
    const mergedPr = (n: number, base: string, at = landedAt): BranchPr => ({ url: baseUrl(n), state: "MERGED", mergedAt: at, base });

    it("do nothing for an open PR whose base is prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("do nothing for an open PR whose base PR is open", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": openPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11" });
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("retarget an open PR to prBase when its base PR lands, with one line, and do nothing once GitHub has the new base", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`]);

      // The PR has the base prBase now: the runner retargeted it, or GitHub did when it deleted the branch.
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      github.branchPrs.mockClear();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).toHaveBeenCalledTimes(1);
      expect(lines).toHaveLength(1);
    });

    it("retarget an open PR when its base PR merged into a branch whose base PR merged into prBase", async () => {
      const { runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10"), "greg/wt-10": mergedPr(7, "main") });
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
    });

    it("not retarget an open PR whose base PR closed without a merge, or whose base has no PR, with one line until it changes", async () => {
      const { runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": closedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      bases(github, {});
      later();
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: no retarget of ${prUrl}: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
        `merged check WT-12: no retarget of ${prUrl}: greg/wt-11 has no PR`,
      ]);
    });

    it("log a failed retarget, and try again on the next check", async () => {
      const { runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      github.retargetPr.mockRejectedValueOnce(new Error("gh pr failed: HTTP 422"));
      await runner.checkMergedPrs();
      expect(lines).toEqual([`merged check WT-12: retarget of ${prUrl} to main failed: Error: gh pr failed: HTTP 422`]);
      later();
      await runner.checkMergedPrs();
      expect(github.retargetPr).toHaveBeenCalledTimes(2);
      expect(lines[1]).toBe(`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`);
    });

    it("end the watch of a PR that merged into a branch whose base PR landed, with the merge time of the PR into prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the watch is done`]);
    });

    it("keep the watch open with no line while the base PR of the branch that the PR merged into is open", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": openPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledTimes(2);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("keep the watch open with one line when the base PR closed without a merge, or the base has no PR", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": closedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      bases(github, {});
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: greg/wt-11 has no PR`,
      ]);
    });

    it("end the watch of a chain of two stacked levels only after the lowest PR merges into prBase", async () => {
      const { fake, runner, github, later } = open([watchRow()]);
      // The branch of WT-12 merged into the branch of WT-11, and WT-11 merged into the branch of WT-10.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T09:30:00.000Z"), "greg/wt-10": openPr(7, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T09:30:00.000Z"), "greg/wt-10": mergedPr(7, "main") });
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged.mock.calls).toEqual([["w1", { prUrl, mergedAt: landedAt }]]);
    });

    it("stop the walk after 5 levels with one line, and leave the watch and the PR as they are", async () => {
      const { fake, runner, github, lines, later } = open([watchRow(), watchRow({ id: "w2", issue: "WT-13", prUrl: baseUrl(20) })]);
      github.prState.mockImplementation(async ({ url }) =>
        url === prUrl ? { state: "MERGED", mergedAt, base: "b1", closedAt: mergedAt } : { state: "OPEN", mergedAt: null, base: "b1", closedAt: null },
      );
      // b1 into b2 into ... into b6, and b6 into main: the PR into main is 6 levels down.
      const prs: Record<string, BranchPr> = { b6: mergedPr(6, "main") };
      for (let n = 1; n <= 5; n++) prs[`b${n}`] = mergedPr(n, `b${n + 1}`);
      bases(github, prs);
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls.map(([input]) => input.branch)).toEqual([
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
        ...["b1", "b2", "b3", "b4", "b5"],
      ]);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into b1, but the watch stays open: the chain of base PRs has more than 5 levels`,
        `merged check WT-13: no retarget of ${baseUrl(20)}: the chain of base PRs has more than 5 levels`,
      ]);
    });

    it("end the watch when the PR into prBase is 5 levels down", async () => {
      const { fake, runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "b1", closedAt: mergedAt });
      const prs: Record<string, BranchPr> = { b5: mergedPr(5, "main") };
      for (let n = 1; n <= 4; n++) prs[`b${n}`] = mergedPr(n, `b${n + 1}`);
      bases(github, prs);
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("stop the walk at a branch that it saw before, with one line, and leave the watch and the PR as they are", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      // The bases of two merged PRs point at each other.
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10"), "greg/wt-10": mergedPr(7, "greg/wt-11") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls.map(([input]) => input.branch)).toEqual(["greg/wt-11", "greg/wt-10", "greg/wt-11", "greg/wt-10"]);
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: no retarget of ${prUrl}: the chain of base PRs comes back to greg/wt-11`]);
    });

    it("end the watch when the PR merged into a branch at the same time as the PR of the branch merged into prBase", async () => {
      const { fake, runner, github } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt: landedAt, base: "greg/wt-11", closedAt: landedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("keep the watch open with one line when the PR merged into a branch after the PR of the branch landed", async () => {
      const { fake, runner, github, lines, later } = open([watchRow()]);
      // The PR of greg/wt-11 merged into main at 10:00, and the PR merged into greg/wt-11 at 11:00.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T11:00:00.000Z", base: "greg/wt-11", closedAt: "2026-10-28T11:00:00.000Z" });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      later();
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: ${prUrl} merged into greg/wt-11 after the PR of greg/wt-11 merged into main, so its code is not on main`,
      ]);
    });

    it("keep the watch open with one line when a base PR merged into its branch after the PR of that branch landed", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      // The PR merged into greg/wt-11 at 9:00. The PR of greg/wt-10 merged into main at 10:00, and then the PR of
      // greg/wt-11 merged into greg/wt-10 at 10:30.
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      bases(github, { "greg/wt-11": mergedPr(8, "greg/wt-10", "2026-10-28T10:30:00.000Z"), "greg/wt-10": mergedPr(7, "main") });
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: ${baseUrl(8)} merged into greg/wt-10 after the PR of greg/wt-10 merged into main, so its code is not on main`,
      ]);
    });

    it("do nothing for a closed PR whose base is not prBase", async () => {
      const { fake, runner, github, lines } = open([watchRow()]);
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "greg/wt-11", closedAt: "2026-10-28T08:00:00.000Z" });
      bases(github, { "greg/wt-11": mergedPr(8, "main") });
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    describe("whose base branch has more than one PR", () => {
      it("end the watch with the merge time of the older merged PR of the branch when a newer PR of the branch is open", async () => {
        const { fake, runner, github } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      });

      it("end the watch with the merge time of the earliest PR of the branch that merged at or after the PR", async () => {
        const { fake, runner, github } = open([watchRow()]);
        // The PR merged into greg/wt-11 at 9:00. PR 7 of greg/wt-11 merged before it, PR 8 at 10:00 and PR 9 at 11:00.
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
        bases(github, {
          "greg/wt-11": [
            mergedPr(9, "main", "2026-10-28T11:00:00.000Z"),
            mergedPr(8, "main"),
            mergedPr(7, "main", "2026-10-28T08:00:00.000Z"),
          ],
        });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
      });

      it("keep the watch open with no line when the PR merged after each merged PR of the branch, and a PR of the branch is open", async () => {
        const { fake, runner, github, lines } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "MERGED", mergedAt: "2026-10-28T11:00:00.000Z", base: "greg/wt-11", closedAt: "2026-10-28T11:00:00.000Z" });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      });

      it("not retarget an open PR, with one line, while a PR of its base branch is open, after an older PR of the branch merged", async () => {
        const { fake, runner, github, lines, later } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        bases(github, { "greg/wt-11": [openPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        later();
        await runner.checkMergedPrs();
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([
          `merged check WT-12: no retarget of ${prUrl}: greg/wt-11 has the open PR ${baseUrl(9)}, so its code can change`,
        ]);
      });

      it("retarget an open PR when a newer PR of its base branch closed without a merge, after an older PR merged", async () => {
        const { runner, github } = open([watchRow()]);
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        bases(github, { "greg/wt-11": [closedPr(9, "main"), mergedPr(8, "main")] });
        await runner.checkMergedPrs();
        expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      });
    });
  });

  // A runner that targets a product repo whose base is develop. The PR of Watch Tower merges into main, the default
  // branch of its repo, and its chain is in its repo (WT-662, ADR 0024).
  describe("of a PR in another repo than the target repo", () => {
    const product = fixedRepos("buzdyk/hapsland");
    const landedAt = "2026-10-28T10:00:00.000Z";
    const baseUrl = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
    // The PR of greg/wt-11 in the repo of Watch Tower. The product repo has a branch with the same name, whose PR
    // merged into develop: a walk in the product repo would land.
    function chain(github: ReturnType<typeof fakeGitHub>, state: "OPEN" | "MERGED" | "CLOSED") {
      github.branchPrs.mockImplementation(async ({ branch, repo }) => {
        if (branch !== "greg/wt-11") return [];
        if (repo !== "buzdyk/watchtower") {
          return [{ url: "https://github.com/buzdyk/hapsland/pull/8", state: "MERGED", mergedAt: landedAt, base: "develop" }];
        }
        if (state === "MERGED") return [{ url: baseUrl(8), state, mergedAt: landedAt, base: "main" }];
        return [{ url: baseUrl(8), state, mergedAt: null, base: "main" }];
      });
    }
    const other = (rows = [watchRow()]) => open(rows, product, "develop");

    it("do nothing for an open PR on the default branch of its repo", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("end the watch of a PR that merged into the default branch of its repo", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "main", closedAt: mergedAt });
      await runner.checkMergedPrs();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
      expect(lines).toEqual([`merged check WT-12: ${prUrl} merged, so the watch is done`]);
    });

    it("end the watch of a stacked PR whose chain lands on the default branch in the repo of the PR, with the time of the landing", async () => {
      const { fake, runner, github } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11", repo: "buzdyk/watchtower" }]]);
      expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt: landedAt });
    });

    it("keep the watch open with one line when the chain does not land in the repo of the PR", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "greg/wt-11", closedAt: mergedAt });
      chain(github, "CLOSED");
      await runner.checkMergedPrs();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `merged check WT-12: ${prUrl} merged into greg/wt-11, but the watch stays open: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`,
      ]);
    });

    it("retarget an open stacked PR to the default branch of its repo, not to prBase, when its chain lands", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.branchPrs).toHaveBeenCalledWith({ cwd: "/repo", branch: "greg/wt-11", repo: "buzdyk/watchtower" });
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "main" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to main`]);
    });

    it("not retarget an open stacked PR, with one line, when its chain does not land in the repo of the PR", async () => {
      const { runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "CLOSED");
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: no retarget of ${prUrl}: the PR of greg/wt-11, ${baseUrl(8)}, closed without a merge`]);
    });

    it("keep the entry of the merge check after the merged check sees the PR open on the default branch of its repo, not on prBase", async () => {
      let at = 0;
      const { fake, runner, github } = setup({ queue: [], now: () => at, mergeMain: "always", repos: product, prBase: "develop" });
      fake.inProgress.list.mockResolvedValue([watchRow()]);
      github.behind.mockResolvedValue(3);
      github.findOpenPr.mockResolvedValue({ url: prUrl, base: "main", createdAt: PR_OPENED_AT });
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
      await runner.queueMerges();
      await runner.checkMergedPrs();
      at += 60_000;
      await runner.queueMerges();
      expect(github.findOpenPr).toHaveBeenCalledTimes(1);
      expect(fake.runs.create).not.toHaveBeenCalled();
    });

    it("do nothing for a closed PR", async () => {
      const { fake, runner, github, lines } = other();
      github.prState.mockResolvedValue({ state: "CLOSED", mergedAt: null, base: "greg/wt-11", closedAt: "2026-10-28T08:00:00.000Z" });
      await runner.checkMergedPrs();
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.branchPrs).not.toHaveBeenCalled();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    });

    it("use prBase and walk the target repo for a PR of the target repo", async () => {
      const target = "https://github.com/buzdyk/hapsland/pull/4";
      const { fake, runner, github, lines } = other([watchRow({ prUrl: target }), watchRow({ id: "w2", issue: "WT-13", prUrl: target })]);
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
      github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "OPEN");
      await runner.checkMergedPrs();
      expect(github.repoInfo).not.toHaveBeenCalled();
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11" }]]);
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: target, base: "develop" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-13: the base PR of ${target} landed, so the runner retargets it to develop`]);
    });

    it("use prBase when the runner cannot read the target repo, or the URL is not a GitHub PR", async () => {
      const url = "https://gitlab.com/buzdyk/watchtower/-/merge_requests/9";
      const unread = open([watchRow()], fixedRepos(null), "develop");
      unread.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
      await unread.runner.checkMergedPrs();
      expect(unread.github.repoInfo).not.toHaveBeenCalled();
      expect(unread.fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl, mergedAt });
      const notGitHub = other([watchRow({ prUrl: url })]);
      notGitHub.github.prState.mockResolvedValue({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
      await notGitHub.runner.checkMergedPrs();
      expect(notGitHub.github.repoInfo).not.toHaveBeenCalled();
      expect(notGitHub.fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl: url, mergedAt });
    });

    // A deleted repo, or a repo that the token cannot read: the base of the PR is not known (WT-691).
    it("not retarget and not end the watch, with one line, when GitHub gives 404 for the repo of the PR", async () => {
      const { fake, runner, github, lines } = other();
      github.repoInfo.mockResolvedValue(null);
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      chain(github, "MERGED");
      await runner.checkMergedPrs();
      expect(github.retargetPr).not.toHaveBeenCalled();
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: Error: gh api gave HTTP 404 for the repo of ${prUrl}`]);
    });

    // The repo of the PR moved: the chain is read in the repo by its current name, and the default branch is the
    // default branch of that repo (WT-691).
    it("walk the chain in the repo by its current name, and retarget to its default branch, when the repo of the PR moved", async () => {
      const { fake, runner, github, lines } = other();
      github.repoInfo.mockResolvedValue({ fullName: "greg/watchtower", gitHubName: "Greg/Watchtower", defaultBranch: "trunk" });
      github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
      github.branchPrs.mockImplementation(async ({ branch, repo }) =>
        branch === "greg/wt-11" && repo === "greg/watchtower"
          ? [{ url: "https://github.com/greg/watchtower/pull/8", state: "MERGED", mergedAt: landedAt, base: "trunk" }]
          : [],
      );
      await runner.checkMergedPrs();
      expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/watchtower" });
      expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11", repo: "greg/watchtower" }]]);
      expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl, base: "trunk" });
      expect(fake.watches.merged).not.toHaveBeenCalled();
      expect(lines).toEqual([`merged check WT-12: the base PR of ${prUrl} landed, so the runner retargets it to trunk`]);
    });

    // The URL has the name of the target repo before a rename: the PR is of the target repo (WT-691).
    describe("whose URL has an old name of the target repo", () => {
      const old = "https://github.com/buzdyk/oldname/pull/4";
      function renamed() {
        const ctx = other([watchRow({ prUrl: old })]);
        ctx.github.repoInfo.mockResolvedValue({ fullName: "buzdyk/hapsland", gitHubName: "buzdyk/hapsland", defaultBranch: "main" });
        return ctx;
      }

      it("not retarget an open PR on prBase when a PR from prBase merged into the default branch", async () => {
        const { fake, runner, github, lines } = renamed();
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
        github.branchPrs.mockImplementation(async ({ branch }) =>
          branch === "develop" ? [{ url: "https://github.com/buzdyk/hapsland/pull/2", state: "MERGED", mergedAt: landedAt, base: "main" }] : [],
        );
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledWith({ cwd: "/repo", repo: "buzdyk/oldname" });
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual([]);
      });

      it("end the watch of a PR that merged into prBase, and walk the chain in root", async () => {
        const { fake, runner, github, later } = renamed();
        github.prState.mockResolvedValueOnce({ state: "MERGED", mergedAt, base: "develop", closedAt: mergedAt });
        await runner.checkMergedPrs();
        expect(fake.watches.merged).toHaveBeenCalledWith("w1", { prUrl: old, mergedAt });
        fake.inProgress.list.mockResolvedValue([watchRow({ id: "w2", prUrl: old })]);
        github.prState.mockResolvedValueOnce({ state: "OPEN", mergedAt: null, base: "greg/wt-11", closedAt: null });
        chain(github, "OPEN");
        later();
        await runner.checkMergedPrs();
        expect(github.branchPrs.mock.calls).toEqual([[{ cwd: "/repo", branch: "greg/wt-11" }]]);
        expect(github.retargetPr).toHaveBeenCalledWith({ cwd: "/repo", url: old, base: "develop" });
      });

      it("not retarget and not end the watch, with one line, when the runner cannot read the current name", async () => {
        const { fake, runner, github, lines, later } = other([watchRow({ prUrl: old })]);
        github.repoInfo.mockRejectedValue(new Error("gh api failed: HTTP 502"));
        github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "develop", closedAt: null });
        await runner.checkMergedPrs();
        later();
        await runner.checkMergedPrs();
        expect(github.repoInfo).toHaveBeenCalledTimes(2);
        expect(github.retargetPr).not.toHaveBeenCalled();
        expect(fake.watches.merged).not.toHaveBeenCalled();
        expect(lines).toEqual(["merged check WT-12: Error: gh api failed: HTTP 502"]);
      });
    });
  });

  it("read the target in a pass with a null target at the start, so that target() gives it to the runner report", async () => {
    const r = fixedRepos(null);
    const { runner } = open([watchRow()], r);
    r.set("buzdyk/watchtower");
    await runner.checkMergedPrs();
    expect(r.read).toHaveBeenCalledTimes(1);
    expect(r.target()).toBe("buzdyk/watchtower");
  });

  it("the poll reads no waiting checks, drops no check and renames no PR URL of a done watch", async () => {
    const { fake, runner, github } = open([], fixedRepos("buzdyk/watchtower"));
    await runner.checkMergedPrs();
    expect(fake.checks.waiting).not.toHaveBeenCalled();
    expect(fake.watches.dropChecks).not.toHaveBeenCalled();
    expect(fake.watches.setPr).not.toHaveBeenCalled();
    expect(github.prState).not.toHaveBeenCalled();
  });
});
