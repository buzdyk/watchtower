import { ApiRequestError, type InProgressWatch, type IssueBlocker, type Run } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { fixedSettings } from "../src/config.ts";
import { createOrder } from "../src/order.ts";
import { overlapping, overlaps, parsePaths } from "../src/paths.ts";
import { createRunner } from "../src/runner.ts";
import { teamClient } from "../src/team.ts";
import {
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeProcesses,
  fakeQuery,
  fakeWorktrees,
  deferred,
  init,
  issue,
  memoryBundleFs,
  result,
  run,
  settled,
  TEST_LEASE,
  watchWithRuns,
  type Script,
} from "./fakes.ts";

// The overlap hold of the dev runs (ADR 0042): the cases of the Contract table of WT-1024, and the replay of the
// incident of 2026-11-27.

const done: Script = async function* ({ tools, call }) {
  yield init("sdk-1");
  if (tools.tools.some((t) => t.name === "open_pr")) await call("open_pr", { title: "The work", body: "Adds it." });
  yield result();
};

// A spec with a Paths: line in its Scope section. No paths: a spec with no Paths: line.
const spec = (...paths: string[]) =>
  [
    "## What",
    "",
    "The work.",
    "",
    "## Scope",
    "",
    "* The change.",
    ...(paths.length ? ["", `Paths: ${paths.map((p) => `\`${p}\``).join(", ")}`] : []),
    "",
    "* Out: the rest.",
    "",
    "## Done when",
    "",
    "* Paths: `not/this/`",
  ].join("\n");

const branchOf = (key: string) => `greg/${key.toLowerCase()}-work`;
const PR = (n: number) => `https://github.com/buzdyk/watchtower/pull/${n}`;
const at = (minute: number) => new Date(Date.parse("2026-11-27T10:00:00.000Z") + minute * 60_000).toISOString();
const SYNCED = at(600);

// An open watch of GET /in-progress for the issue: with an open PR on its branch by default.
function watchOf(key: string, over: Partial<InProgressWatch> = {}): InProgressWatch {
  const n = Number(key.slice(key.indexOf("-") + 1));
  const { runs: _r, suggestions: _s, searches: _x, answerWaits: _a, latestRunUnstarted: _l, draftWaitRunId: _d, usage: _u, ...w } =
    watchWithRuns({ id: `w-${key}`, issue: key, prUrl: PR(n) });
  return {
    ...w,
    team: key.slice(0, key.indexOf("-")),
    issueTitle: null,
    issueStatus: null,
    runCount: 1,
    doneRuns: 1,
    latestRun: run({ id: `dev-${key}`, watchId: `w-${key}`, issue: key, kind: "dev", status: "done", branch: branchOf(key) }),
    branch: branchOf(key),
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
    ...over,
  } as InProgressWatch;
}

// An active dev run of open work, with no PR.
const activeWork = (key: string, claimedAt: string) =>
  watchOf(key, {
    prUrl: null,
    latestRun: run({ id: `dev-${key}`, watchId: `w-${key}`, issue: key, kind: "dev", status: "running", branch: branchOf(key), claimedAt }),
  });

// The queued dev run of the issue, as the check of the queue reads it.
const queuedOf = (key: string, over: Partial<Run> = {}) =>
  run({ id: `run-${key}`, watchId: `w-${key}`, issue: key, kind: "dev", status: "queued", claimedAt: null, ...over });

type State = {
  // The description and the blockers of each issue, in Linear and in the API copy.
  issues: Record<string, { description: string; blockers?: IssueBlocker[] }>;
  open: InProgressWatch[];
  queued: Run[];
  remote: string[];
  // The files of the diff of each branch on origin. A key <base>...<branch> gives the diff against that base.
  diffs: Record<string, string[]>;
  // The runs of each issue, newest first.
  runsOf: Record<string, Run[]>;
};

function setup(initial: Partial<State> = {}) {
  const state: State = { issues: {}, open: [], queued: [], remote: ["main"], diffs: {}, runsOf: {}, ...initial };
  const { fake, client } = fakeClient();
  fake.issues.syncStatus.mockImplementation(async () => ({ lastSyncAt: SYNCED }));
  fake.issues.get.mockImplementation(async (key: string) => {
    const found = state.issues[key];
    if (!found) throw new ApiRequestError(404, { error: "issue not found" });
    return { ...(await fakeClient().fake.issues.get(key)), description: found.description, blockers: found.blockers ?? [] };
  });
  fake.runs.list.mockImplementation(async (params: { issue?: string; status?: string } = {}) => {
    if (params.status === "queued") return state.queued;
    return (params.issue && state.runsOf[params.issue]) || [];
  });
  fake.inProgress.list.mockImplementation(async () => state.open);
  const github = fakeGitHub();
  github.remoteBranches.mockImplementation(async () => state.remote);
  github.branchFiles.mockImplementation(async ({ branch, base }: { branch: string; base: string }) => {
    const files = state.diffs[`${base}...${branch}`] ?? state.diffs[branch];
    if (!files) throw new Error(`fatal: bad revision 'origin/${branch}'`);
    return files;
  });
  const linear = fakeLinear(issue());
  linear.getIssue.mockImplementation(async (key: string) =>
    issue({ key, branch: `greg/${key.toLowerCase()}`, description: state.issues[key]?.description ?? "" }),
  );
  linear.blockers.mockImplementation(async (key: string) => (state.issues[key]?.blockers ?? []).map(({ title: _t, ...b }) => b));
  const worktrees = fakeWorktrees();
  const q = fakeQuery(done);
  const lines: string[] = [];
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
    settings: fixedSettings("WT", { maxRuns: 1 }),
    log: (line) => lines.push(line),
  });
  const order = (closed?: (watchId: string, prUrl: string) => boolean) =>
    createOrder({ client, team: "WT", linear, github, root: "/repo", ...(closed ? { closed } : {}) });
  const claimOnce = async () => {
    await runner.claim();
    await runner.idle();
  };
  const holds = () => lines.filter((l) => / waits for /.test(l));
  const pathWrites = () => fake.runs.update.mock.calls.filter(([, body]) => "heldByPaths" in (body as object));
  return { state, fake, client, linear, github, worktrees, runner, order, claimOnce, lines, holds, pathWrites };
}

