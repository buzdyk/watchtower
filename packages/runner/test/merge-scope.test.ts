import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HandoffShape, MERGE_SCOPE_COMMITS_MAX, type Review, type Run } from "@watchtower/contract";
import { createGitHub } from "../src/github.ts";
import { createHandoffShape, deltaLineCounts, mergeScopeSince, type OwnCommits } from "../src/handoff-shape.ts";
import type { BranchFile, HandoffAnswer, JevPort } from "../src/jev.ts";
import { review, run } from "./fakes.ts";

// The scope merge of a handoff run after merge runs (WT-895): the scope table of the issue.

const SINCE = "a".repeat(40);
// The own commits as GitHubPort.ownCommits gives them: the newest first.
const NEWEST_FIRST = ["c".repeat(40), "b".repeat(40)];
const OLDEST_FIRST = NEWEST_FIRST.toReversed();
const BRANCH: BranchFile[] = [{ path: "packages/runner/src/claim.ts", added: 300, removed: 10 }];
const DELTA: BranchFile[] = [{ path: "packages/runner/src/merge.ts", added: 6, removed: 2 }];
const input = {
  fullHandoff: false,
  worktree: "/wt",
  base: "origin/main",
  prBase: "main",
  since: SINCE as string | null,
  title: "Runner: the scope",
  description: "Scope the merge.",
};

function setup({
  own = NEWEST_FIRST,
  delta = DELTA,
  conflicts = false as boolean | Error,
  jev = true,
  answer = { model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.5 },
  reviewPaths = [] as string[],
}: {
  own?: string[] | null | Error;
  delta?: BranchFile[] | Error;
  conflicts?: boolean | Error;
  jev?: boolean;
  answer?: HandoffAnswer | Error;
  reviewPaths?: string[];
} = {}) {
  const port = {
    routing: vi.fn(),
    extraction: vi.fn(),
    injection: vi.fn(),
    handoff: vi.fn(async (_call: { files: BranchFile[] }) => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  } satisfies JevPort;
  const ownCommits = vi.fn<OwnCommits>(async () => {
    if (own instanceof Error) throw own;
    return own;
  });
  const deltaCounts = vi.fn(async (_worktree: string, _commits: string[], _base: string) => {
    if (delta instanceof Error) throw delta;
    return delta;
  });
  const headConflicts = vi.fn(async (_input: { worktree: string; base: string }) => {
    if (conflicts instanceof Error) throw conflicts;
    return conflicts;
  });
  const lineCounts = vi.fn(async () => ({ files: BRANCH, paths: BRANCH.map((f) => f.path) }));
  const lines: string[] = [];
  const pick = createHandoffShape({
    jev: jev ? port : undefined,
    reviewPaths: () => reviewPaths,
    thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }),
    lineCounts,
    ownCommits,
    deltaCounts,
    headConflicts,
    log: (m) => lines.push(m),
  });
  // Each shape of the pick is a shape that the api takes.
  const checked = async (over: Partial<typeof input> = {}) => HandoffShape.parse(await pick("run1", { ...input, ...over }));
  return { pick: checked, port, ownCommits, deltaCounts, headConflicts, lineCounts, lines };
}

