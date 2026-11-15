import { describe, expect, it } from "vitest";
import { globRegex, type MergeInput, mergeVerdict } from "./merge.ts";
import type { Review } from "./schemas.ts";

const HEAD = "a".repeat(40);
const ID = "00000000-0000-4000-8000-000000000000";
const AT = "2026-10-31T00:00:00.000Z";
const HOLD_PATHS = [
  "docs/adrs/**",
  ".github/**",
  ".devcontainer/**",
  "Makefile",
  "packages/api/migrations/**",
  "packages/contract/src/merge.ts",
  "packages/runner/src/gate.ts",
  "packages/runner/src/config.ts",
  "packages/runner/src/merge-check.ts",
];

type Finding = Review["findings"][number];

function finding(label: string, severity: Finding["severity"], status: Finding["status"]): Finding {
  return { id: ID, reviewId: ID, label, severity, path: "a.ts", line: 1, endLine: null, side: "RIGHT", scenario: "s", fix: "f", pinningTest: null, status, answers: [], verdicts: [], createdAt: AT };
}

function round(over: Partial<Review> = {}): Review {
  return { id: ID, repo: "o/r", pr: 1, headSha: HEAD, reviewerRunId: ID, coversSha: HEAD, findings: [], createdAt: AT, ...over };
}

// An input that passes each row: only autoMerge decides.
function input(over: Partial<Omit<MergeInput, "pr">> & { pr?: Partial<MergeInput["pr"]> } = {}): MergeInput {
  const { pr, ...rest } = over;
  return {
    checks: [{ name: "test", conclusion: "success" }],
    round: round(),
    reviewer: { status: "done", handedBack: false },
    ownCommits: [],
    files: ["packages/runner/src/runner.ts"],
    openQuestions: 0,
    config: { autoMerge: "rules", holdPaths: HOLD_PATHS },
    ...rest,
    pr: { base: "main", defaultBranch: "main", draft: false, state: "OPEN", headSha: HEAD, mergeable: true, ...pr },
  };
}