const blocker = (key: string): IssueBlocker => ({ key, title: null, status: "In Progress", closedAt: null });

describe("parsePaths", () => {
  it("reads the paths in backticks of the Paths: line of the Scope section", () => {
    expect(parsePaths(spec("docs/team-tokens.md", "packages/api/src/routes/team-tokens.ts", "packages/api/test/"))).toEqual([
      "docs/team-tokens.md",
      "packages/api/src/routes/team-tokens.ts",
      "packages/api/test/",
    ]);
  });

  it("gives null with no Paths: line in the Scope section, also when another section has one", () => {
    expect(parsePaths(spec())).toBeNull();
    expect(parsePaths("Paths: `docs/`")).toBeNull();
    expect(parsePaths("## Scope\n\nPaths:\n\n## Out")).toBeNull();
  });

  it("reads a bullet or a bold Paths: line, a line with no backticks, and drops a leading ./ and a second copy", () => {
    expect(parsePaths("## Scope\n* **Paths:** `./docs/a.md`, `docs/a.md`")).toEqual(["docs/a.md"]);
    expect(parsePaths("### Scope\n- Paths: docs/team\\_tokens.md, packages/api/test/")).toEqual(["docs/team_tokens.md", "packages/api/test/"]);
  });

  it("drops a leading / of a path, and a path that is only /", () => {
    expect(parsePaths("## Scope\nPaths: `/docs/a.md`")).toEqual(["docs/a.md"]);
    expect(parsePaths("## Scope\nPaths: `/packages/api/`, `/`, `docs/a.md`")).toEqual(["packages/api/", "docs/a.md"]);
    expect(parsePaths("## Scope\nPaths: `/`")).toBeNull();
  });

  it("reads no heading and no Paths: line in a fenced code block", () => {
    for (const fence of ["```", "~~~", "````"]) {
      // A # line in a fence does not end the Scope section, and a Paths: line in a fence is not the line.
      const text = ["## Scope", "", fence + "sh", "# make up", "Paths: `not/this/`", fence, "", "Paths: `docs/a.md`"].join("\n");
      expect(parsePaths(text)).toEqual(["docs/a.md"]);
      // A ## Scope heading in a fence does not start the section.
      expect(parsePaths([fence, "## Scope", "Paths: `docs/a.md`", fence].join("\n"))).toBeNull();
    }
    // A shorter mark, or a mark of the other character, does not close the fence.
    expect(parsePaths(["## Scope", "````", "```", "~~~", "Paths: `not/this/`", "````", "Paths: `docs/a.md`"].join("\n"))).toEqual(["docs/a.md"]);
  });
});