describe("the scope of the pick of a handoff run (WT-895)", () => {
  it("watch.fullHandoff is true: shots and full with the reason user, no scope, and no git read", async () => {
    const { pick, ownCommits, deltaCounts, port } = setup();
    expect(await pick({ fullHandoff: true })).toMatchObject({ proof: "shots", proofReason: "user", review: "full", reviewReason: "user", mergeScope: null });
    expect(ownCommits).not.toHaveBeenCalled();
    expect(deltaCounts).not.toHaveBeenCalled();
    expect(port.handoff).not.toHaveBeenCalled();
  });

  it("no since: rules 2 to 4 on the whole branch, with no scope", async () => {
    const { pick, ownCommits, lineCounts, port } = setup();
    expect(await pick({ since: null })).toMatchObject({ proof: "output", review: "full", reviewReason: "jev-unsure", mergeScope: null });
    expect(ownCommits).not.toHaveBeenCalled();
    expect(lineCounts).toHaveBeenCalledWith("/wt", "origin/main");
    expect(port.handoff.mock.calls[0]![0].files).toEqual(BRANCH);
  });

  it("own commits: the scope with the commits oldest first, and rules 2 to 4 on the delta", async () => {
    const { pick, ownCommits, deltaCounts, lineCounts, port, lines } = setup();
    // The delta has 8 lines: the size rule gives skim, where the whole branch of 310 lines would not.
    expect(await pick()).toEqual({
      proof: "output",
      proofReason: "jev",
      review: "skim",
      reviewReason: "size",
      model: "jev-latest@1.14.0",
      pOutput: 0.9,
      pLight: 0.5,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 50,
      reviewPaths: [],
      mergeScope: { since: SINCE, commits: OLDEST_FIRST },
    });
    expect(ownCommits).toHaveBeenCalledWith({ worktree: "/wt", from: SINCE, base: "main" });
    expect(deltaCounts).toHaveBeenCalledWith("/wt", OLDEST_FIRST, "origin/main");
    // Jev gets the files of the delta, not of the branch.
    expect(port.handoff.mock.calls[0]![0].files).toEqual(DELTA);
    expect(lineCounts).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("own commits: rule 4 reads the paths of the delta", async () => {
    const delta = { reviewPaths: ["packages/runner/src/merge.ts"] };
    expect(await setup(delta).pick()).toMatchObject({ review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/merge.ts"] });
    // A path of the branch that is not in the delta does not match.
    expect(await setup({ reviewPaths: ["packages/runner/src/claim.ts"] }).pick()).toMatchObject({ review: "skim", reviewReason: "size", reviewPaths: [] });
  });

  it("own commits: a large delta goes to rule 3 as before", async () => {
    const delta = [{ path: "packages/runner/src/merge.ts", added: 60, removed: 0 }];
    expect(await setup({ delta }).pick()).toMatchObject({ review: "full", reviewReason: "jev-unsure", mergeScope: { since: SINCE, commits: OLDEST_FIRST } });
  });

  it("own commits and no JEV_API_TOKEN: shots and full with the reason no-jev, and the scope", async () => {
    const { pick, port } = setup({ jev: false });
    expect(await pick()).toMatchObject({ proofReason: "no-jev", reviewReason: "no-jev", mergeScope: { since: SINCE, commits: OLDEST_FIRST } });
    expect(port.handoff).not.toHaveBeenCalled();
  });

  it("own commits and a failed Jev call: the safe shape with the scope", async () => {
    const { pick, lines } = setup({ answer: new Error("Jev: HTTP 503") });
    expect(await pick()).toMatchObject({ proofReason: "no-jev", mergeScope: { since: SINCE, commits: OLDEST_FIRST } });
    expect(lines).toEqual(["run run1: jev handoff: Jev: HTTP 503. The handoff gets the safe shape."]);
  });

  it("no own commit: output and skim with the reason merge, with no Jev call and no delta read", async () => {
    for (const jev of [true, false]) {
      const { pick, port, deltaCounts, lineCounts } = setup({ own: [], jev });
      expect(await pick()).toEqual({
        proof: "output",
        proofReason: "merge",
        review: "skim",
        reviewReason: "merge",
        model: null,
        pOutput: null,
        pLight: null,
        outputThreshold: null,
        lightThreshold: null,
        skimMaxLines: null,
        reviewPaths: null,
        mergeScope: { since: SINCE, commits: [] },
      });
      expect(port.handoff).not.toHaveBeenCalled();
      expect(deltaCounts).not.toHaveBeenCalled();
      expect(lineCounts).not.toHaveBeenCalled();
    }
  });

  it("no own commit and a conflict of HEAD against origin/<prBase>, or a failed check: one log line, and rules 2 to 4 on the whole branch", async () => {
    for (const conflicts of [true, new Error("git merge-tree failed: boom")]) {
      const { pick, port, headConflicts, lineCounts, lines } = setup({ own: [], conflicts });
      expect(await pick()).toMatchObject({ proofReason: "jev", reviewReason: "jev-unsure", mergeScope: null });
      expect(headConflicts).toHaveBeenCalledWith({ worktree: "/wt", base: "main" });
      expect(lineCounts).toHaveBeenCalledWith("/wt", "origin/main");
      expect(port.handoff).toHaveBeenCalledWith({ title: input.title, description: input.description, files: BRANCH }, undefined);
      expect(lines).toEqual([
        conflicts === true
          ? `run run1: no own commit since ${SINCE}, but origin/main conflicts with HEAD. The handoff reviews the whole branch.`
          : `run run1: the conflict check of HEAD against origin/main: git merge-tree failed: boom. The handoff reviews the whole branch.`,
      ]);
    }
  });

  it("own commits and a conflict of HEAD against origin/<prBase>, or a failed check: one log line, no delta read, and the whole branch", async () => {
    for (const conflicts of [true, new Error("git merge-tree failed: boom")]) {
      const { pick, headConflicts, deltaCounts, lineCounts, port, lines } = setup({ conflicts });
      // The delta of 8 lines alone would give skim (size): the resolution of the conflict in step 0 is not in it.
      expect(await pick()).toMatchObject({ review: "full", reviewReason: "jev-unsure", mergeScope: null });
      expect(headConflicts).toHaveBeenCalledWith({ worktree: "/wt", base: "main" });
      expect(deltaCounts).not.toHaveBeenCalled();
      expect(lineCounts).toHaveBeenCalledWith("/wt", "origin/main");
      expect(port.handoff.mock.calls[0]![0].files).toEqual(BRANCH);
      expect(lines).toEqual([
        conflicts === true
          ? `run run1: 2 own commits since ${SINCE}, but origin/main conflicts with HEAD. The handoff reviews the whole branch.`
          : `run run1: the conflict check of HEAD against origin/main: git merge-tree failed: boom. The handoff reviews the whole branch.`,
      ]);
    }
  });

  it("own commits and no conflict check: no scope, and the whole branch", async () => {
    const ownCommits = vi.fn<OwnCommits>(async () => NEWEST_FIRST);
    const lineCounts = vi.fn(async () => ({ files: BRANCH, paths: BRANCH.map((f) => f.path) }));
    // The type requires headConflicts with ownCommits. At run time, a pick without it gives no scope.
    // @ts-expect-error ownCommits without headConflicts
    const pick = createHandoffShape({ jev: undefined, reviewPaths: () => [], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, ownCommits, log: () => {} });
    expect(await pick("run1", input)).toMatchObject({ mergeScope: null });
    expect(ownCommits).not.toHaveBeenCalled();
  });

  it("own commits null: one log line, and rules 2 to 4 on the whole branch", async () => {
    const { pick, lines, lineCounts } = setup({ own: null });
    expect(await pick()).toMatchObject({ review: "full", reviewReason: "jev-unsure", mergeScope: null });
    expect(lineCounts).toHaveBeenCalled();
    expect(lines).toEqual([
      `run run1: ${SINCE} is not on the first-parent chain of HEAD, or the worktree does not have it or origin/main. The handoff reviews the whole branch.`,
    ]);
  });

  it("a failed read of the own commits: one log line, and the whole branch", async () => {
    const { pick, lines } = setup({ own: new Error("git rev-list failed: bad object") });
    expect(await pick()).toMatchObject({ mergeScope: null, reviewReason: "jev-unsure" });
    expect(lines).toEqual([`run run1: the own commits since ${SINCE}: git rev-list failed: bad object. The handoff reviews the whole branch.`]);
  });

  it("a failed read of the delta: one log line, and the whole branch", async () => {
    const { pick, lines, port } = setup({ delta: new Error("git diff failed") });
    expect(await pick()).toMatchObject({ mergeScope: null, reviewReason: "jev-unsure" });
    expect(port.handoff.mock.calls[0]![0].files).toEqual(BRANCH);
    expect(lines).toEqual([`run run1: the delta since ${SINCE}: git diff failed. The handoff reviews the whole branch.`]);
  });

  it(`more than ${MERGE_SCOPE_COMMITS_MAX} own commits: one log line, and the whole branch`, async () => {
    const own = Array.from({ length: MERGE_SCOPE_COMMITS_MAX + 1 }, (_, i) => i.toString(16).padStart(40, "0"));
    const { pick, lines, deltaCounts } = setup({ own });
    expect(await pick()).toMatchObject({ mergeScope: null });
    expect(deltaCounts).not.toHaveBeenCalled();
    expect(lines).toEqual([`run run1: ${MERGE_SCOPE_COMMITS_MAX + 1} own commits since ${SINCE}, more than ${MERGE_SCOPE_COMMITS_MAX}. The handoff reviews the whole branch.`]);
    const atMax = own.slice(1);
    expect((await setup({ own: atMax }).pick()).mergeScope?.commits).toHaveLength(MERGE_SCOPE_COMMITS_MAX);
  });
});

describe("the since of the scope merge (WT-895)", () => {
  const OPENED = "2026-11-10T00:00:00.000Z";
  const at = (minute: number) => new Date(Date.parse(OPENED) + minute * 60_000).toISOString();
  const r = (id: string, kind: Run["kind"], status: Run["status"], minute = 10) => run({ id, kind, status, updatedAt: at(minute) });
  const round = (reviewerRunId: string, coversSha: string | null = SINCE): Review => ({ ...review(), reviewerRunId, coversSha, findings: [] });
  const DEV = r("dev1", "dev", "done");

  it("gives the head of the closed round of the last done handoff run when only merge runs ended done after it", () => {
    expect(mergeScopeSince([DEV, r("h1", "handoff", "done"), r("m1", "merge", "done")], [round("h1")], OPENED)).toBe(SINCE);
    // Two merge runs, and failed or queued runs of another kind, which did not end done.
    const runs = [DEV, r("h1", "handoff", "done"), r("m1", "merge", "done"), r("a1", "answer", "failed"), r("m2", "merge", "done"), r("h2", "handoff", "queued")];
    expect(mergeScopeSince(runs, [round("h1")], OPENED)).toBe(SINCE);
  });

  it("reads the round of the last done handoff run, the newest round first", () => {
    const other = "d".repeat(40);
    const runs = [DEV, r("h0", "handoff", "done"), r("h1", "handoff", "done"), r("m1", "merge", "done")];
    expect(mergeScopeSince(runs, [round("h1", other), round("h0")], OPENED)).toBe(other);
    expect(mergeScopeSince(runs, [round("h0")], OPENED)).toBeNull();
  });

  it("gives null with no done handoff run, or with no closed round of it", () => {
    expect(mergeScopeSince([DEV, r("m1", "merge", "done")], [], OPENED)).toBeNull();
    expect(mergeScopeSince([DEV, r("h1", "handoff", "failed"), r("m1", "merge", "done")], [round("h1")], OPENED)).toBeNull();
    expect(mergeScopeSince([DEV, r("h1", "handoff", "done"), r("m1", "merge", "done")], [round("h1", null)], OPENED)).toBeNull();
    expect(mergeScopeSince([DEV, r("h1", "handoff", "done"), r("m1", "merge", "done")], [], OPENED)).toBeNull();
  });

  it("gives null for a done handoff run of an earlier PR of the watch", () => {
    expect(mergeScopeSince([r("h1", "handoff", "done", -5), r("m1", "merge", "done")], [round("h1")], OPENED)).toBeNull();
  });

  it("with no prOpenedAt, counts each done handoff run", () => {
    expect(mergeScopeSince([r("h1", "handoff", "done", -5), r("m1", "merge", "done")], [round("h1")], null)).toBe(SINCE);
  });

  it("gives null when a run of another kind ended done after the handoff run", () => {
    for (const kind of ["dev", "answer", "scoping"] as const) {
      const runs = [DEV, r("h1", "handoff", "done"), r("m1", "merge", "done"), r("x1", kind, "done")];
      expect(mergeScopeSince(runs, [round("h1")], OPENED), kind).toBeNull();
    }
  });

  it("gives null when no merge run ended done after the handoff run", () => {
    expect(mergeScopeSince([DEV, r("h1", "handoff", "done")], [round("h1")], OPENED)).toBeNull();
    expect(mergeScopeSince([DEV, r("h1", "handoff", "done"), r("m1", "merge", "failed")], [round("h1")], OPENED)).toBeNull();
  });
});

// The line counts of the delta on a real repo: a conflicted merge with a resolution, and one fix commit, against
// `git show --remerge-diff` (git 2.36).
describe("the line counts of the delta on a real repo (WT-895)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

  // main: a.ts of 5 lines. feature changes line 3 and adds f.ts, and the handoff round covers it. main then changes line
  // 3 too, and adds m.ts. A merge run merges main with a conflict on line 3, and resolves it with both changes. Then a
  // fix commit changes f.ts. A clean merge of main after that adds n.ts: it has no changes of its own.
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "merge-scope-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" }).toString();
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    git("init", "-q", "-b", "main");
    write("a.ts", "1\n2\n3\n4\n5\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    write("a.ts", "1\n2\nfeature\n4\n5\n");
    write("f.ts", "f1\nf2\n");
    git("commit", "-q", "-am", "feature");
    git("add", ".");
    git("commit", "-q", "-m", "f.ts");
    const since = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "main");
    write("a.ts", "1\n2\nmain\n4\n5\n");
    write("m.ts", "m1\n");
    git("add", ".");
    git("commit", "-q", "-m", "main");
    git("checkout", "-q", "feature");
    try {
      git("merge", "-q", "main", "-m", "merge main");
    } catch {
      // The conflict on line 3 of a.ts: the resolution keeps both changes.
    }
    write("a.ts", "1\n2\nmain\nfeature\n4\n5\n");
    git("add", ".");
    git("commit", "-q", "--no-edit");
    const merge = git("rev-parse", "HEAD").trim();
    write("f.ts", "f1\nfixed\n");
    git("commit", "-q", "-am", "fix");
    const fix = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "main");
    write("n.ts", "n1\nn2\nn3\n");
    git("add", ".");
    git("commit", "-q", "-m", "main again");
    git("checkout", "-q", "feature");
    git("merge", "-q", "main", "-m", "merge main again");
    git("update-ref", "refs/remotes/origin/main", "main");
    return { dir, git, since, merge, fix };
  }

  // The added and removed lines of each path of `git show` with these flags, summed over the commits.
  const showCounts = (git: (...args: string[]) => string, commits: [string, string[]][]) => {
    const sums = new Map<string, { added: number; removed: number }>();
    for (const [sha, flags] of commits) {
      for (const line of git("show", ...flags, "--numstat", "--no-renames", "--format=", sha).split("\n").filter(Boolean)) {
        const [added, removed, path] = line.split("\t") as [string, string, string];
        const sum = sums.get(path) ?? { added: 0, removed: 0 };
        sums.set(path, { added: sum.added + Number(added), removed: sum.removed + Number(removed) });
      }
    }
    return [...sums].map(([path, counts]) => ({ path, ...counts })).sort((a, b) => (a.path < b.path ? -1 : 1));
  };

  it("counts the merge from its clean merge, as git show --remerge-diff, and the fix from its parent", async () => {
    const { dir, git, since, merge, fix } = repo();
    // The clean merge of main after the fix has no changes of its own.
    const own = await createGitHub({ env }).ownCommits({ cwd: dir, from: since, to: "HEAD", base: "main" });
    expect(own).toEqual([fix, merge]);
    const delta = await deltaLineCounts(dir, own!.toReversed(), "origin/main");
    expect(delta).toEqual(showCounts(git, [[merge, ["--remerge-diff"]], [fix, []]]));
    // The conflict of a.ts has 5 lines: the 3 markers and the 2 sides. The resolution keeps one side as it is: the remerge
    // diff removes the other 4 lines and adds 1. The clean part of the merge, m.ts, is not in the delta, nor is n.ts of
    // the clean merge.
    expect(delta).toEqual([
      { path: "a.ts", added: 1, removed: 4 },
      { path: "f.ts", added: 1, removed: 1 },
    ]);
  });

  it("sums the counts of a path over the commits, and gives null counts for a binary file", async () => {
    const { dir, git, since } = repo();
    writeFileSync(join(dir, "f.ts"), "f1\nfixed again\nf3\n");
    writeFileSync(join(dir, "logo.png"), Buffer.from([0, 1, 2, 3, 0, 255]));
    git("add", ".");
    git("commit", "-q", "-m", "second fix");
    const own = await createGitHub({ env }).ownCommits({ cwd: dir, from: since, to: "HEAD", base: "main" });
    expect(await deltaLineCounts(dir, own!.toReversed(), "origin/main")).toEqual([
      { path: "a.ts", added: 1, removed: 4 },
      { path: "f.ts", added: 3, removed: 2 },
      { path: "logo.png", added: null, removed: null },
    ]);
  });

  // The pick with the own commits of the runner (runner.ts) on the real repo.
  const realPick = (dir: string) => {
    const lines: string[] = [];
    const github = createGitHub({ env });
    const pick = createHandoffShape({
      jev: undefined,
      reviewPaths: () => [],
      thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }),
      ownCommits: ({ worktree, from, base }) => github.ownCommits({ cwd: worktree, from, to: "HEAD", base }),
      headConflicts: ({ worktree, base }) => github.headConflicts({ cwd: worktree, base }),
      log: (m) => lines.push(m),
    });
    return { lines, pick: (since: string) => pick("run1", { ...input, worktree: dir, since }) };
  };

  it("since HEAD, as after a merge run that pushed nothing: no own commit, the merge shape and no log line", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    expect(await createGitHub({ env }).ownCommits({ cwd: dir, from: head, to: "HEAD", base: "main" })).toEqual([]);
    const { pick, lines } = realPick(dir);
    expect(await pick(head)).toMatchObject({ proofReason: "merge", review: "skim", reviewReason: "merge", mergeScope: { since: head, commits: [] } });
    expect(lines).toEqual([]);
  });

  it("since HEAD, and origin/main moved with a change that conflicts with HEAD: one log line, and the whole branch", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "f.ts"), "f1\nmain\n");
    git("add", ".");
    git("commit", "-q", "-m", "main changes f.ts");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
    const { pick, lines } = realPick(dir);
    const shape = await pick(head);
    expect(shape).not.toMatchObject({ review: "skim", reviewReason: "merge" });
    expect(shape).toMatchObject({ proofReason: "no-jev", reviewReason: "no-jev", mergeScope: null });
    expect(lines).toEqual([`run run1: no own commit since ${head}, but origin/main conflicts with HEAD. The handoff reviews the whole branch.`]);
  });

  it("one own commit, and origin/main moved with a change that conflicts with HEAD: one log line, and the whole branch", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    writeFileSync(join(dir, "g.ts"), "g1\n");
    git("add", ".");
    git("commit", "-q", "-m", "small fix");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "f.ts"), "f1\nmain\n");
    git("add", ".");
    git("commit", "-q", "-m", "main changes f.ts");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
    const { pick, lines } = realPick(dir);
    expect(await pick(head)).toMatchObject({ proofReason: "no-jev", reviewReason: "no-jev", mergeScope: null });
    expect(lines).toEqual([`run run1: 1 own commit since ${head}, but origin/main conflicts with HEAD. The handoff reviews the whole branch.`]);
  });

  it("since HEAD, and origin/main moved with no conflict: the merge shape", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "o.ts"), "o1\n");
    git("add", ".");
    git("commit", "-q", "-m", "main adds o.ts");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
    const { pick, lines } = realPick(dir);
    expect(await pick(head)).toMatchObject({ review: "skim", reviewReason: "merge", mergeScope: { since: head, commits: [] } });
    expect(lines).toEqual([]);
  });

  it("an own merge of a branch that is not on origin/main: one log line, and the whole branch", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-b", "side");
    writeFileSync(join(dir, "side.ts"), "s1\n");
    git("add", ".");
    git("commit", "-q", "-m", "side");
    const side = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "side", "-m", "merge side");
    const merge = git("rev-parse", "HEAD").trim();
    const { pick, lines } = realPick(dir);
    expect(await pick(head)).toMatchObject({ mergeScope: null });
    expect(lines).toEqual([`run run1: the delta since ${head}: ${merge} merges ${side}, which is not on origin/main. The handoff reviews the whole branch.`]);
  });

  it("rejects an own merge of 3 parents", async () => {
    const { dir, git } = repo();
    const head = git("rev-parse", "HEAD").trim();
    for (const name of ["x", "y"]) {
      git("checkout", "-q", "-b", name, head);
      writeFileSync(join(dir, `${name}.ts`), `${name}\n`);
      git("add", ".");
      git("commit", "-q", "-m", name);
    }
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "x", "y", "-m", "octopus");
    const octopus = git("rev-parse", "HEAD").trim();
    const own = await createGitHub({ env }).ownCommits({ cwd: dir, from: head, to: "HEAD", base: "main" });
    expect(own).toEqual([octopus]);
    await expect(deltaLineCounts(dir, own!, "origin/main")).rejects.toThrow(`${octopus} is a merge of 3 parents`);
  });

  it("throws on a commit that git does not have", async () => {
    const { dir } = repo();
    await expect(deltaLineCounts(dir, ["0".repeat(40)], "origin/main")).rejects.toThrow();
  });
});
