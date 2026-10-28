import { ApiRequestError, type IssueBlocker, type Run } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { createOrder, lastDevBranch, pickOrder } from "../src/order.ts";
import { createRunner } from "../src/runner.ts";
import {
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  result,
  run,
  wakeup,
  type Script,
} from "./fakes.ts";

// The cases of the Contract table of WT-120. WT-12 is the issue of the run. A blocker has a branch when its last
// dev run has one and origin has that branch.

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
// each blocker in branches.
function setup({
  queue = [run({ kind: "implementation" })],
  blockers = [] as IssueBlocker[],
  inLinear,
  branches = [] as string[],
  remote,
  earlier = [] as Run[],
}: {
  queue?: Run[];
  blockers?: IssueBlocker[];
  inLinear?: IssueBlocker[];
  branches?: string[];
  remote?: string[];
  earlier?: Run[];
} = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const state = { blockers, queued: [] as Run[] };
  fake.issues.get.mockImplementation(async (key: string) => ({
    ...(await fakeClient().fake.issues.get(key)),
    blockers: key === "WT-12" ? state.blockers : [],
  }));
  fake.runs.list.mockImplementation(async (params: { issue?: string; status?: string } = {}) => {
    if (params.status === "queued") return state.queued;
    if (params.issue === "WT-12") return earlier;
    if (params.issue && branches.includes(params.issue)) {
      return [run({ id: `dev-${params.issue}`, issue: params.issue, kind: "implementation", status: "done", branch: branchOf(params.issue) })];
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
  const runner = createRunner({ client, query: q.query, toolset: q.toolset, linear, github, worktrees });
  const order = createOrder({ client, linear, github, root: "/repo" });
  return { fake, github, linear, worktrees, runner, order, calls: q.calls, state };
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
});

describe("lastDevBranch", () => {
  it("gives the branch of the newest dev run, and skips the other kinds", () => {
    const runs = [
      run({ id: "h", kind: "handoff", branch: "other" }),
      run({ id: "d2", kind: "implementation", branch: null }),
      run({ id: "d1", kind: "implementation", branch: "b1" }),
    ];
    expect(lastDevBranch(runs)).toBe("b1");
    expect(lastDevBranch([run({ kind: "scoping" })])).toBeNull();
  });
});

describe("the order of a dev run (WT-120)", () => {
  it("no open blocker: the worktree starts off origin/main, as now", async () => {
    const { runner, worktrees, github } = setup();
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
    expect(github.remoteBranches).not.toHaveBeenCalled();
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("main");
  });

  it("every blocker is Done or Canceled: the worktree starts off origin/main", async () => {
    const { runner, worktrees } = setup({ blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Canceled")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
  });

  it.each([
    ["with no PR yet", null],
    ["with a PR", "https://github.com/buzdyk/watchtower/pull/7"],
  ])("one open blocker with a branch, %s: the run is stacked on its branch, and its PR goes into it", async (_name, prUrl) => {
    const { fake, runner, worktrees, github } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    if (prUrl) {
      const dev = run({ id: "dev-WT-7", issue: "WT-7", kind: "implementation", status: "done", branch: branchOf("WT-7"), prUrl });
      fake.runs.list.mockImplementation(async (params: { issue?: string } = {}) => (params.issue === "WT-7" ? [dev] : []));
    }
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
    });
    expect(github.ahead.mock.calls[0]![0].base).toBe("greg/wt-7-work");
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("one open blocker with no branch: the worktree starts off origin/main, and the run is not held", async () => {
    const { fake, runner, worktrees } = setup({ blockers: [blocker("WT-7")] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
    expect(fake.runs.update.mock.calls.some(([, input]) => (input as { heldBy?: string[] }).heldBy)).toBe(false);
  });

  it("one open blocker whose branch origin does not have: the worktree starts off origin/main", async () => {
    const { runner, worktrees } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"], remote: ["main"] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
  });

  it("two open blockers with a branch: the check of the queue holds the run, and heldBy names them", async () => {
    const queued = run({ kind: "implementation", status: "queued", claimedAt: null });
    const { fake, runner, worktrees, state } = setup({
      queue: [],
      blockers: [blocker("WT-7"), blocker("WT-8"), blocker("WT-9")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [queued];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { heldBy: ["WT-7", "WT-8"] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();

    // The next poll writes no change for a run that waits for the same blockers.
    state.queued = [{ ...queued, heldBy: ["WT-7", "WT-8"] }];
    await claimOnce(runner);
    expect(fake.runs.update).toHaveBeenCalledTimes(1);
  });

  it("two open blockers with a branch at the claim: the run goes back to the queue with heldBy", async () => {
    const { fake, runner, worktrees, calls } = setup({ blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7", "WT-8"] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("a held run whose blockers close but one: the check frees it, and the claim stacks it on the branch left", async () => {
    const held = run({ kind: "implementation", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"] });
    const { fake, runner, worktrees, state } = setup({
      queue: [{ ...held, status: "running", heldBy: [] }],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [held];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [] }]);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-8-work",
    });
  });

  it("a held run whose blockers all close: the claim starts it off origin/main", async () => {
    const held = run({ kind: "implementation", status: "queued", claimedAt: null, heldBy: ["WT-7", "WT-8"] });
    const { fake, runner, worktrees, state } = setup({
      queue: [{ ...held, status: "running", heldBy: [] }],
      blockers: [blocker("WT-7", "Done"), blocker("WT-8", "Canceled")],
      branches: ["WT-7", "WT-8"],
    });
    state.queued = [held];
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual(["run1", { heldBy: [] }]);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
  });

  it("a blocker in the other team (NS) is no base and does not hold the run", async () => {
    const { runner, worktrees, order } = setup({ blockers: [blocker("NS-7"), blocker("NS-8")], branches: ["NS-7", "NS-8"] });
    expect(await order.of(run({ kind: "implementation" }))).toEqual({ base: null, heldBy: [] });
    const mixed = setup({ blockers: [blocker("NS-7"), blocker("WT-8")], branches: ["NS-7", "WT-8"] });
    expect(await mixed.order.of(run({ kind: "implementation" }))).toEqual({ base: "greg/wt-8-work", heldBy: [] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
  });

  it.each(["scoping", "chat"] as const)("a %s run of a blocked issue is not held and runs in the primary checkout", async (kind) => {
    const blocked = { blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] };
    const { fake, runner, worktrees, calls, state, order } = setup({ queue: [run({ kind })], ...blocked });
    state.queued = [run({ id: "run2", kind, status: "queued" })];
    expect(await order.of(run({ kind }))).toEqual({ base: null, heldBy: [] });
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(calls[0]!.options.cwd).toBe("/repo");
    expect(fake.runs.update.mock.calls.some(([, input]) => (input as { heldBy?: string[] }).heldBy)).toBe(false);
  });

  it("a dev run that has a worktree keeps its worktree and its base", async () => {
    const blocked = { blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] };
    const { order, fake } = setup(blocked);
    expect(await order.of(run({ kind: "implementation", worktree: "/repo/.worktrees/wt-12", branch: "b" }))).toEqual({ base: null, heldBy: [] });
    expect(fake.issues.get).not.toHaveBeenCalled();

    // A new dev run of an issue whose earlier dev run made the branch: the worktree keeps the branch and its base.
    const again = setup({ ...blocked, earlier: [run({ id: "run0", kind: "implementation", status: "failed", branch: "greg/wt-12-store-the-runs" })] });
    await claimOnce(again.runner);
    expect(again.worktrees.ensureWorktree).toHaveBeenCalledWith({ key: "WT-12", branch: "greg/wt-12-store-the-runs" });
  });

  it("a stacked run keeps its base in the API: the claim sets it on the run", async () => {
    const { fake, runner } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls[0]).toEqual([
      "run1",
      { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", base: "greg/wt-7-work" },
    ]);
  });

  it("a stacked run whose worktree was made again from origin opens its PR into the branch of the blocker", async () => {
    // A resume: the local branch was pruned, and make worktree made it again from origin/<branch>. The base comes
    // from the run in the API, not from the worktree.
    const { fake, runner, github, worktrees } = setup({ queue: [] });
    const stacked = run({
      kind: "implementation",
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
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
    });
    expect(again.fake.runs.update.mock.calls[0]![1]).toMatchObject({ base: "greg/wt-7-work" });
    expect(again.github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("an issue that the sync did not store has no blockers in the check of the queue", async () => {
    const { fake, order, linear } = setup();
    fake.issues.get.mockRejectedValueOnce(new ApiRequestError(404, { error: "issue not found" }));
    expect(await order.of(run({ kind: "implementation" }))).toEqual({ base: null, heldBy: [] });
    expect(linear.blockers).not.toHaveBeenCalled();
  });

  it("a run whose issue is not in the copy, but whose blocker in Linear has a branch, is stacked at the claim", async () => {
    const { fake, runner, worktrees, linear, github } = setup({ inLinear: [blocker("WT-7")], branches: ["WT-7"] });
    fake.issues.get.mockRejectedValue(new ApiRequestError(404, { error: "issue not found" }));
    await claimOnce(runner);
    expect(linear.blockers).toHaveBeenCalledWith("WT-12");
    expect(worktrees.ensureWorktree).toHaveBeenCalledWith({
      key: "WT-12",
      branch: "greg/wt-12-store-the-runs",
      base: "origin/greg/wt-7-work",
    });
    expect(github.openDraftPr.mock.calls[0]![0].base).toBe("greg/wt-7-work");
  });

  it("a copy that is one sync old: the claim holds the run on the blockers that Linear has now", async () => {
    const { fake, runner, worktrees } = setup({ blockers: [], inLinear: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    await claimOnce(runner);
    expect(fake.runs.update.mock.calls).toEqual([["run1", { status: "queued", heldBy: ["WT-7", "WT-8"] }]]);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("a claim that cannot read Linear fails the run, and does not start it off origin/main", async () => {
    const { fake, runner, worktrees, linear } = setup({ blockers: [blocker("WT-7")], branches: ["WT-7"] });
    linear.blockers.mockRejectedValueOnce(new Error("Linear could not get the blockers of WT-12: timeout"));
    await claimOnce(runner);
    expect(worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(fake.runs.update.mock.calls).toEqual([
      ["run1", { status: "failed", error: "Linear could not get the blockers of WT-12: timeout" }],
    ]);
  });

  it("a check of the queue that fails leaves the run as it is, and the claim goes on", async () => {
    const { fake, runner, state } = setup({ queue: [], blockers: [blocker("WT-7"), blocker("WT-8")], branches: ["WT-7", "WT-8"] });
    state.queued = [run({ kind: "implementation", status: "queued" })];
    fake.issues.get.mockRejectedValueOnce(new Error("HTTP 500"));
    await claimOnce(runner);
    expect(fake.runs.update).not.toHaveBeenCalled();
    expect(fake.runs.claim).toHaveBeenCalled();
  });
});