describe("mergeVerdict", () => {
  it("holds a PR that is not open", () => {
    expect(mergeVerdict(input({ pr: { state: "CLOSED" } }))).toEqual({ decision: "hold", reasons: ["the PR is closed"] });
    expect(mergeVerdict(input({ pr: { state: "MERGED" } }))).toEqual({ decision: "hold", reasons: ["the PR is merged"] });
  });

  it("holds a draft", () => {
    expect(mergeVerdict(input({ pr: { draft: true } }))).toEqual({ decision: "hold", reasons: ["the PR is a draft"] });
  });

  it("holds a draft PR whose newest round is not closed, as after a hand back (ADR 0039)", () => {
    const verdict = mergeVerdict(input({ pr: { draft: true }, round: round({ coversSha: null, findings: [finding("B1", "blocking", "open")] }) }));
    expect(verdict.decision).toBe("hold");
    expect(verdict.reasons).toEqual(expect.arrayContaining(["the PR is a draft", "the review round is not closed"]));
  });

  it("holds a PR whose base is not the default branch", () => {
    expect(mergeVerdict(input({ pr: { base: "release" } }))).toEqual({ decision: "hold", reasons: ["the base is release, not the default branch main"] });
    expect(mergeVerdict(input({ pr: { base: "main", defaultBranch: "trunk" } }))).toEqual({
      decision: "hold",
      reasons: ["the base is main, not the default branch trunk"],
    });
  });

  it("merges a PR into a default branch that is not main", () => {
    expect(mergeVerdict(input({ pr: { base: "trunk", defaultBranch: "trunk" } }))).toEqual({ decision: "merge", reasons: [] });
  });

  it("holds when the default branch is not known", () => {
    expect(mergeVerdict(input({ pr: { defaultBranch: "" } }))).toEqual({ decision: "hold", reasons: ["the default branch of the repo is not known"] });
  });

  it("holds a PR that touches a hold path, and names the files", () => {
    const files = ["docs/adrs/0020-x.md", "src/a.ts", ".github/workflows/ci.yml", "Makefile", "packages/api/migrations/0001.sql"];
    expect(mergeVerdict(input({ files }))).toEqual({
      decision: "hold",
      reasons: ["the PR touches hold paths: docs/adrs/0020-x.md, .github/workflows/ci.yml, Makefile, packages/api/migrations/0001.sql"],
    });
    expect(mergeVerdict(input({ files: ["docs/Makefile", "docs/adrs.md"] })).decision).toBe("merge");
  });

  it("holds a PR that touches no files, and a PR whose files are not known", () => {
    expect(mergeVerdict(input({ files: [] }))).toEqual({ decision: "hold", reasons: ["the PR touches no files"] });
    expect(mergeVerdict(input({ files: null as unknown as string[] }))).toEqual({ decision: "hold", reasons: ["the files of the PR are not known: null"] });
    expect(mergeVerdict(input({ files: "a.ts" as unknown as string[] }))).toEqual({ decision: "hold", reasons: ["the files of the PR are not known: a.ts"] });
    expect(mergeVerdict(input({ files: [3] as unknown as string[] }))).toEqual({ decision: "hold", reasons: ["the files of the PR are not known: 3"] });
  });

  it("holds a PR with no checks", () => {
    expect(mergeVerdict(input({ checks: [] }))).toEqual({ decision: "hold", reasons: ["the PR has no checks"] });
  });

  it("holds a PR with a failed check, and names the checks", () => {
    const checks: MergeInput["checks"] = [
      { name: "lint", conclusion: "neutral" },
      { name: "e2e", conclusion: "skipped" },
      { name: "test", conclusion: "failure" },
      { name: "build", conclusion: "timed_out" },
    ];
    expect(mergeVerdict(input({ checks }))).toEqual({ decision: "hold", reasons: ["checks failed: test (failure), build (timed_out)"] });
    for (const conclusion of ["cancelled", "action_required"] as const) {
      expect(mergeVerdict(input({ checks: [{ name: "test", conclusion }] })).decision).toBe("hold");
    }
    expect(mergeVerdict(input({ checks: [{ name: "test", conclusion: "stale" }] }))).toEqual({ decision: "hold", reasons: ["checks failed: test (stale)"] });
  });

  it("waits on a pending check", () => {
    const checks: MergeInput["checks"] = [{ name: "lint", conclusion: "success" }, { name: "test", conclusion: null }];
    expect(mergeVerdict(input({ checks }))).toEqual({ decision: "wait", reasons: ["checks pending: test"] });
  });

  it("holds a PR with conflicts", () => {
    expect(mergeVerdict(input({ pr: { mergeable: false } }))).toEqual({ decision: "hold", reasons: ["the PR has conflicts"] });
  });

  it("waits while GitHub computes mergeable", () => {
    expect(mergeVerdict(input({ pr: { mergeable: null } }))).toEqual({ decision: "wait", reasons: ["GitHub still computes whether the PR is mergeable"] });
  });

  it("waits with no round, or a round that is not closed", () => {
    expect(mergeVerdict(input({ round: null }))).toEqual({ decision: "wait", reasons: ["the PR has no review round"] });
    expect(mergeVerdict(input({ round: round({ coversSha: null }) }))).toEqual({ decision: "wait", reasons: ["the review round is not closed"] });
  });

  it("holds after a push after the review with changes of its own", () => {
    const covers = "b".repeat(40);
    expect(mergeVerdict(input({ round: round({ coversSha: covers }), ownCommits: [HEAD] }))).toEqual({
      decision: "hold",
      reasons: [`pushed after review: ${covers} → ${HEAD}`],
    });
  });

  it("does not hold a head that differs from the round only by merges of the base", () => {
    expect(mergeVerdict(input({ round: round({ coversSha: "b".repeat(40) }), ownCommits: [] }))).toEqual({ decision: "merge", reasons: [] });
  });

  it("holds after a push after the review when its own commits are not known", () => {
    const covers = "b".repeat(40);
    for (const ownCommits of [null, undefined, "x"] as unknown as Array<string[] | null>) {
      expect(mergeVerdict(input({ round: round({ coversSha: covers }), ownCommits }))).toEqual({
        decision: "hold",
        reasons: [`pushed after review: ${covers} → ${HEAD}, and the runner cannot read the commits between`],
      });
    }
  });

  it("holds on a blocking finding that is not accepted", () => {
    const findings = [finding("B1", "blocking", "open"), finding("B2", "blocking", "answered"), finding("B3", "blocking", "accepted")];
    expect(mergeVerdict(input({ round: round({ findings }) }))).toEqual({ decision: "hold", reasons: ["blocking findings not accepted: B1, B2"] });
  });

  it("holds on an open non-blocking finding, and passes an answered one", () => {
    const findings = [finding("N1", "non-blocking", "open"), finding("N2", "non-blocking", "answered"), finding("N3", "non-blocking", "accepted")];
    expect(mergeVerdict(input({ round: round({ findings }) }))).toEqual({ decision: "hold", reasons: ["non-blocking findings open: N1"] });
    expect(mergeVerdict(input({ round: round({ findings: findings.slice(1) }) })).decision).toBe("merge");
  });

  it("passes a round whose reviewer run is done with no hand back", () => {
    expect(mergeVerdict(input({ reviewer: { status: "done", handedBack: false } }))).toEqual({ decision: "merge", reasons: [] });
  });

  it("adds no reviewer reason without a round, also with no reviewer run", () => {
    for (const reviewer of [null, { status: "failed" as const, handedBack: false }]) {
      expect(mergeVerdict(input({ round: null, reviewer }))).toEqual({ decision: "wait", reasons: ["the PR has no review round"] });
    }
  });

  // A handoff run that closed the round and then crashed, or that the user stopped: the round is closed at the head.
  it("holds a round whose reviewer run failed", () => {
    expect(mergeVerdict(input({ reviewer: { status: "failed", handedBack: false } }))).toEqual({ decision: "hold", reasons: ["the reviewer run of the round failed"] });
  });

  it("holds a round whose reviewer run handed back the PR (ADR 0039)", () => {
    expect(mergeVerdict(input({ reviewer: { status: "done", handedBack: true } }))).toEqual({
      decision: "hold",
      reasons: ["the reviewer run of the round handed back the PR"],
    });
  });

  it("waits on a reviewer run that has not ended", () => {
    for (const status of ["queued", "running", "waiting", "interrupted"] as const) {
      expect(mergeVerdict(input({ reviewer: { status, handedBack: false } }))).toEqual({ decision: "wait", reasons: [`the reviewer run of the round is ${status}`] });
    }
  });

  it("holds a round whose reviewer run is a run of another watch", () => {
    expect(mergeVerdict(input({ reviewer: { otherWatch: true } }))).toEqual({ decision: "hold", reasons: ["the reviewer run of the round is a run of another watch"] });
  });

  it("holds a round whose reviewer run is not known", () => {
    const cast = <T>(value: unknown) => value as T;
    for (const reviewer of [null, undefined, { status: "lost", handedBack: false }, { status: "done" }, { status: "done", handedBack: "no" }, { otherWatch: false }, { otherWatch: "yes" }]) {
      expect(mergeVerdict(input({ reviewer: cast(reviewer) }))).toEqual({ decision: "hold", reasons: ["the reviewer run of the round is not known"] });
    }
  });

  it("waits on a question of the watch that waits", () => {
    expect(mergeVerdict(input({ openQuestions: 1 }))).toEqual({ decision: "wait", reasons: ["the watch has 1 question that waits"] });
    expect(mergeVerdict(input({ openQuestions: 2 })).reasons).toEqual(["the watch has 2 questions that wait"]);
  });

  it("holds a PR that passes each row when autoMerge is never", () => {
    expect(mergeVerdict(input({ config: { autoMerge: "never", holdPaths: HOLD_PATHS } }))).toEqual({ decision: "hold", reasons: ["auto_merge is never"] });
  });

  it("merges a PR that passes each row when autoMerge is rules", () => {
    expect(mergeVerdict(input())).toEqual({ decision: "merge", reasons: [] });
  });

  // The gatherer parses untyped gh JSON: a value that is not known-good does not merge.
  it("fails closed on a value that is not known-good", () => {
    const cast = <T>(value: unknown) => value as T;
    expect(mergeVerdict(input({ pr: { mergeable: cast("CONFLICTING") } }))).toEqual({ decision: "hold", reasons: ["the PR mergeable value is CONFLICTING, not true"] });
    expect(mergeVerdict(input({ pr: { mergeable: cast("UNKNOWN") } })).decision).not.toBe("merge");
    expect(mergeVerdict(input({ pr: { draft: cast(undefined) } }))).toEqual({ decision: "hold", reasons: ["the PR draft flag is undefined, not false"] });
    expect(mergeVerdict(input({ openQuestions: cast(undefined) }))).toEqual({ decision: "wait", reasons: ["the questions of the watch that wait are not known: undefined"] });
    expect(mergeVerdict(input({ openQuestions: Number.NaN }))).toEqual({ decision: "wait", reasons: ["the questions of the watch that wait are not known: NaN"] });
    expect(mergeVerdict(input({ openQuestions: -1 })).decision).toBe("wait");
    expect(mergeVerdict(input({ pr: { state: cast("open") } }))).toEqual({ decision: "hold", reasons: ["the PR state is open, not OPEN"] });
    expect(mergeVerdict(input({ config: { autoMerge: cast("always"), holdPaths: HOLD_PATHS } }))).toEqual({ decision: "hold", reasons: ["auto_merge is always, not rules"] });
    expect(mergeVerdict(input({ config: { autoMerge: cast(undefined), holdPaths: HOLD_PATHS } })).decision).toBe("hold");
  });

  it("lists each reason, and a hold reason wins over a wait reason", () => {
    expect(mergeVerdict(input({ pr: { draft: true, mergeable: null }, checks: [{ name: "test", conclusion: null }], openQuestions: 1 }))).toEqual({
      decision: "hold",
      reasons: ["the PR is a draft", "checks pending: test", "GitHub still computes whether the PR is mergeable", "the watch has 1 question that waits"],
    });
    expect(mergeVerdict(input({ round: null, openQuestions: 1 }))).toEqual({
      decision: "wait",
      reasons: ["the PR has no review round", "the watch has 1 question that waits"],
    });
  });

  it("does not add auto_merge is never to a wait", () => {
    expect(mergeVerdict(input({ round: null, config: { autoMerge: "never", holdPaths: HOLD_PATHS } }))).toEqual({
      decision: "wait",
      reasons: ["the PR has no review round"],
    });
  });
});

describe("globRegex", () => {
  it("matches ** across segments and * inside one", () => {
    expect(globRegex("docs/adrs/**").test("docs/adrs/a/b.md")).toBe(true);
    expect(globRegex("docs/adrs/**").test("docs/adrsx/a.md")).toBe(false);
    expect(globRegex("**/*.sql").test("a/b/c.sql")).toBe(true);
    expect(globRegex("**/*.sql").test("c.sql")).toBe(true);
    expect(globRegex("a/**/b").test("a/b")).toBe(true);
    expect(globRegex("a/**/b").test("a/x/y/b")).toBe(true);
    expect(globRegex("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globRegex("src/?.ts").test("src/a.ts")).toBe(true);
    expect(globRegex("compose.yaml").test("composexyaml")).toBe(false);
    expect(globRegex("compose.yaml").test("compose.yaml.orig")).toBe(false);
  });
});
