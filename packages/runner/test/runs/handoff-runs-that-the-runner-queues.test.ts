import { ApiRequestError, ApiTimeoutError, Run, RUN_IS_STOPPED, UnreadableBodyError, UnreadableRunError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import {
  askInput,
  calling,
  storeSettings,
  init,
  issue,
  message,
  result,
  review,
  run,
  RUNNER_ID,
  wakeup,
  watchWithRuns,
} from "../fakes.ts";
import { SAFE_PROMPT, SAVE_PLAN, OPEN_PR, setup } from "../runs-harness.ts";

describe("handoff runs that the runner queues", () => {
  const prUrl = "https://github.com/buzdyk/watchtower/pull/9";
  const at = run().createdAt;
  const later = new Date(Date.parse(at) + 60_000).toISOString();
  const earlier = new Date(Date.parse(at) - 60_000).toISOString();
  // The watch as the API gives it after the dev run: the run and the watch hold the PR that open_pr opened.
  const afterDev = (fake: ReturnType<typeof setup>["fake"], runs: Run[] = []) =>
    fake.watches.get.mockImplementation(async (id: string) =>
      watchWithRuns({
        id,
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl }), ...runs],
      }),
    );
  const queued = (fake: ReturnType<typeof setup>["fake"]) => fake.runs.create.mock.calls.filter(([i]) => i.kind === "handoff");
  // A merge run after the dev run: the claim gives it, and the watch lists it with the status of its end.
  const mergeRun = (over: Partial<Run> = {}) => run({ id: "run2", kind: "merge", ...over });
  const mergeEnded = (over: Partial<Run> = {}) => mergeRun({ status: "done", createdAt: later, updatedAt: later, ...over });

  it("queue a handoff run on the watch after a dev run ends done with a PR, which runs in the worktree and on the branch of the issue", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, calls } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    // The done of the dev run comes before the queue: the API refuses a run while another run is active.
    expect(fake.runs.update.mock.invocationCallOrder.at(-1)!).toBeLessThan(fake.runs.create.mock.invocationCallOrder[0]!);
    expect(lines).toContain(`run run9: queued a handoff of ${prUrl} after run run1`);

    // The runner claims the queued run as any handoff run.
    fake.runs.claim.mockResolvedValueOnce(run({ id: "run9", kind: "handoff" }));
    await runner.claim();
    await runner.idle();
    expect(calls[1]!.prompt).toBe(SAFE_PROMPT);
    expect(calls[1]!.options.cwd).toBe("/repo/.worktrees/wt-12");
    expect(runUpdates()).toContainEqual(["run9", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12-store-the-runs", cwd: "/repo/.worktrees/wt-12" }]);
  });

  it("runs a handoff on the branch of the dev run of the watch when Linear gives a new branch name after a new title (WT-659)", async () => {
    const devBranch = "greg/wt-12-store-the-runs-of-a-watch";
    const { fake, github, runUpdates, runner } = setup({ queue: [run({ id: "run9", kind: "handoff" })] });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ id: "w1", runs: [run({ id: "run1", kind: "dev", status: "done", branch: devBranch })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(github.findOpenPr.mock.calls.map(([input]) => input.branch)).toEqual([devBranch]);
    expect(runUpdates()).toContainEqual(["run9", { worktree: "/repo/.worktrees/wt-12", branch: devBranch, cwd: "/repo/.worktrees/wt-12" }]);
  });

  it("queue a handoff run when the write of the PR to the run fails after the watch holds it", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    // The watch holds the PR. The run has no PR: the write failed.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl: null })] }),
    );
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { prUrl?: string }).prUrl) throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue a handoff run on the PR of the turn when the write to a run with an earlier PR fails", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    // The run keeps its earlier PR: the write of the new PR failed. The watch holds the new PR.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl: "https://github.com/buzdyk/watchtower/pull/1" })],
      }),
    );
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { prUrl?: string }).prUrl) throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue the handoff run after a merge run that ends done, when the queue after the dev run got 409 (WT-590)", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, linear } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    // The merge check queued a merge run before the queue of the handoff run.
    fake.runs.create.mockRejectedValueOnce(
      new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toHaveLength(1);

    afterDev(fake, [mergeEnded()]);
    linear.getIssue.mockResolvedValue(issue({ status: "In Review" }));
    fake.runs.claim.mockResolvedValueOnce(mergeRun());
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }], [{ watchId: "w1", kind: "handoff" }]]);
    // The done of the merge run comes before the queue.
    expect(fake.runs.update.mock.invocationCallOrder.at(-1)!).toBeLessThan(fake.runs.create.mock.invocationCallOrder.at(-1)!);
    expect(lines).toContain(`run run9: queued a handoff of ${prUrl} after run run2`);
  });

  // Each row: the merge run that ends done, the runs of the watch, the status of the issue, and whether a handoff run queues.
  const handoffAfter = (over: Partial<Run>) => run({ id: "run2", kind: "handoff", status: "done", createdAt: later, updatedAt: later, ...over });
  it.each<[string, string, Run[], string, boolean]>([
    // The issue left Scoping with no new dev run.
    ["no handoff run when the handoff run handed back and no dev run ended done after it (WT-193)", "run3", [handoffAfter({ handedBack: true }), mergeEnded({ id: "run3" })], "In Review", false],
    // The queue after the second dev run got 409, as in WT-590.
    [
      "the handoff run when a dev run ended done after the hand back (WT-193)",
      "run4",
      [handoffAfter({ handedBack: true }), run({ id: "run3", kind: "dev", status: "done", prUrl, createdAt: later, updatedAt: later }), mergeEnded({ id: "run4" })],
      "In Review",
      true,
    ],
    ["no handoff run when a handoff run ended done after the merge run", "run3", [mergeEnded({ id: "run3" }), handoffAfter({ id: "run4" })], "In Review", false],
    // Merge run run3 ended done, then handoff run run4, then merge run run5. The queue after run5 failed. A chat turn
    // then ends done on run3: run4 reviewed a head before run5, so no round covers the head.
    [
      "a handoff run when a turn ends done on a merge run after a later merge run ended done: a done handoff run before the later merge run does not count",
      "run3",
      [mergeEnded({ id: "run3" }), handoffAfter({ id: "run4" }), mergeEnded({ id: "run5" })],
      "In Review",
      true,
    ],
    // A later dev run on the same PR failed.
    ["no handoff run when the dev run of the PR failed", "run3", [run({ id: "run2", kind: "dev", status: "failed", prUrl, createdAt: later, updatedAt: later }), mergeEnded({ id: "run3" })], "In Progress", false],
    // A later dev run handed back with no open_pr, and the user then moved the issue out of Scoping.
    ["no handoff run when the last dev run ended done with no PR", "run3", [run({ id: "run2", kind: "dev", status: "done", prUrl: null, createdAt: later, updatedAt: later }), mergeEnded({ id: "run3" })], "In Progress", false],
    ["no handoff run when the issue is in Scoping", "run2", [mergeEnded()], "Scoping", false],
  ])("queue %s, after a merge run that ends done", async (_name, id, runs, status, queues) => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun({ id })], found: issue({ status }) });
    afterDev(fake, runs);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual([id, { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual(queues ? [[{ watchId: "w1", kind: "handoff" }]] : []);
  });

  // The queue table of WT-715: a handoff run of the PR in each state, after a dev run and after a merge run. Each row
  // lists the handoff run before the merge run, so a done one reviewed an older head.
  it.each([
    ["no handoff run", true, true, null],
    ["a queued handoff run", false, false, { status: "queued" }],
    ["a running handoff run", false, false, { status: "running" }],
    ["a waiting handoff run", false, false, { status: "waiting" }],
    ["a handoff run that ended done before the merge run", false, true, { status: "done" }],
    ["a handoff run that failed before the merge run", true, true, { status: "failed" }],
    ["a handoff run that handed back, and no later dev run ended done", true, false, { status: "done", handedBack: true }],
  ] as const)("queue table (WT-715): with %s, queue after a dev run %s, after a merge run %s", async (_what, afterDevRun, afterMergeRun, handoff) => {
    const handoffs = handoff ? [run({ id: "run2", kind: "handoff", createdAt: later, updatedAt: later, ...handoff })] : [];
    for (const [ended, queues] of [["dev", afterDevRun], ["merge", afterMergeRun]] as const) {
      const ran = ended === "dev" ? run({ kind: "dev" }) : mergeRun({ id: "run3" });
      const found = issue({ status: ended === "dev" ? "In Progress" : "In Review" });
      const { fake, runner, runUpdates } = setup({ queue: [ran], found });
      afterDev(fake, ended === "dev" ? handoffs : [...handoffs, mergeEnded({ id: "run3" })]);
      fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
      await runner.claim();
      await runner.idle();
      expect(runUpdates().at(-1)).toEqual([ran.id, { status: "done", runner: RUNNER_ID, commits: null }]);
      expect([ended, queued(fake)]).toEqual([ended, queues ? [[{ watchId: "w1", kind: "handoff" }]] : []]);
    }
  });

  // The newest round of the PR covers COVERS, and the merge run pushed MERGED (#510 B1).
  const COVERS = "c".repeat(40);
  const MERGED = "d".repeat(40);
  const roundAt = (fake: ReturnType<typeof setup>["fake"], github: ReturnType<typeof setup>["github"], own: string[] | null) => {
    fake.reviews.list.mockResolvedValue([{ ...review(), coversSha: COVERS }]);
    github.head.mockResolvedValue(MERGED);
    github.ownCommits.mockResolvedValue(own);
  };

  it("queue no handoff run after a merge run that ends done with a clean merge of the base: no commit has changes of its own after the round", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    afterDev(fake, [run({ id: "run4", kind: "handoff", status: "done", updatedAt: at }), mergeEnded({ id: "run3" })]);
    roundAt(fake, github, []);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run3", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
    // The test of the merge verdict, in the worktree of the merge run, from the head of the round to the pushed head.
    expect(fake.reviews.list).toHaveBeenCalledWith({ repo: "buzdyk/watchtower", pr: 9 });
    expect(github.head).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", ref: "origin/greg/wt-12-store-the-runs" });
    expect(github.ownCommits).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", from: COVERS, to: MERGED, base: "main" });
    expect(lines).toContain("queue a handoff after run run3: no handoff: no commit with changes of its own after ccccccc, the head of the newest round");
  });

  it("queue a handoff run after a merge run that ends done with a conflict fix: a commit has changes of its own after the round", async () => {
    const { fake, runner, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [run({ id: "run4", kind: "handoff", status: "done", updatedAt: at }), mergeEnded({ id: "run3" })]);
    roundAt(fake, github, [MERGED]);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue a handoff run after a merge run that ends done when git cannot read the commits after the round", async () => {
    const { fake, runner, github } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    afterDev(fake, [mergeEnded({ id: "run3" })]);
    roundAt(fake, github, null);
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue no handoff run after a merge run that ends done when the last dev run ended done with another PR", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
    // The user linked the PR of the watch after the dev run, which opened pull/8.
    fake.watches.get.mockImplementation(async (id: string) =>
      watchWithRuns({
        id,
        prUrl,
        prOpenedAt: at,
        runs: [run({ kind: "dev", status: "done", prUrl: "https://github.com/buzdyk/watchtower/pull/8" }), mergeEnded()],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it.each([
    { state: "CLOSED", mergedAt: null, base: "main", closedAt: later },
    { state: "MERGED", mergedAt: later, base: "main", closedAt: later },
  ] as const)("queue no handoff run after a merge run that ends done when GitHub has the PR closed or merged: $state", async (state) => {
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
    afterDev(fake, [mergeEnded()]);
    github.prState.mockResolvedValue(state);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that ends done when GitHub does not give the state of the PR", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    afterDev(fake, [mergeEnded()]);
    github.prState.mockRejectedValue(new Error("gh pr failed: HTTP 502"));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
    expect(lines).toContain(`queue a handoff after run run2: the state of ${prUrl}: gh pr failed: HTTP 502`);
  });

  it.each([["manual", null], ["auto", later]] as const)("queue no handoff run after a merge run that ends done with handoffAfterDev manual, or after its PR merged: %s, PR merged at %s", async (handoffAfterDev, prMergedAt) => {
    const { fake, runner, runUpdates } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), handoffAfterDev });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: at,
        prMergedAt,
        runs: [run({ kind: "dev", status: "done", prUrl }), mergeEnded()],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run after a merge run that fails", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [mergeRun()],
      found: issue({ status: "In Review" }),
      script: async function* () {
        yield init("sdk-1");
        yield result({ subtype: "error_during_execution", is_error: true });
      },
    });
    afterDev(fake, [mergeEnded({ status: "failed" })]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", expect.objectContaining({ status: "failed" })]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run when the done of the dev run fails", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw new Error("HTTP 500");
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", runner: RUNNER_ID, commits: null });
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // The client throws UnreadableRunError and UnreadableBodyError only on a 2xx: the api stored the done (WT-840). A run
  // that does not parse is, for example, a run with a field value that a newer release of the api added.
  const unparsable = (over: Partial<Run> = {}) => ({ ...run({ kind: "dev", status: "done", prUrl, ...over }), chatBefore: { status: "parked", error: null } });
  const unreadableRun = (raw: { id: string }) => new UnreadableRunError(raw.id, raw, Run.safeParse(raw).error!);
  // The watch as the real client reads it when runs do not parse: each such run is in unreadable, not in watch.runs.
  const readWith = (fake: ReturnType<typeof setup>["fake"], runs: Run[], unreadable: UnreadableRunError[]) =>
    fake.watches.getReadable.mockImplementation(async (id: string) => ({
      watch: watchWithRuns({ id, prUrl, prOpenedAt: at, runs }),
      unreadable,
    }));

  it.each([
    ["UnreadableRunError", () => unreadableRun(unparsable())],
    ["UnreadableBodyError", () => new UnreadableBodyError(200, new SyntaxError("Unterminated string in JSON at position 25"))],
  ])("queue a handoff run when the done of the dev run throws %s: the api stored the done (WT-840)", async (name, unreadable) => {
    const lines: string[] = [];
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    // The done run does not parse in the reply of the write, so it does not parse in the watch either.
    if (name === "UnreadableRunError") readWith(fake, [], [unreadable() as UnreadableRunError]);
    else afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    const ends = lines.filter((l) => l.startsWith("end run run1"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).not.toContain("\n");
    expect(ends[0]).toContain("the api stored the end, and the reply is not readable");
    expect(ends[0]).toContain(name === "UnreadableRunError" ? "The run run1 does not parse: chatBefore.status: Invalid option" : "The API answered 200");
  });

  it("queue a handoff run when the done of the merge run throws UnreadableRunError: the api stored the done (WT-840)", async () => {
    const lines: string[] = [];
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }), log: (l) => lines.push(l) });
    // The PR of a merge run is the PR of the watch. The merge run is in unreadable, and the done dev run is in watch.runs.
    const unreadable = () => unreadableRun(unparsable({ id: "run2", kind: "merge", prUrl: null, createdAt: later, updatedAt: later }));
    readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadable()]);
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(github.prState).toHaveBeenCalledWith({ cwd: "/repo", url: prUrl });
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
    const ends = lines.filter((l) => l.startsWith("end run run2"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toContain("the api stored the end, and the reply is not readable");
  });

  it("queue a handoff run when the done of the merge run throws UnreadableRunError and a done handoff run comes after a done merge run in the list: the place of the merge run is not known (WT-840)", async () => {
    const { fake, runner, runUpdates, github } = setup({ queue: [mergeRun()], found: issue({ status: "In Review" }) });
    // The merge run run2 is in unreadable. The done handoff run run4 has a later createdAt than run2, but it ended before
    // run2 and after run3. run3 is an older done merge run, created before run2: when the runner takes it as the last
    // done merge run, the handoff run counts, and no handoff run is queued.
    const unreadable = () => unreadableRun(unparsable({ id: "run2", kind: "merge", prUrl: null, createdAt: later, updatedAt: later }));
    const before = new Date(Date.parse(later) - 30_000).toISOString();
    const lastly = new Date(Date.parse(later) + 60_000).toISOString();
    readWith(
      fake,
      [
        run({ kind: "dev", status: "done", prUrl }),
        mergeEnded({ id: "run3", createdAt: before, updatedAt: before }),
        run({ id: "run4", kind: "handoff", status: "done", createdAt: lastly, updatedAt: lastly }),
      ],
      [unreadable()],
    );
    github.prState.mockResolvedValue({ state: "OPEN", mergedAt: null, base: "main", closedAt: null });
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw unreadable();
      return run({ id });
    });
    fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run2", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it.each([
    ["handoff", { kind: "handoff" }],
    ["dev", { kind: "dev" }],
    ["no kind", { kind: undefined }],
  ])("queue no handoff run when another run of the watch of %s does not parse, and log one line (WT-840)", async (_what, over) => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    // run1 is done with the PR. run5 can be a dev run or a handoff run of the PR: the runner does not know the state.
    readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadableRun(unparsable({ id: "run5", createdAt: later, updatedAt: later, ...over } as Partial<Run>))]);
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    const line = lines.filter((l) => l.startsWith("queue a handoff after run run1"));
    expect(line).toHaveLength(1);
    expect(line[0]).toMatch(/^queue a handoff after run run1: no handoff: The run run5 does not parse: /);
    expect(line[0]).toContain("chatBefore.status: Invalid option");
  });

  it.each([["review"], ["deploy"]])(
    "queue a handoff run when another run of the watch of the kind %s does not parse: it does not change the decision (WT-840)",
    async (kind) => {
      const lines: string[] = [];
      const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
      // run1 is done with the PR. run5 is not a dev run or a handoff run, also when its kind is not known.
      readWith(fake, [run({ kind: "dev", status: "done", prUrl })], [unreadableRun(unparsable({ id: "run5", kind, createdAt: later, updatedAt: later } as Partial<Run>))]);
      fake.runs.create.mockResolvedValueOnce(run({ id: "run9", kind: "handoff", status: "queued" }));
      await runner.claim();
      await runner.idle();
      expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
      expect(lines.filter((l) => l.includes("no handoff"))).toEqual([]);
    },
  );

  it("queue no handoff run when the done dev run does not parse and the turn gave no PR, and log one line (WT-840)", async () => {
    const lines: string[] = [];
    // The turn saves a document, opens no PR and ends done. The PR of the watch can be of an earlier dev run.
    const { fake, runner, github } = setup({
      script: calling(SAVE_PLAN),
      queue: [run({ kind: "dev" })],
      log: (l) => lines.push(l),
    });
    github.ahead.mockResolvedValue(0);
    readWith(fake, [], [unreadableRun(unparsable({ prUrl: null }))]);
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("queue a handoff after run run1"))).toEqual([
      "queue a handoff after run run1: no handoff: the run does not parse, and no PR is known",
    ]);
  });

  it("queue no handoff run when the done of the dev run gets the 409 of a user stop: the run ends failed", async () => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw new ApiRequestError(409, { error: RUN_IS_STOPPED });
      return run({ id });
    });
    const cwd = "/repo/.worktrees/wt-12";
    const outcome = await runner.startRun(run({ kind: "dev" }), { kind: "dev", prompt: "Work WT-12.", cwd, branch: "greg/wt-12-store-the-runs", worktree: cwd });
    expect(outcome).toBe("failed");
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("end run run1"))).toEqual([]);
  });

  it.each([
    ["a 404", () => new ApiRequestError(404, { error: "run run1 not found" })],
    ["a 503", () => new ApiRequestError(503, { error: "unavailable" })],
    ["a timeout", () => new ApiTimeoutError(10_000)],
    ["a network error", () => new TypeError("fetch failed")],
  ])("queue no handoff run when the done of the dev run gets %s, and log one line", async (_what, failure) => {
    const lines: string[] = [];
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.update.mockImplementation(async (id: string, input: unknown) => {
      if ((input as { status?: string }).status === "done") throw failure();
      return run({ id });
    });
    await runner.claim();
    await runner.idle();
    expect(fake.runs.create).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("end run run1"))).toHaveLength(1);
  });

  it("queue no handoff run with handoffAfterDev manual", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], handoffAfterDev: "manual" });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  // ADR 0036: the end of the next turn reads handoff_after_dev of the store.
  it("uses a new handoff_after_dev of the store at the end of the next dev run", async () => {
    const store = await storeSettings({ handoffAfterDev: "manual" });
    const { fake, runner } = setup({ queue: [run({ id: "run1", kind: "dev" })], settings: store.settings });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
    await store.write({ handoffAfterDev: "auto" });
    fake.runs.claim.mockResolvedValueOnce(run({ id: "run3", kind: "dev" }));
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toHaveLength(1);
    expect(store.lines).toEqual(["settings: store v2, 1 value changed", "settings: handoff_after_dev: auto (store v2)"]);
  });

  it("queue no handoff run after a dev run that fails", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: calling(),
    });
    afterDev(fake);
    fake.runs.get.mockResolvedValue(run({ prUrl: null }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "failed", error: "The agent ended without a PR.", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that waits for an answer", async () => {
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        await call("ask_question", askInput("SQLite or Postgres?", "SQLite", "Postgres"));
        yield result();
      },
    });
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(fake.questions.create).toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that the stop interrupts", async () => {
    const { fake, runner } = setup({
      queue: [run({ kind: "dev" })],
      script: async function* ({ options, call }) {
        yield init("sdk-1");
        await call("open_pr", { title: "Store the runs", body: "Adds a table." });
        // Waits until the stop aborts the query.
        await new Promise((_, reject) =>
          options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      },
    });
    afterDev(fake);
    await runner.claim();
    await vi.waitFor(() => expect(fake.runs.update).toHaveBeenCalledWith("run1", { prUrl }));
    await runner.stop();
    expect(fake.runs.interrupt).toHaveBeenCalled();
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that hands back with no PR", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: calling(["hand_back", { gap: "No store chosen." }]),
    });
    fake.watches.get.mockResolvedValue(watchWithRuns({ runs: [run({ kind: "dev", status: "done" })] }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a hand back on a watch that has a PR", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: calling(["hand_back", { gap: "No store chosen." }]),
    });
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl: null })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run after a dev run that opens a PR and then hands back", async () => {
    const { fake, runner, runUpdates } = setup({
      queue: [run({ kind: "dev" })],
      script: calling(OPEN_PR, ["hand_back", { gap: "No store chosen." }]),
    });
    // The watch and the run hold the PR that open_pr opened.
    afterDev(fake);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null, handBack: { reason: null, gap: "No store chosen." } }]);
    expect(queued(fake)).toEqual([]);
  });

  it("queue no handoff run when the PR of the run is not the PR of the watch", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    // The user gave the watch another PR after the dev run opened its PR.
    const other = "https://github.com/buzdyk/watchtower/pull/8";
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl: other, prOpenedAt: at, runs: [run({ kind: "dev", status: "done", prUrl })] }),
    );
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a handoff run after a dev run ends done on a watch whose handoff run handed back (WT-193)", async () => {
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: later, updatedAt: later })]);
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it.each(["queued", "running", "waiting", "interrupted", "done"] as const)("queue no second handoff run when a chat turn ends the dev run done again, in each status of the handoff run but failed: %s", async (status) => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: calling(),
    });
    afterDev(fake, [run({ id: "run2", kind: "handoff", status, createdAt: later, updatedAt: later })]);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why SQLite?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run when a chat turn ends done a dev run that handed back with a PR", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      found: issue({ status: "Scoping" }),
      script: calling(),
    });
    // An earlier turn opened the PR and then handed back: the issue is in Scoping. This turn calls no hand_back.
    afterDev(fake);
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why did you hand it back?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue no handoff run when a chat turn ends the dev run done after its PR merged", async () => {
    const { fake, runner, runUpdates, stored } = setup({
      queue: [],
      script: calling(),
    });
    // The watch has no handoff run, and stays open after the merge: the checks of Mark done failed.
    fake.watches.get.mockResolvedValue(
      watchWithRuns({ prUrl, prOpenedAt: at, prMergedAt: later, runs: [run({ kind: "dev", status: "done", prUrl })] }),
    );
    fake.runs.get.mockResolvedValue(stored({ kind: "dev", status: "done", branch: "greg/wt-12", worktree: "/wt", prUrl }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why SQLite?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(fake.runs.create).not.toHaveBeenCalled();
  });

  it("queue a handoff run when the only handoff run of the watch ended before its PR", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, updatedAt: earlier, statusAt: earlier })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  // A handoff run of an old PR that ended before the open of the new PR, then a later write to it, for example the
  // stack sweep or a clear of the cwd: its updatedAt is after the open, its statusAt is not (WT-896).
  it("queue a handoff run when the handoff run of an old PR ended done before the new PR and a later write moved its updatedAt", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, statusAt: earlier, updatedAt: later })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([[{ watchId: "w1", kind: "handoff" }]]);
  });

  it("queue no handoff run when a handoff run of the PR ended done at or after its open", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status: "done", createdAt: earlier, statusAt: at, updatedAt: at })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
  });

  it.each([
    ["at or after its open", "queue no handoff run", false],
    ["before its open, and a later write moved its updatedAt", "queue a handoff run", true],
  ] as const)("after a merge run, a handoff run of the PR that handed back and ended %s: %s", async (_, __, queues) => {
    const { fake, runner } = setup({ queue: [mergeRun({ id: "run3" })], found: issue({ status: "In Review" }) });
    const statusAt = queues ? earlier : at;
    afterDev(fake, [
      run({ id: "run2", kind: "handoff", status: "done", handedBack: true, createdAt: earlier, statusAt, updatedAt: later }),
      mergeEnded({ id: "run3" }),
    ]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual(queues ? [[{ watchId: "w1", kind: "handoff" }]] : []);
  });

  it.each(["queued", "running", "waiting", "interrupted"] as const)("queue no handoff run when a handoff run is %s, also from before the open of the PR", async (status) => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    afterDev(fake, [run({ id: "run0", kind: "handoff", status, createdAt: earlier, statusAt: earlier, updatedAt: earlier })]);
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual([]);
  });

  // Each row: when the PR got its time, when the handoff run started and ended, its status, and whether a handoff run queues.
  it.each<[string, number, number, number, Run["status"], boolean]>([
    // The handoff run started at t0 - 60s. The PR got its time at t0 - 59s, for example from the web form.
    // The dev run then gets the same PR from open_pr.
    ["queue no second handoff run when a handoff run that started before prOpenedAt was active after it", -59_000, -60_000, -30_000, "done", false],
    // A user opened the PR at t0 - 1h. The handoff run started at t0 - 60s and gave the PR to the watch with
    // its GitHub open time. The dev run then gets the same PR from open_pr.
    ["queue no second handoff run when the handoff run that gave the watch its PR started after the PR opened on GitHub", -3_600_000, -60_000, -30_000, "done", false],
    // A user opened the PR at t0 - 1h and closed it. A handoff run failed at t0 - 30min. The user opened the PR
    // again, and a merge run gave the PR to the watch with its GitHub open time. The dev run then ends done.
    ["queue a handoff run when a handoff run failed after the PR opened on GitHub and before the watch took the PR", -3_600_000, -1_900_000, -1_800_000, "failed", true],
  ])("%s", async (_name, opened, started, ended, status, queues) => {
    const { fake, runner } = setup({ queue: [run({ kind: "dev" })] });
    const t0 = Date.parse(at);
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    fake.watches.get.mockResolvedValue(
      watchWithRuns({
        prUrl,
        prOpenedAt: iso(opened),
        runs: [run({ kind: "dev", status: "done", prUrl }), run({ id: "run0", kind: "handoff", status, createdAt: iso(started), updatedAt: iso(ended), statusAt: iso(ended) })],
      }),
    );
    await runner.claim();
    await runner.idle();
    expect(queued(fake)).toEqual(queues ? [[{ watchId: "w1", kind: "handoff" }]] : []);
  });

  it.each(["the watch is done", "the watch already has a queued, running, waiting or interrupted run"])("log one line when the API refuses the handoff run, and leave the dev run done: %s", async (refusal) => {
    const lines: string[] = [];
    const { fake, runner, runUpdates } = setup({ queue: [run({ kind: "dev" })], log: (l) => lines.push(l) });
    afterDev(fake);
    fake.runs.create.mockRejectedValueOnce(new ApiRequestError(409, { error: refusal }));
    await runner.claim();
    await runner.idle();
    expect(runUpdates().at(-1)).toEqual(["run1", { status: "done", runner: RUNNER_ID, commits: null }]);
    expect(queued(fake)).toHaveLength(1);
    const handoffLines = lines.filter((l) => l.includes("handoff"));
    expect(handoffLines).toHaveLength(1);
    expect(handoffLines[0]).toContain(refusal);
  });
});