describe("overlaps", () => {
  it("is true for the same file, and for a file in the directory of the other", () => {
    expect(overlaps("docs/a.md", "docs/a.md")).toBe(true);
    expect(overlaps("docs/", "docs/a.md")).toBe(true);
    expect(overlaps("docs/a.md", "docs/")).toBe(true);
    expect(overlaps("packages/", "packages/api/test/")).toBe(true);
    expect(overlaps("docs/a.md", "docs/b.md")).toBe(false);
    // A path with no trailing / is a file.
    expect(overlaps("docs", "docs/a.md")).toBe(false);
    expect(overlaps("docs/", "docs-old/a.md")).toBe(false);
  });

  it("gives the paths of mine that overlap, in their order", () => {
    expect(overlapping(["packages/api/test/", "docs/a.md", "web/"], ["docs/a.md", "packages/api/test/x.test.ts"])).toEqual([
      "packages/api/test/",
      "docs/a.md",
    ]);
  });
});

describe("the overlap hold of a queued dev run (ADR 0042)", () => {
  // An open PR on origin that changes docs/team-tokens.md: the PR of WT-993.
  const openPr = () => ({
    open: [watchOf("WT-993")],
    remote: ["main", branchOf("WT-993")],
    diffs: { [branchOf("WT-993")]: ["docs/team-tokens.md", "packages/api/src/routes/team-tokens.ts"] },
  });

  it("does not hold a run whose issue has no Paths: line", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec() } } });
    t.state.queued = [queuedOf("WT-12")];
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.pathWrites()).toEqual([]);
    expect(t.worktrees.ensureWorktree).toHaveBeenCalledWith(expect.objectContaining({ key: "WT-12" }));
  });

  it("does not hold a run when no open work changes its paths", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("packages/web/", "docs/team-tokens") } } });
    t.state.queued = [queuedOf("WT-12")];
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.pathWrites()).toEqual([]);
    expect(t.worktrees.ensureWorktree).toHaveBeenCalledWith(expect.objectContaining({ key: "WT-12" }));
    expect(t.github.branchFiles).toHaveBeenCalledWith({ cwd: expect.any(String), branch: branchOf("WT-993"), base: "main" });
  });

  it("holds a queued run while open work changes its paths, names the issue and the paths, and logs one line", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/team-tokens.md", "packages/api/src/routes/", "packages/web/") } } });
    const queued = queuedOf("WT-12");
    t.state.queued = [queued];
    await t.claimOnce();
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md", "packages/api/src/routes/"] }];
    expect(t.fake.runs.update.mock.calls).toEqual([["run-WT-12", { heldBy: [], heldByPaths }]]);
    expect(t.holds()).toEqual(["run run-WT-12: waits for WT-993 (same paths: docs/team-tokens.md, packages/api/src/routes/)"]);

    // The next check writes and logs nothing for the same hold.
    t.state.queued = [{ ...queued, heldByPaths }];
    await t.claimOnce();
    expect(t.fake.runs.update).toHaveBeenCalledTimes(1);
    expect(t.holds()).toHaveLength(1);
  });

  it("holds a run at the claim: the run goes back to the queue with heldByPaths, and gets no worktree", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") } } });
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.fake.runs.update.mock.calls).toEqual([
      ["run-WT-12", { status: "queued", heldBy: [], heldByPaths: [{ issue: "WT-993", paths: ["docs/"] }] }],
    ]);
    expect(t.worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(t.holds()).toEqual(["run run-WT-12: waits for WT-993 (same paths: docs/)"]);
  });

  it("reads the Paths: line of the API copy of open work whose branch origin does not have, or whose diff git cannot read", async () => {
    const t = setup({
      open: [activeWork("WT-7", at(1)), watchOf("WT-8")],
      // Origin has the branch of WT-8, and the checkout did not fetch it yet.
      remote: ["main", branchOf("WT-8")],
      issues: {
        "WT-12": { description: spec("docs/team-tokens.md", "packages/web/src/app.ts") },
        "WT-7": { description: spec("docs/") },
        "WT-8": { description: spec("packages/web/") },
      },
    });
    t.state.queued = [queuedOf("WT-12")];
    await t.claimOnce();
    expect(t.fake.runs.update.mock.calls).toEqual([
      [
        "run-WT-12",
        {
          heldBy: [],
          heldByPaths: [
            { issue: "WT-7", paths: ["docs/team-tokens.md"] },
            { issue: "WT-8", paths: ["packages/web/src/app.ts"] },
          ],
        },
      ],
    ]);
  });

  it("diffs the branch of open work against the base of its stacked dev run, and sorts the issues by key", async () => {
    const t = setup({
      open: [watchOf("WT-100"), watchOf("WT-8")],
      remote: ["main", branchOf("WT-7"), branchOf("WT-8"), branchOf("WT-100")],
      diffs: { [branchOf("WT-8")]: ["docs/a.md"], [branchOf("WT-100")]: ["docs/a.md"] },
      runsOf: { "WT-8": [run({ issue: "WT-8", kind: "dev", status: "done", branch: branchOf("WT-8"), base: branchOf("WT-7") })] },
      issues: { "WT-12": { description: spec("docs/a.md") } },
    });
    t.state.queued = [queuedOf("WT-12")];
    await t.claimOnce();
    expect(t.github.branchFiles).toHaveBeenCalledWith({ cwd: expect.any(String), branch: branchOf("WT-8"), base: branchOf("WT-7") });
    expect(t.github.branchFiles).toHaveBeenCalledWith({ cwd: expect.any(String), branch: branchOf("WT-100"), base: "main" });
    expect(t.fake.runs.update.mock.calls[0]).toEqual([
      "run-WT-12",
      { heldBy: [], heldByPaths: [{ issue: "WT-8", paths: ["docs/a.md"] }, { issue: "WT-100", paths: ["docs/a.md"] }] },
    ]);
  });

  it("intersects the diff against a stacked base with the diff against main: a base that origin keeps after its merge has no new commits of main", async () => {
    const t = setup({
      open: [watchOf("WT-8")],
      remote: ["main", branchOf("WT-7"), branchOf("WT-8")],
      diffs: {
        [`${branchOf("WT-7")}...${branchOf("WT-8")}`]: ["docs/a.md", "unrelated.ts"],
        [`main...${branchOf("WT-8")}`]: ["docs/a.md", "packages/web/b.ts"],
      },
      runsOf: { "WT-8": [run({ issue: "WT-8", kind: "dev", status: "done", branch: branchOf("WT-8"), base: branchOf("WT-7") })] },
      issues: { "WT-12": { description: spec("unrelated.ts") }, "WT-14": { description: spec("docs/a.md", "packages/web/b.ts") } },
    });
    const check = t.order().check();
    expect((await check(queuedOf("WT-12"))).heldByPaths).toEqual([]);
    expect((await check(queuedOf("WT-14"))).heldByPaths).toEqual([{ issue: "WT-8", paths: ["docs/a.md"] }]);
  });

  // Watch Tower team NS with Linear team DEV (WT-1077): the open work of the run is of the team of the watch, not of the
  // prefix of its key, and a blocker of the Linear team DEV is a base.
  it("reads the open work of the team of the runner for a run of an issue of its Linear team, and stacks it on a blocker of that Linear team", async () => {
    const t = setup({
      open: [watchOf("DEV-993", { team: "NS" }), watchOf("DEV-994", { team: "WT" })],
      remote: ["main", branchOf("DEV-993"), branchOf("DEV-994"), branchOf("DEV-7")],
      diffs: { [branchOf("DEV-993")]: ["docs/a.md"], [branchOf("DEV-994")]: ["docs/b.md"] },
      issues: { "DEV-12": { description: spec("docs/"), blockers: [blocker("DEV-7"), blocker("OPS-3")] } },
      runsOf: { "DEV-7": [run({ issue: "DEV-7", kind: "dev", status: "done", branch: branchOf("DEV-7") })] },
    });
    const order = createOrder({ client: teamClient(t.client, "NS"), team: "NS", linear: t.linear, github: t.github, root: "/repo" });
    expect(await order.check()(queuedOf("DEV-12"))).toEqual({
      base: branchOf("DEV-7"),
      heldBy: [],
      heldByPaths: [{ issue: "DEV-993", paths: ["docs/"] }],
    });
  });

  it("logs one line when git cannot read the diff of open work for a reason other than a missing ref, and reads the Paths: line", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") }, "WT-993": { description: spec("docs/b.md") } } });
    t.github.branchFiles.mockRejectedValue(new Error("fatal: unable to read tree 1234abcd"));
    const lines: string[] = [];
    const order = createOrder({ client: t.client, team: "WT", linear: t.linear, github: t.github, root: "/repo", log: (l) => lines.push(l) });
    expect((await order.check()(queuedOf("WT-12"))).heldByPaths).toEqual([{ issue: "WT-993", paths: ["docs/"] }]);
    await order.check()(queuedOf("WT-12"));
    expect(lines).toEqual([
      `open work WT-993: git cannot read the diff of ${branchOf("WT-993")} against main, so its files are the Paths: line of the issue: fatal: unable to read tree 1234abcd`,
    ]);
    // A missing ref logs no line.
    const quiet: string[] = [];
    t.github.branchFiles.mockRejectedValue(new Error(`fatal: bad revision 'origin/${branchOf("WT-993")}'`));
    const missing = createOrder({ client: t.client, team: "WT", linear: t.linear, github: t.github, root: "/repo", log: (l) => quiet.push(l) });
    expect((await missing.check()(queuedOf("WT-12"))).heldByPaths).toEqual([{ issue: "WT-993", paths: ["docs/"] }]);
    expect(quiet).toEqual([]);
  });

  it("logs the line of each base once when git cannot read the diffs of stacked open work", async () => {
    const stacked = {
      open: [watchOf("WT-8")],
      remote: ["main", branchOf("WT-7"), branchOf("WT-8")],
      runsOf: { "WT-8": [run({ issue: "WT-8", kind: "dev", status: "done", branch: branchOf("WT-8"), base: branchOf("WT-7") })] },
      issues: { "WT-12": { description: spec("docs/") }, "WT-8": { description: spec("docs/b.md") } },
    };
    const lineOf = (base: string) =>
      `open work WT-8: git cannot read the diff of ${branchOf("WT-8")} against ${base}, so its files are the Paths: line of the issue: fatal: unable to read tree 1234abcd`;
    const polls = async (t: ReturnType<typeof setup>) => {
      const lines: string[] = [];
      const order = createOrder({ client: t.client, team: "WT", linear: t.linear, github: t.github, root: "/repo", log: (l) => lines.push(l) });
      for (let i = 0; i < 3; i++) expect((await order.check()(queuedOf("WT-12"))).heldByPaths).toEqual([{ issue: "WT-8", paths: ["docs/"] }]);
      return lines;
    };
    // Both diffs fail: one line for each base.
    const both = setup(stacked);
    both.github.branchFiles.mockRejectedValue(new Error("fatal: unable to read tree 1234abcd"));
    expect((await polls(both)).sort()).toEqual([lineOf(branchOf("WT-7")), lineOf("main")].sort());
    // Only the diff against main fails: one line.
    const main = setup(stacked);
    main.github.branchFiles.mockImplementation(async ({ base }: { base: string }) => {
      if (base === "main") throw new Error("fatal: unable to read tree 1234abcd");
      return ["docs/a.md"];
    });
    expect(await polls(main)).toEqual([lineOf("main")]);
  });

  it("holds a run whose issue has an earlier dev run with a branch on origin, and keeps the base of that run", async () => {
    const t = setup({
      ...openPr(),
      remote: ["main", branchOf("WT-993"), "greg/wt-12", branchOf("WT-7")],
      runsOf: { "WT-12": [run({ id: "dev-1", issue: "WT-12", kind: "dev", status: "failed", branch: "greg/wt-12", base: branchOf("WT-7") })] },
      issues: { "WT-12": { description: spec("docs/team-tokens.md") } },
    });
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    expect(await t.order().check()(queuedOf("WT-12"))).toEqual({ base: branchOf("WT-7"), heldBy: [], heldByPaths });
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.fake.runs.update.mock.calls).toEqual([["run-WT-12", { status: "queued", heldBy: [], heldByPaths }]]);
    expect(t.worktrees.ensureWorktree).not.toHaveBeenCalled();
  });

  it("puts the run back in the queue when a read of the open work fails at the claim, and does not fail it", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") } } });
    t.fake.inProgress.list.mockRejectedValue(new ApiRequestError(503, { error: "unavailable" }));
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.fake.runs.update.mock.calls).toEqual([["run-WT-12", { status: "queued" }]]);
    expect(t.worktrees.ensureWorktree).not.toHaveBeenCalled();
    expect(t.lines.filter((l) => l.startsWith("run run-WT-12:"))).toEqual([
      expect.stringMatching(/^run run-WT-12: the read of the open work failed, so the run goes back to the queue: /),
    ]);
  });

  it("fails the run at the fourth claim in a row whose read of the open work fails, and counts again after a read that succeeds", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") } } });
    t.fake.inProgress.list.mockRejectedValue(new ApiRequestError(503, { error: "unavailable" }));
    const claimed = () => t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    const writes = () => t.fake.runs.update.mock.calls.filter(([id]) => id === "run-WT-12").map(([, body]) => body);
    for (let i = 0; i < 3; i++) {
      claimed();
      await t.claimOnce();
    }
    expect(writes()).toEqual([{ status: "queued" }, { status: "queued" }, { status: "queued" }]);
    claimed();
    await t.claimOnce();
    expect(writes()[3]).toEqual(expect.objectContaining({ status: "failed", error: expect.stringContaining("unavailable") }));
    expect(t.worktrees.ensureWorktree).not.toHaveBeenCalled();
    // The failure dropped the count: the next claim of the run puts it back in the queue again.
    claimed();
    await t.claimOnce();
    expect(writes()[4]).toEqual({ status: "queued" });
    // A claim whose read succeeds clears the count: three more failed reads put the run back in the queue.
    t.fake.inProgress.list.mockImplementation(async () => t.state.open);
    claimed();
    await t.claimOnce();
    t.fake.inProgress.list.mockRejectedValue(new ApiRequestError(503, { error: "unavailable" }));
    t.fake.runs.update.mockClear();
    for (let i = 0; i < 3; i++) {
      claimed();
      await t.claimOnce();
    }
    expect(writes()).toEqual([{ status: "queued" }, { status: "queued" }, { status: "queued" }]);
  });

  it("reads the files of each open work once in a check of the queue", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") }, "WT-14": { description: spec("docs/") } } });
    t.state.queued = [queuedOf("WT-12"), queuedOf("WT-14")];
    await t.claimOnce();
    expect(t.pathWrites()).toHaveLength(2);
    expect(t.github.branchFiles).toHaveBeenCalledTimes(1);
  });

  it("does not hold a run for an open blocker of its issue: ADR 0018 stacks it on the branch of the blocker", async () => {
    const t = setup({
      ...openPr(),
      runsOf: { "WT-993": [run({ issue: "WT-993", kind: "dev", status: "done", branch: branchOf("WT-993") })] },
      issues: { "WT-12": { description: spec("docs/team-tokens.md"), blockers: [blocker("WT-993")] } },
    });
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    expect(t.pathWrites()).toEqual([]);
    expect(t.worktrees.ensureWorktree).toHaveBeenCalledWith(expect.objectContaining({ key: "WT-12", base: `origin/${branchOf("WT-993")}` }));
  });

  it("does not hold a run at its claim for an active dev run with no branch on origin that the API claimed after it", async () => {
    for (const [other, held] of [
      [at(11), false],
      [at(9), true],
    ] as const) {
      const t = setup({ open: [activeWork("WT-7", other)], issues: { "WT-12": { description: spec("docs/") }, "WT-7": { description: spec("docs/a.md") } } });
      t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10) }));
      await t.claimOnce();
      expect(t.worktrees.ensureWorktree).toHaveBeenCalledTimes(held ? 0 : 1);
      expect(t.pathWrites()).toEqual(held ? [["run-WT-12", { status: "queued", heldBy: [], heldByPaths: [{ issue: "WT-7", paths: ["docs/"] }] }]] : []);
    }
  });

  it("does not hold a forced run, and the check of the queue clears the hold of a run that the user forced", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") } } });
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/"] }];
    t.state.queued = [queuedOf("WT-12", { heldByPaths, forcedAt: at(5) })];
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-12"), status: "running", claimedAt: at(10), forcedAt: at(5) }));
    await t.claimOnce();
    expect(t.pathWrites()).toEqual([["run-WT-12", { heldBy: [], heldByPaths: [] }]]);
    expect(t.worktrees.ensureWorktree).toHaveBeenCalledWith(expect.objectContaining({ key: "WT-12" }));
  });

  it("does not hold a run that has a worktree (a resume or a restart)", async () => {
    const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/") } } });
    const r = queuedOf("WT-12", { worktree: "/repo/.worktrees/wt-12", branch: "greg/wt-12", base: null });
    expect(await t.order().of({ ...r, status: "running", claimedAt: at(10) }, { atClaim: true, description: spec("docs/") })).toEqual({
      base: null,
      heldBy: [],
      heldByPaths: [],
    });
    t.state.queued = [r];
    await t.claimOnce();
    expect(t.fake.runs.update).not.toHaveBeenCalled();
  });

  it("does not count a done watch, a watch of another team, the watch of the issue itself, or a PR that the merged check saw closed", async () => {
    const keys = ["WT-993", "NS-4", "WT-12", "WT-14"];
    const t = setup({
      open: [watchOf("WT-993", { doneAt: at(1) }), watchOf("NS-4"), watchOf("WT-12"), watchOf("WT-14")],
      remote: ["main", ...keys.map(branchOf)],
      diffs: Object.fromEntries(keys.map((k) => [branchOf(k), ["docs/a.md"]])),
      issues: { "WT-12": { description: spec("docs/") } },
    });
    const r = queuedOf("WT-12");
    expect((await t.order().check()(r)).heldByPaths).toEqual([{ issue: "WT-14", paths: ["docs/"] }]);
    expect((await t.order((id) => id === "w-WT-14").check()(r)).heldByPaths).toEqual([]);
  });

  // The test PR of the release checks never merges (ADR 0027): a hold for it would last for ever.
  it("does not hold a run for open work of the test watch (testPr)", async () => {
    const t = setup({
      open: [watchOf("WT-993", { testPr: true })],
      remote: ["main", branchOf("WT-993")],
      diffs: { [branchOf("WT-993")]: ["docs/a.md"] },
      issues: { "WT-12": { description: spec("docs/") } },
    });
    expect((await t.order().check()(queuedOf("WT-12"))).heldByPaths).toEqual([]);
  });

  describe("the check of the queue frees the run, and the claim starts it off origin/main", () => {
    const heldByPaths = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    const ends: [string, (w: InProgressWatch) => InProgressWatch][] = [
      ["the open PR merges", (w) => ({ ...w, prMergedAt: at(20) })],
      ["the watch ends", (w) => ({ ...w, doneAt: at(20) })],
      [
        "the dev run ends with no branch",
        (w) => ({ ...w, prUrl: null, branch: null, latestRun: run({ issue: "WT-993", kind: "dev", status: "failed", claimedAt: at(1) }) }),
      ],
    ];
    for (const [name, end] of ends) {
      it(name, async () => {
        const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/team-tokens.md") } } });
        t.state.open = t.state.open.map(end);
        const held = queuedOf("WT-12", { heldByPaths });
        t.state.queued = [held];
        t.fake.runs.claim.mockResolvedValueOnce(run({ ...held, status: "running", heldByPaths: [], claimedAt: at(30) }));
        await t.claimOnce();
        expect(t.fake.runs.update.mock.calls[0]).toEqual(["run-WT-12", { heldBy: [], heldByPaths: [] }]);
        expect(t.holds()).toEqual(["run run-WT-12: waits for no open work with the same paths"]);
        expect(t.worktrees.ensureWorktree).toHaveBeenCalledWith({
          key: "WT-12",
          runId: expect.any(String),
          branch: "greg/wt-12",
          fetched: true,
          signal: expect.any(AbortSignal),
          onStep: expect.any(Function),
        });
      });
    }

    it("the merged check saw the PR closed", async () => {
      const t = setup({ ...openPr(), issues: { "WT-12": { description: spec("docs/team-tokens.md") } } });
      expect((await t.order((id) => id === "w-WT-993").check()(queuedOf("WT-12", { heldByPaths }))).heldByPaths).toEqual([]);
    });
  });

  // The incident of 2026-11-27 (WT-1024): four PRs changed docs/team-tokens.md at the same time.
  it("replays the incident: the runs that declare the file of the open PR wait, the others run, and the merge frees the next", async () => {
    const tokens = spec("docs/team-tokens.md", "packages/api/test/");
    const t = setup({
      ...openPr(),
      issues: {
        "WT-993": { description: tokens },
        "WT-1017": { description: tokens },
        "WT-1018": { description: tokens },
        "WT-1019": { description: tokens },
        "WT-1020": { description: spec("packages/web/src/") },
      },
    });
    const waiting = ["WT-1017", "WT-1018", "WT-1019"];
    t.state.queued = [...waiting, "WT-1020"].map((k) => queuedOf(k));
    // The API claim skips the held runs: it gives WT-1020.
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-1020"), status: "running", claimedAt: at(10) }));
    await t.claimOnce();
    const byOpenPr = [{ issue: "WT-993", paths: ["docs/team-tokens.md"] }];
    expect(t.pathWrites()).toEqual(waiting.map((k) => [`run-${k}`, { heldBy: [], heldByPaths: byOpenPr }]));
    expect(t.worktrees.ensureWorktree.mock.calls.map(([input]) => input.key)).toEqual(["WT-1020"]);

    // The open PR merges, and origin deletes its branch. The other dev run has no branch on origin yet.
    t.fake.runs.update.mockClear();
    t.state.open = [watchOf("WT-993", { prMergedAt: at(20) }), activeWork("WT-1020", at(10))];
    t.state.remote = ["main"];
    t.state.queued = waiting.map((k) => queuedOf(k, { heldByPaths: byOpenPr }));
    t.fake.runs.claim.mockResolvedValueOnce(run({ ...queuedOf("WT-1017"), status: "running", claimedAt: at(30) }));
    await t.claimOnce();
    expect(t.pathWrites()).toEqual(waiting.map((k) => [`run-${k}`, { heldBy: [], heldByPaths: [] }]));
    expect(t.worktrees.ensureWorktree.mock.calls.map(([input]) => input.key)).toEqual(["WT-1020", "WT-1017"]);

    // The first freed run runs now: the next check holds the other two on it.
    t.fake.runs.update.mockClear();
    t.state.open = [activeWork("WT-1020", at(10)), activeWork("WT-1017", at(30))];
    t.state.queued = ["WT-1018", "WT-1019"].map((k) => queuedOf(k));
    await t.claimOnce();
    const byFirst = [{ issue: "WT-1017", paths: ["docs/team-tokens.md", "packages/api/test/"] }];
    expect(t.fake.runs.update.mock.calls).toEqual([
      ["run-WT-1018", { heldBy: [], heldByPaths: byFirst }],
      ["run-WT-1019", { heldBy: [], heldByPaths: byFirst }],
    ]);
    expect(t.holds()).toContain("run run-WT-1018: waits for WT-1017 (same paths: docs/team-tokens.md, packages/api/test/)");
  });
});

