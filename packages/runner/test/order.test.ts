import { ApiRequestError, type IssueBlocker, type Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { DiskPort } from "../src/disk.ts";
import { branchFilesOf, createOrder, lastDevBranch, pickOrder } from "../src/order.ts";
import { createHints } from "../src/hints.ts";
import { fixedSettings } from "../src/config.ts";
import { createRunner } from "../src/runner.ts";
import {
  deferred,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  MAIN_SHA,
  result,
  run,
  RUNNER_ID,
  serveRuns,
  settled,
  TEST_LEASE,
  wakeup,
  type Script,
  memoryBundleFs,
  fakeProcesses,
} from "./fakes.ts";

// The cases of the Contract table in the spec of the dev run order (WT-120). WT-12 is the issue of the run.
// A blocker has a branch when its last dev run has one and origin has that branch.

const done: Script = async function* ({ tools, call }) {
  yield init("sdk-1");
  if (tools.tools.some((t) => t.name === "open_pr")) await call("open_pr", { title: "Store the runs", body: "Adds a table." });
  yield result();
};

const blocker = (key: string, status = "In Progress"): IssueBlocker => ({
  key,
  title: null,
  status,
  closedAt: status === "Done" || status === "Canceled" ? "2026-10-23T09:00:00.000Z" : null,
});
const branchOf = (key: string) => `greg/${key.toLowerCase()}-work`;

// blockers: the blockers of WT-12 in the API copy. inLinear: its blockers in Linear, by default the same.
// branches: the blockers whose last dev run has a branch. remote: the branches of origin, by default the branch of
// each blocker in branches. syncedAt: the time of the last sync, by default after the time of each run.
const AFTER_THE_HOLD = "2026-10-23T11:00:00.000Z";
const BEFORE_THE_HOLD = "2026-10-23T09:00:00.000Z";

function setup({
  queue = [run({ kind: "dev" })],
  blockers = [] as IssueBlocker[],
  inLinear,
  branches = [] as string[],
  remote,
  earlier = [] as Run[],
  blockerRuns = {} as Record<string, Run[]>,
  syncedAt = AFTER_THE_HOLD as string | null,
  maxRuns,
  disk,
}: {
  queue?: Run[];
  blockers?: IssueBlocker[];
  inLinear?: IssueBlocker[];
  branches?: string[];
  remote?: string[];
  earlier?: Run[];
  // The dev runs of a blocker, newest first, in place of the done run of branches.
  blockerRuns?: Record<string, Run[]>;
  syncedAt?: string | null;
  maxRuns?: number;
  disk?: DiskPort;
} = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const state = { blockers, queued: [] as Run[], earlier, blockerRuns };
  fake.issues.syncStatus.mockImplementation(async () => ({ lastSyncAt: syncedAt }));
  fake.issues.get.mockImplementation(async (key: string) => ({
    ...(await fakeClient().fake.issues.get(key)),
    blockers: key === "WT-12" ? state.blockers : [],
  }));
  fake.runs.list.mockImplementation(async (params: { issue?: string; status?: string } = {}) => {
    if (params.status === "queued") return state.queued;
    if (params.issue === "WT-12") return state.earlier;
    if (params.issue && state.blockerRuns[params.issue]) return state.blockerRuns[params.issue]!;
    if (params.issue && branches.includes(params.issue)) {
      return [run({ id: `dev-${params.issue}`, issue: params.issue, kind: "dev", status: "done", branch: branchOf(params.issue) })];
    }
    return [];
  });
  const github = fakeGitHub();
  github.remoteBranches.mockResolvedValue(remote ?? ["main", ...branches.map(branchOf)]);
  const worktrees = fakeWorktrees();
  const linear = fakeLinear(issue());
  linear.blockers.mockImplementation(async (key: string) =>
    key === "WT-12" ? (inLinear ?? state.blockers).map(({ title: _title, ...b }) => b) : [],
  );
  const q = fakeQuery(done);
  const runner = createRunner({
    processes: fakeProcesses(),
    team: "WT",
    bundleFs: memoryBundleFs(),
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github,
    worktrees,
    settings: fixedSettings("WT", { maxRuns }),
    ...(disk ? { disk } : {}),
  });
  const order = createOrder({ client, team: "WT", linear, github, root: "/repo" });
  return { fake, client, github, linear, worktrees, runner, order, calls: q.calls, state };
}

async function claimOnce(runner: ReturnType<typeof createRunner>) {
  await runner.claim();
  await runner.idle();
}

describe("pickOrder", () => {
  it("gives the default base with no blocker that has a branch on origin", () => {
    expect(pickOrder([], new Set())).toEqual({ base: null, heldBy: [] });
    expect(pickOrder([{ key: "WT-7", branch: null }], new Set(["main"]))).toEqual({ base: null, heldBy: [] });
    // A branch that origin does not have is no base.
    expect(pickOrder([{ key: "WT-7", branch: "b7" }], new Set(["main"]))).toEqual({ base: null, heldBy: [] });
  });

  it("stacks on the branch of the one blocker with a branch, and holds on two or more", () => {
    const remote = new Set(["b7", "b8"]);
    expect(pickOrder([{ key: "WT-7", branch: "b7" }, { key: "WT-9", branch: null }], remote)).toEqual({ base: "b7", heldBy: [] });
    expect(pickOrder([{ key: "WT-7", branch: "b7" }, { key: "WT-8", branch: "b8" }], remote)).toEqual({ base: null, heldBy: ["WT-7", "WT-8"] });
  });

  it("holds on a blocker with an active dev run and no branch on origin, and names it", () => {
    const remote = new Set(["b7"]);
    expect(pickOrder([{ key: "WT-8", branch: null, active: true }], remote)).toEqual({ base: null, heldBy: ["WT-8"] });
    expect(pickOrder([{ key: "WT-8", branch: "b8", active: true }], remote)).toEqual({ base: null, heldBy: ["WT-8"] });
    expect(pickOrder([{ key: "WT-7", branch: "b7" }, { key: "WT-8", branch: null, active: true }], remote)).toEqual({
      base: null,
      heldBy: ["WT-8"],
    });
    // Its branch on origin: the run stacks on it.
    expect(pickOrder([{ key: "WT-7", branch: "b7", active: true }], remote)).toEqual({ base: "b7", heldBy: [] });
  });

  it("names the active blocker and the two blockers with a branch together", () => {
    const blockers = [
      { key: "WT-7", branch: "b7" },
      { key: "WT-8", branch: "b8" },
      { key: "WT-9", branch: null, active: true },
    ];
    expect(pickOrder(blockers, new Set(["b7", "b8"]))).toEqual({ base: null, heldBy: ["WT-7", "WT-8", "WT-9"] });
  });

  it("names the blockers by team, then by number, as the copy in the API does", () => {
    const remote = new Set(["b7", "b8", "b10"]);
    const blockers = [
      { key: "WT-10", branch: "b10" },
      { key: "WT-8", branch: "b8" },
      { key: "WT-7", branch: "b7" },
    ];
    expect(pickOrder(blockers, remote).heldBy).toEqual(["WT-7", "WT-8", "WT-10"]);
  });
});

describe("lastDevBranch", () => {
  it("gives the branch of the newest dev run with a branch, and skips the other kinds", () => {
    const runs = [
      run({ id: "h", kind: "handoff", branch: "other" }),
      run({ id: "d2", kind: "dev", branch: null }),
      run({ id: "d1", kind: "dev", branch: "b1" }),
    ];
    expect(lastDevBranch(runs)).toBe("b1");
    // A run from before the kind was stored is a dev run when it has a branch.
    expect(lastDevBranch([run({ id: "old", kind: null, branch: "b0" }), ...runs])).toBe("b0");
    expect(lastDevBranch([run({ kind: "scoping" })])).toBeNull();
  });
});

describe("the order of a dev run", () => {
  it("no open blocker: the worktree starts off origin/main", async () => {
    const { runner, worktrees, github } = setup();
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(github.remoteBranches).not.toHaveBeenCalled();
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("main");
  });

  it("every blocker is Done or Canceled: the worktree starts off origin/main", async () => {
    const { runner, worktrees } = setup({ blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Canceled")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
  });

  it.each([
    ["with no PR yet", null],
    ["with a PR", "https://github.com/buzdyk/watchtower/pull/7"],
  ])("one open blocker with a branch, %s: the run is stacked on its branch, and its PR goes into it", async (_name, prUrl) => {
    const { fake, runner, worktrees, github } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    if (prUrl) {
      const dev = run({ id: "dev-WT-7", issue: "WT-7", kind: "dev", status: "done", branch: branchOf("WT-7"), prUrl });
      fake.runs.list.mockImplementation(async (params: { issue?: string } = {}) => (params.issue === "WT-7" ? [dev] : []));
    }
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(github.ahead.mock.calls[0]![0].base).toBe("greg/wt-7-work");
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("the claim of a queued dev run with a worktree keeps its base", async () => {
    // A restart cut the stacked run before its agent started, and the run went back to the queue with its worktree
    // (WT-869). The claim keeps the base of the run: the PR of a later turn goes into the branch of the blocker.
    const queued = run({
      issue: "WT-12",
      kind: "dev",
      worktree: "/repo/.worktrees/wt-12",
      branch: "greg/wt-12-store-the-runs",
      base: "greg/wt-7-work",
    });
    const { fake, runner, worktrees, github } = setup({ queue: [queued], remote: ["main", "greg/wt-7-work"] });
    await claimOnce(runner);
    const updates = fake.runs.update.mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(updates.some((u) => "base" in u && u.base === null)).toBe(false);
    expect(updates).toContainEqual(expect.objectContaining({ branch: "greg/wt-12-store-the-runs", base: "greg/wt-7-work" }));
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("the claim of a queued dev run with a worktree whose base is gone from origin goes to the default base", async () => {
    // The blocker WT-7 merged during the restart, and origin deleted its branch (WT-869). The claim stores no base,
    // and the PR goes into the default base, not into a branch that origin does not have.
    const queued = run({
      issue: "WT-12",
      kind: "dev",
      worktree: "/repo/.worktrees/wt-12",
      branch: "greg/wt-12-store-the-runs",
      base: "greg/wt-7-work",
    });
    const { fake, runner, worktrees, github } = setup({ queue: [queued], remote: ["main"] });
    await claimOnce(runner);
    const updates = fake.runs.update.mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(updates).toContainEqual(expect.objectContaining({ branch: "greg/wt-12-store-the-runs", base: null }));
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("main");
  });

  // The first claim stored the branch and the base of the run, and make worktree made the branch. A restart then
  // cut the run before startRun stored its worktree, and the run went back to the queue (WT-869).
  const requeued = (over: Partial<Run> = {}) =>
    run({
      issue: "WT-12",
      kind: "dev",
      status: "queued",
      claimedAt: null,
      worktree: null,
      branch: "greg/wt-12-store-the-runs",
      base: "greg/wt-7-work",
      ...over,
    });

  it("the claim of a queued dev run whose branch the first claim made keeps its base after its blocker closed", async () => {
    // The blocker WT-7 went Done during the restart, and origin still has its branch. The branch of WT-12 is off
    // greg/wt-7-work.
    const { fake, runner, worktrees, github } = setup({
      queue: [{ ...requeued(), status: "running" }],
      blockers: [blocker("WT-7", "Done")],
      branches: ["WT-7"],
    });
    await claimOnce(runner);
    const updates = fake.runs.update.mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(updates).toContainEqual(expect.objectContaining({ branch: "greg/wt-12-store-the-runs", base: "greg/wt-7-work" }));
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("the check of the queue does not hold a queued dev run whose branch the first claim made", async () => {
    // The open blocker WT-8 has an active dev run with no branch on origin. It holds a run with no branch of its own.
    const hold = (branchMade: boolean) => {
      const t = setup({
        queue: [],
        blockers: [blocker("WT-8")],
        blockerRuns: { "WT-8": [run({ id: "dev-WT-8", issue: "WT-8", kind: "dev", status: "running", branch: branchOf("WT-8") })] },
        remote: ["main", "greg/wt-7-work"],
      });
      t.github.head.mockImplementation(async ({ ref }) => (ref.startsWith("refs/heads/") && !branchMade ? null : "abc123"));
      t.state.queued = [requeued()];
      return t;
    };
    const made = hold(true);
    await claimOnce(made.runner);
    expect(made.fake.runs.update).not.toHaveBeenCalled();

    // make worktree did not make the branch before the restart: the blockers give the order, and WT-8 holds the run.
    const notMade = hold(false);
    await claimOnce(notMade.runner);
    expect(notMade.fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-8"], heldByPaths: [] }]]);
  });

  it("one open blocker with no branch: the worktree starts off origin/main, and the run is not held", async () => {
    const { fake, runner, worktrees } = setup({ blockers: [blocker("WT-7")] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(fake.runs.update.mock.calls.some(([, input]) => (input as { heldBy?: string[] }).heldBy)).toBe(false);
  });

  it("one open blocker whose branch origin does not have: the worktree starts off origin/main", async () => {
    const { runner, worktrees } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"], remote: ["main"] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
  });

  it("two open blockers with a branch: the check of the queue holds the run, and heldBy names them", async () => {
    const queued = run({ kind: "dev", status: "queued", claimedAt: null });
    const { fake, runner, worktrees, state } = setup({
      queue: [],
      blockers: [blocker("WT-7"), blocker("WT-8"), blocker("WT-9")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [queued];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();

    // The next poll writes no change for a run that waits for the same blockers.
    state.queued = [{ ...queued, heldBy: ["WT-7", "WT-8"], heldByPaths: [] }];
    await claimOnce(runner);
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
  });

  it("two open blockers with a branch at the claim: the run goes back to the queue with heldBy", async () => {
    const { fake, runner, worktrees, calls } = setup({ blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("a held run whose blockers close but one: the check frees it, and the claim stacks it on the branch left", async () => {
    const held = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"], heldByPaths: [] });
    const { fake, runner, worktrees, state } = setup({
      queue: [{ ...held, status: "running", heldBy: [], heldByPaths: [] }],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [held];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [], heldByPaths: [] }]);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-8-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
  });

  it("a held run whose blockers all close: the claim starts it off origin/main", async () => {
    const held = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"], heldByPaths: [] });
    const { fake, runner, worktrees, state } = setup({
      queue: [{ ...held, status: "running", heldBy: [], heldByPaths: [] }],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Canceled")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [held];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [], heldByPaths: [] }]);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
  });

  // WT-72: a blocker whose dev run is active and has no branch on origin yet holds the run.
  const devRun = (key: string, status: Run["status"], branch: string | null = null) =>
    run({ id: `dev-${key}`, issue: key, kind: "dev", status, branch });

  it("a queued run whose open blocker has an active dev run and no branch on origin: held, heldBy names the blocker", async () => {
    for (const status of ["queued", "running", "waiting", "interrupted"] as const) {
      const queued = run({ kind: "dev", status: "queued", claimedAt: null });
      const { fake, runner, worktrees, state } = setup({
        queue: [],
        blockers: [blocker("WT-7", "Todo")],
        // The running dev run wrote its branch before make worktree, and has not pushed it.
        blockerRuns: { "WT-7": [devRun("WT-7", status, status === "queued" ? null : branchOf("WT-7"))] },
        remote: ["main"],
      });
      state.queued = [queued];
      await claimOnce(runner);
      expect(fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-7"], heldByPaths: [] }]]);
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    }
  });

  it("a claim of a run whose open blocker has an active dev run and no branch on origin puts it back in the queue", async () => {
    const { fake, runner, worktrees, calls } = setup({
      blockers: [blocker("WT-7")],
      blockerRuns: { "WT-7": [devRun("WT-7", "running", branchOf("WT-7"))] },
      remote: ["main"],
    });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7"], heldByPaths: [] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("the branch of the active blocker comes on origin: the check frees the run, and the claim stacks it on that branch", async () => {
    const held = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7"], heldByPaths: [] });
    const { fake, runner, worktrees, state } = setup({
      queue: [{ ...held, status: "running", heldBy: [], heldByPaths: [] }],
      blockers: [blocker("WT-7")],
      blockerRuns: { "WT-7": [devRun("WT-7", "running", branchOf("WT-7"))] },
      remote: ["main", branchOf("WT-7")],
    });
    state.queued = [held];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [], heldByPaths: [] }]);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
  });

  it("the dev run of the blocker ends with no branch on origin: the check frees the run, and it starts off origin/main", async () => {
    for (const status of ["done", "failed"] as const) {
      const held = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7"], heldByPaths: [] });
      const { fake, runner, worktrees, state } = setup({
        queue: [{ ...held, status: "running", heldBy: [], heldByPaths: [] }],
        blockers: [blocker("WT-7")],
        blockerRuns: { "WT-7": [devRun("WT-7", status, branchOf("WT-7"))] },
        remote: ["main"],
      });
      state.queued = [held];
      await claimOnce(runner);
      expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [], heldByPaths: [] }]);
      expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    }
  });

  it("an active run of another kind on the blocker, or an active dev run of a blocker in the other team, holds no run", async () => {
    const other = setup({
      blockers: [blocker("WT-7")],
      blockerRuns: { "WT-7": [run({ id: "s7", issue: "WT-7", kind: "scoping", status: "running" })] },
    });
    expect(await other.order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
    const team = setup({ blockers: [blocker("NS-7")], blockerRuns: { "NS-7": [devRun("NS-7", "running")] } });
    expect(await team.order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
  });

  it("a held run stays held on its active blocker until a sync after the hold, and after it while the blocker is active", async () => {
    // The hold is between the two syncs.
    const at = "2026-10-23T10:00:00.000Z";
    const held = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7"], updatedAt: at });
    const active = { queue: [], blockers: [blocker("WT-7")], blockerRuns: { "WT-7": [devRun("WT-7", "running")] } };
    const before = setup({ ...active, syncedAt: BEFORE_THE_HOLD });
    expect(await before.order.check()(held)).toEqual({ base: null, heldBy: ["WT-7"], heldByPaths: [] });
    // A sync after the hold: the copy shows the blocker, and its active dev run still holds the run.
    const after = setup({ ...active, syncedAt: AFTER_THE_HOLD });
    expect(await after.order.check()(held)).toEqual({ base: null, heldBy: ["WT-7"], heldByPaths: [] });
  });

  it("a blocker in the other team (NS) is no base and does not hold the run", async () => {
    const { runner, worktrees, order } = setup({ blockers: [blocker("NS-7"), blocker("NS-8")], branches: ["NS-7", "NS-8"] });
    expect(await order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
    const mixed = setup({ blockers: [blocker("NS-7"), blocker("WT-8")], branches: ["NS-7", "WT-8"] });
    expect(await mixed.order.of(run({ kind: "dev" }))).toEqual({ base: "greg/wt-8-work", heldBy: [], heldByPaths: [] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
  });

  it.each(["scoping", "chat"] as const)("a %s run of a blocked issue is not held and runs in the primary checkout", async (kind) => {
    const blocked = { blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] };
    const { fake, runner, worktrees, calls, state, order } = setup({ queue: [run({ kind })], ...blocked });
    state.queued = [run({ id: "run2", kind, status: "queued" })];
    expect(await order.of(run({ kind }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.runs.update.mock.calls.some(([, input]) => (input as { heldBy?: string[] }).heldBy)).toBe(false);
  });

  it("a dev run that has a worktree keeps its worktree and its base", async () => {
    const blocked = { blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] };
    const { order, fake } = setup(blocked);
    expect(await order.of(run({ kind: "dev", worktree: "/repo/.worktrees/wt-12", branch: "b" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
    expect(fake.issues.get).not.toHaveBeenCalled();

    // A new dev run of an issue whose earlier dev run made the branch: the worktree keeps the branch and its base.
    const again = setup({ ...blocked, earlier: [run({ id: "run0", kind: "dev", status: "failed", branch: "greg/wt-12-store-the-runs" })] });
    await claimOnce(again.runner);
    expect(again.worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
  });

  it("a stacked run keeps its base in the API: the claim sets it on the run", async () => {
    const { fake, runner } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls.slice(0, 2)).toEqual([
      ["run1", { branch: "greg/wt-12-store-the-runs", base: "greg/wt-7-work" }],
      ["run1", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12", base: "greg/wt-7-work" }],
    ]);
  });

  it("a stacked run whose worktree was made again from origin opens its PR into the branch of the blocker", async () => {
    // A resume: the local branch was pruned, and make worktree made it again from origin/<branch>. The base comes
    // from the run in the API, not from the worktree.
    const { fake, runner, github, worktrees } = setup({ queue: [], remote: ["main", "greg/wt-7-work"] });
    const stacked = run({
      kind: "dev",
      status: "waiting",
      sdkSessionId: "sdk-1",
      branch: "greg/wt-12-store-the-runs",
      worktree: "/repo/.worktrees/wt-12",
      base: "greg/wt-7-work",
    });
    fake.runs.get.mockResolvedValue(stacked);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
    expect(github.ahead.mock.calls[0]![0].base).toBe("greg/wt-7-work");

    // A new dev run of the issue: the earlier stacked run made the branch. The new run takes its base, and make
    // gets it, so a branch that is gone from origin too starts again off the branch of the blocker.
    const again = setup({
      blockers: [blocker("WT-7"), blocker("WT-8")],
      branches: ["WT-7", "WT-8"],
      earlier: [{ ...stacked, id: "run0", status: "failed" }],
    });
    await claimOnce(again.runner);
    expect(again.worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(again.fake.runs.update.mock.calls[0]![1]).toMatchObject({ base: "greg/wt-7-work" });
    expect(again.github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("an issue that the sync did not store has no blockers in the check of the queue", async () => {
    const { fake, order, linear } = setup();
    fake.issues.get.mockRejectedValueOnce(new ApiRequestError(404, { error: "issue not found" }));
    expect(await order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
    expect(linear.blockers).not.toHaveBeenCalled();
  });

  it("a run whose issue is not in the copy, but whose blocker in Linear has a branch, is stacked at the claim", async () => {
    const { fake, runner, worktrees, linear, github } = setup({ inLinear: [blocker("WT-7")], branches: ["WT-7"] });
    fake.issues.get.mockRejectedValue(new ApiRequestError(404, { error: "issue not found" }));
    await claimOnce(runner);
    expect(linear.blockers).toHaveBeenCalledWith("WT-12");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("a copy that is one sync old: the claim holds the run on the blockers that Linear has now", async () => {
    const { fake, runner, worktrees } = setup({ blockers: [], inLinear: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("a claim that cannot read Linear fails the run, and does not start it off origin/main", async () => {
    const { fake, runner, worktrees, linear } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    linear.blockers.mockRejectedValueOnce(new Error("Linear could not get the blockers of WT-12: timeout"));
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "failed", error: "Linear could not get the blockers of WT-12: timeout", runner: RUNNER_ID }],
    ]);
  });

  it("a check of the queue that fails leaves the run as it is, and the claim goes on", async () => {
    const { fake, runner, state } = setup({ queue: [], blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    state.queued = [run({ kind: "dev", status: "queued" })];
    fake.issues.get.mockRejectedValueOnce(new Error("HTTP 500"));
    await claimOnce(runner);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(fake.runs.claim).toHaveBeenCalled();
  });

  // A stacked run whose resume opens its PR, in the worktree of WT-12, with the base greg/wt-7-work.
  const stackedRun = (over: Partial<Run> = {}) =>
    run({
      kind: "dev",
      status: "waiting",
      sdkSessionId: "sdk-1",
      branch: "greg/wt-12-store-the-runs",
      worktree: "/repo/.worktrees/wt-12",
      base: "greg/wt-7-work",
      ...over,
    });

  it("a stacked run opens its PR into main when origin does not have the branch of the blocker", async () => {
    // A fetch does not prune: the fetched refs can still have origin/greg/wt-7-work.
    const { fake, runner, github } = setup({ queue: [], remote: ["main"] });
    fake.runs.get.mockResolvedValue(stackedRun());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(github.remoteBranches).toHaveBeenCalled();
    expect(github.ahead.mock.calls[0]![0].base).toBe("main");
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("main");
  });

  it("a new dev run after a stacked run whose blocker is Done and whose branch is gone starts off origin/main", async () => {
    const { runner, worktrees, github, fake } = setup({
      blockers: [blocker("WT-7", "Done")],
      branches: ["WT-7"],
      remote: ["main"],
      earlier: [stackedRun({ id: "run0", status: "failed" })],
    });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", runId: expect.any(String), branch: "greg/wt-12-store-the-runs", fetched: true, signal: expect.any(AbortSignal), onStep: expect.any(Function) });
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { branch: "greg/wt-12-store-the-runs", base: null }]);
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("main");
  });

  it("a run that fails after make worktree keeps its base, and the next dev run of the issue takes it", async () => {
    const { fake, runner, linear } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    linear.setStatus.mockRejectedValueOnce(new Error("Linear: timeout"));
    await claimOnce(runner);
    const failed = Object.assign(run({ kind: "dev" }), ...fake.runs.update.mock.calls.map(([, input]) => input)) as Run;
    expect(failed).toMatchObject({ status: "failed", branch: "greg/wt-12-store-the-runs", base: "greg/wt-7-work", worktree: null });

    // The blocker WT-7 is Done, and origin still has its branch. The branch of WT-12 is off greg/wt-7-work, so its
    // PR goes there.
    const again = setup({
      blockers: [blocker("WT-7", "Done")],
      branches: ["WT-7"],
      earlier: [{ ...failed, id: "run0" }],
    });
    await claimOnce(again.runner);
    expect(again.github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("an earlier run whose make worktree failed before it made the branch: the blockers give the order again", async () => {
    // run0 kept its branch and the base greg/wt-7-work, and then make worktree failed. Now WT-7 and WT-8 are open.
    const earlier = [stackedRun({ id: "run0", status: "failed", worktree: null })];
    const local = (t: ReturnType<typeof setup>, has: boolean) =>
      t.github.head.mockImplementation(async ({ ref }) => (ref.startsWith("refs/heads/") && !has ? null : "abc123"));

    const gone = setup({ blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"], earlier });
    local(gone, false);
    await claimOnce(gone.runner);
    expect(gone.fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
    expect(gone.github.head).toHaveBeenCalledWith({ cwd: "/repo", ref: "refs/heads/greg/wt-12-store-the-runs" });
    expect(gone.worktrees.ensureWorktree).not.toHaveBeenCalled();

    // The branch is on origin, and not in the checkout: the run takes the base of run0.
    const onOrigin = setup({
      blockers: [blocker("WT-7"), blocker("WT-8")],
      branches: ["WT-7", "WT-8"],
      remote: ["main", "greg/wt-7-work", "greg/wt-8-work", "greg/wt-12-store-the-runs"],
      earlier,
    });
    local(onOrigin, false);
    await claimOnce(onOrigin.runner);
    expect(onOrigin.worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });

    // The checkout has the branch: the run takes the base of run0.
    const inCheckout = setup({ blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"], earlier });
    local(inCheckout, true);
    await claimOnce(inCheckout.runner);
    expect(inCheckout.worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      runId: expect.any(String),
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
      fetched: true,
      signal: expect.any(AbortSignal),
      onStep: expect.any(Function),
    });
  });

  describe("a held run with a copy that does not show its blockers", () => {
    // In Linear, WT-7 and WT-8 hold WT-12. The copy has no blockers for it. The fake API claims the run
    // only when it is not held, as the API does.
    function held({ syncedAt, notStored = false }: { syncedAt: string; notStored?: boolean }) {
      const queued = run({ kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"], heldByPaths: [] });
      const t = setup({ queue: [], blockers: [], inLinear: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"], syncedAt });
      t.state.queued = [queued];
      if (notStored) t.fake.issues.get.mockRejectedValue(new ApiRequestError(404, { error: "issue not found" }));
      t.fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
        t.state.queued = t.state.queued.map((r) => (r.id === id ? { ...r, ...(input as Partial<Run>) } : r));
        return run({ id, ...(input as Partial<Run>) });
      });
      t.fake.runs.claim.mockImplementation(async () => {
        const free = t.state.queued.find((r) => r.heldBy.length === 0);
        if (!free) return null;
        t.state.queued = t.state.queued.filter((r) => r !== free);
        return { ...free, status: "running" };
      });
      return t;
    }
    const freed = (fake: ReturnType<typeof fakeClient>["fake"]) =>
      fake.runs.update.mock.calls.filter(([, input]) => (input as { heldBy?: string[] }).heldBy?.length === 0);

    it("a sync that is older than the hold: the check does not free the run, and the claim does not read Linear", async () => {
      const { fake, runner, linear, worktrees } = held({ syncedAt: BEFORE_THE_HOLD });
      await claimOnce(runner);
      await claimOnce(runner);
      expect(freed(fake)).toEqual([]);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(linear.blockers).not.toHaveBeenCalled();
      expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    });

    it("a copy that does not have the issue: the check does not free the run", async () => {
      const { fake, runner, linear } = held({ syncedAt: AFTER_THE_HOLD, notStored: true });
      await claimOnce(runner);
      await claimOnce(runner);
      expect(fake.runs.update).not.toHaveBeenCalled();
      expect(linear.blockers).not.toHaveBeenCalled();
    });

    it("a sync that is newer than the hold: the check frees the run", async () => {
      const { fake, runner } = held({ syncedAt: AFTER_THE_HOLD });
      await claimOnce(runner);
      expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [], heldByPaths: [] }]);
    });
  });

  it("the check of the queue runs also when the runner has maxRuns runs in progress", async () => {
    let release = () => {};
    const { fake, runner, worktrees, state } = setup({
      queue: [run({ id: "busy", kind: "dev" })],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Done")],
      branches: ["WT-7", "WT-8"],
      maxRuns: 1,
    });
    worktrees.ensureWorktree.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve("/repo/.worktrees/wt-12"))));
    await runner.claim();
    state.queued = [run({ id: "held", kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"], heldByPaths: [] })];
    await runner.claim();
    expect(fake.runs.update.mock.calls).toContainEqual(["held", { heldBy: [], heldByPaths: [] }]);
    release();
    await runner.idle();
  });

  it("the check of the queue runs also when a low disk holds the claim", async () => {
    const disk: DiskPort = { minFree: 10, check: async () => [{ path: "/", free: 1, size: 100, error: null }] };
    const { fake, runner, worktrees, state } = setup({
      queue: [],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Done")],
      branches: ["WT-7", "WT-8"],
      disk,
    });
    state.queued = [run({ id: "held", kind: "dev", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"], heldByPaths: [] })];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["held", { heldBy: [], heldByPaths: [] }]]);
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("one check of the queue reads the branches of origin once", async () => {
    const { github, runner, state } = setup({ queue: [], blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    const heldBy = ["WT-7", "WT-8"];
    state.queued = [
      run({ id: "q1", kind: "dev", status: "queued", claimedAt: null, heldBy }),
      run({ id: "q2", kind: "dev", status: "queued", claimedAt: null, heldBy }),
    ];
    await claimOnce(runner);
    expect(github.remoteBranches).toHaveBeenCalledTimes(1);
    await claimOnce(runner);
    expect(github.remoteBranches).toHaveBeenCalledTimes(2);
  });

  it("the branch files of a stacked branch start from the base of its dev run, or from main when origin lost it", async () => {
    const files = vi.fn(async (_worktree: string | null, _base: string) => ["a.ts"]);
    const { order, state } = setup({ remote: ["main", "greg/wt-7-work"] });
    state.earlier = [stackedRun({ status: "done" })];
    await branchFilesOf(files, order, "main")("/repo/.worktrees/wt-12", "WT-12");
    expect(files).toHaveBeenLastCalledWith("/repo/.worktrees/wt-12", "origin/greg/wt-7-work");

    const gone = setup({ remote: ["main"] });
    gone.state.earlier = [stackedRun({ status: "done" })];
    await branchFilesOf(files, gone.order, "main")("/repo/.worktrees/wt-12", "WT-12");
    expect(files).toHaveBeenLastCalledWith("/repo/.worktrees/wt-12", "origin/main");

    // An extraction on a watch with no issue.
    await branchFilesOf(files, order, "main")("/repo/.worktrees/wt-12", null);
    expect(files).toHaveBeenLastCalledWith("/repo/.worktrees/wt-12", "origin/main");
  });

  it("the branch files are from main when the runner cannot read the base of the issue, and the extraction gets a hint", async () => {
    const probabilities = { file: 0.05, drop: 0.02, fix: 0.91, scope: 0.01, dev: 0.01 };
    const hinted = async (t: ReturnType<typeof setup>) => {
      const files = vi.fn(async (_worktree: string | null, _base: string) => ["a.ts"]);
      t.fake.extractions.pendingHints.mockResolvedValue([
        {
          extractionId: "e1",
          issue: { key: "WT-12", title: "Store the runs", description: "" },
          title: "Fix the comment",
          body: "",
          team: "WT",
          dialog: [],
          worktree: "/repo/.worktrees/wt-12",
        },
      ]);
      const jev = { injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(), extraction: vi.fn(async () => ({ model: "jev-latest@1.14.0", probabilities })) };
      await createHints({ client: t.client, jev, branchFiles: branchFilesOf(files, t.order, "main"), log: () => {} }).hint();
      expect(files.mock.calls).toEqual([["/repo/.worktrees/wt-12", "origin/main"]]);
      expect(t.fake.extractions.addHint).toHaveBeenCalledTimes(1);
    };

    // The list of the runs of the issue fails.
    const runs = setup();
    runs.fake.runs.list.mockRejectedValue(new Error("API: 503"));
    await hinted(runs);

    // The read of the branches of origin fails.
    const remote = setup();
    remote.state.earlier = [stackedRun({ status: "done" })];
    remote.github.remoteBranches.mockRejectedValue(new Error("git ls-remote: timeout"));
    await hinted(remote);
  });
});

// The check of the queue on the signal of the claim (WT-1160). After the abort, it starts no read, and it rejects at
// once with the reason of the signal. A read in flight ends in the background, and the check makes no call after it.
describe("an abort of the check of the queue", () => {
  const STOP = new Error("the stop");
  const own = "greg/wt-12-own";
  const queued = (over: Partial<Run> = {}) => run({ kind: "dev", status: "queued", claimedAt: null, ...over });
  const calls = (t: ReturnType<typeof setup>) =>
    t.fake.runs.list.mock.calls.length +
    t.fake.issues.get.mock.calls.length +
    t.fake.issues.syncStatus.mock.calls.length +
    t.github.head.mock.calls.length +
    t.github.remoteBranches.mock.calls.length +
    t.fake.inProgress.list.mock.calls.length +
    t.github.branchFiles.mock.calls.length;

  it("starts no read on a signal that aborted before the check, and rejects with the reason", async () => {
    const t = setup({ queue: [], blockers: [blocker("WT-7")], branches: ["WT-7"] });
    const abort = new AbortController();
    abort.abort(STOP);
    await expect(t.order.check(abort.signal)(queued({ branch: own }))).rejects.toBe(STOP);
    expect(calls(t)).toBe(0);
  });

  // The read that hangs until gate resolves, and the run whose check makes it: each await of the check that another
  // read follows.
  const earlierBranch = "greg/wt-12-earlier";
  const earlier = () => [run({ id: "run-old", kind: "dev", status: "done", branch: earlierBranch })];
  const refIs = (branch: string) => ({ ref }: { ref: string }) => ref === `refs/heads/${branch}`;
  it.each<[string, Partial<Run>, (t: ReturnType<typeof setup>, gate: Promise<void>) => () => void]>([
    ["git head of the branch of the run", { branch: own }, (t, gate) => {
      t.github.head.mockImplementation(() => gate.then(() => null));
      return () => expect(t.github.head).toHaveBeenCalled();
    }],
    ["the remote branches for the branch of the run", { branch: own }, (t, gate) => {
      t.github.head.mockResolvedValue(null);
      t.github.remoteBranches.mockImplementation(() => gate.then(() => [own]));
      return () => expect(t.github.remoteBranches).toHaveBeenCalled();
    }],
    ["the API read of the earlier runs of the issue", {}, (t, gate) => {
      t.fake.runs.list.mockImplementation(() => gate.then(() => []));
      return () => expect(t.fake.runs.list).toHaveBeenCalled();
    }],
    ["git head of the branch of the earlier run", {}, (t, gate) => {
      t.state.earlier = earlier();
      t.github.head.mockImplementation(async (input) => (refIs(earlierBranch)(input) ? gate.then(() => null) : MAIN_SHA));
      return () => expect(t.github.head).toHaveBeenCalledWith(expect.objectContaining({ ref: `refs/heads/${earlierBranch}` }));
    }],
    ["the remote branches for the branch of the earlier run", {}, (t, gate) => {
      t.state.earlier = earlier();
      t.github.head.mockResolvedValue(null);
      t.github.remoteBranches.mockImplementation(() => gate.then(() => [earlierBranch]));
      return () => expect(t.github.remoteBranches).toHaveBeenCalled();
    }],
    ["the time of the last sync for a held run", { heldBy: ["WT-9"], updatedAt: BEFORE_THE_HOLD }, (t, gate) => {
      t.fake.issues.syncStatus.mockImplementation(() => gate.then(() => ({ lastSyncAt: AFTER_THE_HOLD })));
      return () => expect(t.fake.issues.syncStatus).toHaveBeenCalled();
    }],
    ["the API copy of the issue", {}, (t, gate) => {
      const get = t.fake.issues.get.getMockImplementation()!;
      t.fake.issues.get.mockImplementation((key: string) => gate.then(() => get(key)));
      return () => expect(t.fake.issues.get).toHaveBeenCalledWith("WT-12");
    }],
    ["the API read of the runs of an open blocker", {}, (t, gate) => {
      const list = t.fake.runs.list.getMockImplementation()!;
      t.fake.runs.list.mockImplementation((params: { issue?: string; status?: string } = {}) =>
        params.issue === "WT-7" ? gate.then(() => list(params)) : list(params));
      return () => expect(t.fake.runs.list).toHaveBeenCalledWith(expect.objectContaining({ issue: "WT-7" }));
    }],
  ])("rejects at once with the reason when the signal aborts during %s, and makes no call after the read", async (_read, over, hang) => {
    const t = setup({ queue: [], blockers: [blocker("WT-7")], branches: ["WT-7"] });
    const gate = deferred();
    const started = hang(t, gate.promise);
    const abort = new AbortController();
    const checked = t.order.check(abort.signal)(queued(over));
    await vi.waitFor(started);
    abort.abort(STOP);
    await expect(checked).rejects.toBe(STOP);
    const before = calls(t);
    gate.resolve();
    await settled();
    expect(calls(t)).toBe(before);
  });
});

// A run that the contract cannot read (WT-240): a newer runner made it, with a kind or a status that this
// contract does not know. The order and the check of the queue read the other runs and go on.
describe("a run that the contract cannot read", () => {
  const unknownKind = (issue: string, over: Record<string, unknown> = {}) => ({
    ...run({ id: `deploy-${issue}`, issue, status: "done" }),
    kind: "deploy",
    ...over,
  });
  // A dev run of the issue with a branch and a status that this contract does not know.
  const newerDev = (issue: string) => ({
    ...run({ id: `newer-${issue}`, issue, kind: "dev", branch: branchOf(issue), base: "greg/wt-3-work" }),
    status: "paused",
  });
  const devRun = (issue: string, over: Partial<Run> = {}) =>
    run({ id: `dev-${issue}`, issue, kind: "dev", status: "done", branch: branchOf(issue), ...over });

  it("the base of the issue skips a run of an unknown kind and takes the base of the dev run", async () => {
    const { fake, order } = setup({ remote: ["main", "greg/wt-7-work"] });
    serveRuns(fake, [unknownKind("WT-12"), devRun("WT-12", { base: "greg/wt-7-work" })]);
    expect(await order.issueBase("WT-12")).toBe("greg/wt-7-work");
  });

  it("an unreadable dev run with a branch counts with its raw branch and base", async () => {
    const { fake, order } = setup({ remote: ["main", "greg/wt-3-work"] });
    serveRuns(fake, [unknownKind("WT-12"), newerDev("WT-12")]);
    expect(await order.issueBase("WT-12")).toBe("greg/wt-3-work");
  });

  it("the check of the queue holds a run on a blocker whose dev run it cannot read, next to a run of an unknown kind", async () => {
    const queued = run({ kind: "dev", status: "queued", claimedAt: null });
    const { fake, runner } = setup({ queue: [], blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    serveRuns(fake, [queued, unknownKind("WT-7"), devRun("WT-7"), newerDev("WT-8")]);
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
  });

  it("an unreadable dev run of a blocker that is active by its raw status holds the run, and a run of an unknown kind does not", async () => {
    // heldBy that is not a list: the contract cannot read the run.
    const activeDev = { ...run({ id: "dev-WT-7", issue: "WT-7", kind: "dev", status: "running" }), heldBy: "WT-1" };
    const held = setup({ queue: [], blockers: [blocker("WT-7")] });
    serveRuns(held.fake, [activeDev]);
    expect(await held.order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: ["WT-7"], heldByPaths: [] });
    const free = setup({ queue: [], blockers: [blocker("WT-7")] });
    serveRuns(free.fake, [unknownKind("WT-7", { status: "running" })]);
    expect(await free.order.of(run({ kind: "dev" }))).toEqual({ base: null, heldBy: [], heldByPaths: [] });
  });

  it("the check of the queue skips a queued run that it cannot read and holds the others", async () => {
    const queued = run({ kind: "dev", status: "queued", claimedAt: null });
    const { fake, runner } = setup({ queue: [], blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    serveRuns(fake, [unknownKind("WT-30", { status: "queued" }), queued, devRun("WT-7"), devRun("WT-8")]);
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-7", "WT-8"], heldByPaths: [] }]]);
  });
});