// The abort of the check of the queue during the diff of open work (WT-1160).
describe("an abort of the check of the queue during the diff of open work", () => {
  const STOP = new Error("the stop");
  // An open PR whose diff answers when gate resolves. WT-12 and WT-14 declare a path of the diff.
  function hung() {
    const t = setup({
      open: [watchOf("WT-993")],
      remote: ["main", branchOf("WT-993")],
      issues: { "WT-12": { description: spec("docs/") }, "WT-14": { description: spec("docs/") } },
    });
    const gate = deferred();
    t.github.branchFiles.mockImplementation(() => gate.promise.then(() => Promise.reject(new Error("fatal: unable to read tree 1234abcd"))));
    return { ...t, gate };
  }

  it("rejects the check at once with the reason, logs no line of a diff that git cannot read, and reads nothing more", async () => {
    const t = hung();
    const lines: string[] = [];
    const order = createOrder({ client: t.client, team: "WT", linear: t.linear, github: t.github, root: "/repo", log: (l) => lines.push(l) });
    const abort = new AbortController();
    const checked = order.check(abort.signal)(queuedOf("WT-12"));
    await vi.waitFor(() => expect(t.github.branchFiles).toHaveBeenCalled());
    abort.abort(STOP);
    // The diff has not answered: the check does not wait for it.
    await expect(checked).rejects.toBe(STOP);
    const gets = t.fake.issues.get.mock.calls.length;
    t.gate.resolve();
    await settled();
    // The diff fails after the abort: no line, and no read of the Paths: line of WT-993.
    expect(lines).toEqual([]);
    expect(t.fake.issues.get).toHaveBeenCalledTimes(gets);
  });

  it("the hold check writes no hold and logs no line, and does not check the next run", async () => {
    const t = hung();
    t.state.queued = [queuedOf("WT-12"), queuedOf("WT-14")];
    const abort = new AbortController();
    const claimed = t.runner.claim(abort.signal);
    await vi.waitFor(() => expect(t.github.branchFiles).toHaveBeenCalled());
    abort.abort(STOP);
    await claimed;
    t.gate.resolve();
    await settled();
    expect(t.fake.runs.update).not.toHaveBeenCalled();
    expect(t.lines.filter((l) => l.startsWith("run run-WT-") || l.includes("git cannot read"))).toEqual([]);
    expect(t.fake.issues.get).not.toHaveBeenCalledWith("WT-14");
  });
});
