import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_TEAM_SETTINGS, ReportRunner, TargetRepo, type TeamSettings, type UnmatchedPaths } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createUnmatchedPaths, type GitFn, unmatchedGlobs } from "../src/unmatched-paths.ts";
import { createWorktrees } from "../src/worktree.ts";
import { STACK_TARGETS } from "./fakes.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString().trim();

// A repo with a commit of the files at paths.
function repoWith(paths: string[]): string {
  const repo = mkdtempSync(join(tmpdir(), "unmatched-paths-"));
  git(repo, "init", "--quiet", "--initial-branch=main");
  commit(repo, paths, "first");
  return repo;
}

// An origin repo with a commit of the files at paths, and a clone of it: the primary checkout of the runner.
function cloneWith(paths: string[]): { origin: string; clone: string; cleanup: () => void } {
  const origin = repoWith(paths);
  const clone = mkdtempSync(join(tmpdir(), "unmatched-paths-clone-"));
  git(clone, "clone", "--quiet", origin, ".");
  return {
    origin,
    clone,
    cleanup: () => {
      rmSync(origin, { recursive: true, force: true });
      rmSync(clone, { recursive: true, force: true });
    },
  };
}

function commit(repo: string, paths: string[], message: string) {
  for (const path of paths) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `${path}\n`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
}

// Settings that the test can change, as a refresh changes them.
function settingsOf(over: Partial<TeamSettings>, versionId: string | null = "settings-v1") {
  const state = { current: { ...DEFAULT_TEAM_SETTINGS, ...over }, versionId };
  return { state, settings: { current: () => state.current, versionId: () => state.versionId } };
}

describe("unmatchedGlobs", () => {
  it("keeps the globs that match no file, in the order of the list, by globRegex as the merge check", () => {
    const files = ["packages/api/src/db/schema.ts", "Makefile", "docs/adrs/0001-x.md"];
    expect(unmatchedGlobs(["infra/**", "Makefile", "**/schema.ts", "docs/*.md", "docs/**/*.md", "gone"], files)).toEqual([
      "infra/**",
      "docs/*.md",
      "gone",
    ]);
    expect(unmatchedGlobs([], files)).toEqual([]);
    expect(unmatchedGlobs(["**"], [])).toEqual(["**"]);
  });
});

describe("createUnmatchedPaths", () => {
  it("gives both lists [] when each entry matches a file of the base ref", async () => {
    const repo = repoWith(["Makefile", "packages/api/drizzle/0001.sql", ".github/workflows/ci.yml"]);
    try {
      const { settings } = settingsOf({ mergeHoldPaths: ["Makefile", ".github/**"], fullReviewPaths: ["packages/*/drizzle/**"] });
      expect(await createUnmatchedPaths({ repo, base: "main", settings, env: gitEnv })()).toEqual({
        settingsVersionId: "settings-v1",
        mergeHoldPaths: [],
        fullReviewPaths: [],
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it("gives each entry that matches no file in its list, in the order of the list, and [] for an empty list", async () => {
    const repo = repoWith(["Makefile", "src/a.ts"]);
    try {
      const { settings } = settingsOf({ mergeHoldPaths: ["infra/**", "Makefile", "deploy/*.yml"], fullReviewPaths: [] }, null);
      expect(await createUnmatchedPaths({ repo, base: "main", settings, env: gitEnv })()).toEqual({
        settingsVersionId: null,
        mergeHoldPaths: ["infra/**", "deploy/*.yml"],
        fullReviewPaths: [],
      });
      const both = settingsOf({ mergeHoldPaths: [], fullReviewPaths: ["src/*.ts", "lib/**"] });
      expect(await createUnmatchedPaths({ repo, base: "main", settings: both.settings, env: gitEnv })()).toEqual({
        settingsVersionId: "settings-v1",
        mergeHoldPaths: [],
        fullReviewPaths: ["lib/**"],
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it("checks the new state on the next call after a new settings version and after a fetch that moves the base ref", async () => {
    const { origin, clone, cleanup } = cloneWith(["Makefile"]);
    try {
      const { state, settings } = settingsOf({ mergeHoldPaths: ["infra/**"], fullReviewPaths: ["Makefile"] });
      const check = createUnmatchedPaths({ repo: clone, base: "origin/main", settings, env: gitEnv });
      expect(await check()).toEqual({ settingsVersionId: "settings-v1", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] });
      // A fetch that moves origin/main to a commit with a file under infra/.
      commit(origin, ["infra/main.tf"], "infra");
      git(clone, "fetch", "--quiet");
      expect(await check()).toEqual({ settingsVersionId: "settings-v1", mergeHoldPaths: [], fullReviewPaths: [] });
      // A new settings version.
      state.current = { ...state.current, fullReviewPaths: ["Makefile", "docs/**"] };
      state.versionId = "settings-v2";
      expect(await check()).toEqual({ settingsVersionId: "settings-v2", mergeHoldPaths: [], fullReviewPaths: ["docs/**"] });
    } finally {
      cleanup();
    }
  }, 30_000);

  it("checks the files of the base ref, not the HEAD of the primary checkout", async () => {
    const { origin, clone, cleanup } = cloneWith(["Makefile"]);
    try {
      const { settings } = settingsOf({ mergeHoldPaths: ["infra/**"], fullReviewPaths: ["deploy/**"] });
      const check = createUnmatchedPaths({ repo: clone, base: "origin/main", settings, env: gitEnv });
      // origin/main has infra/main.tf after the fetch. The HEAD of the clone stays behind, with no file under infra/.
      commit(origin, ["infra/main.tf"], "infra");
      git(clone, "fetch", "--quiet");
      // The HEAD of the clone has a file under deploy/, and the working tree and the index have one more. origin/main has none.
      commit(clone, ["deploy/app.yml"], "deploy");
      mkdirSync(join(clone, "deploy"), { recursive: true });
      writeFileSync(join(clone, "deploy/added.yml"), "added\n");
      git(clone, "add", "deploy/added.yml");
      expect(await check()).toEqual({ settingsVersionId: "settings-v1", mergeHoldPaths: [], fullReviewPaths: ["deploy/**"] });
    } finally {
      cleanup();
    }
  }, 30_000);

  it("gives null and one log line for a base ref that the repo does not have", async () => {
    const repo = repoWith(["Makefile"]);
    try {
      const log = vi.fn();
      const { settings } = settingsOf({ mergeHoldPaths: ["infra/**"] });
      expect(await createUnmatchedPaths({ repo, base: "origin/main", settings, env: gitEnv, log })()).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toContain("git ls-tree of origin/main failed in");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it("gives null and one log line with the masked error when git ls-tree fails", async () => {
    const env = { ...gitEnv, GH_TOKEN: "ghp_secret" };
    const failing: GitFn = vi.fn(async () => {
      throw Object.assign(new Error("Command failed: git ls-tree -r -z --name-only origin/main"), { stderr: "fatal: bad token ghp_secret\n" });
    });
    const log = vi.fn();
    const { settings } = settingsOf({});
    const check = createUnmatchedPaths({ repo: "/repo", base: "origin/main", settings, git: failing, env, log });
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("git ls-tree of origin/main failed in /repo");
    expect(log.mock.calls[0]![0]).toContain("fatal: bad token [redacted]");
    expect(log.mock.calls[0]![0]).not.toContain("ghp_secret");
    // The same error on the next report: no new line.
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    // The git of the check reads the base ref, with the env without the secrets, at the repo.
    expect(failing).toHaveBeenCalledWith("git", ["ls-tree", "-r", "-z", "--name-only", "origin/main"], expect.objectContaining({ cwd: "/repo" }));
    expect(vi.mocked(failing).mock.calls[0]![2].env.GH_TOKEN).toBeUndefined();
  });

  it("logs the same error again after a call that succeeds, and logs a new error at once", async () => {
    const fail = (stderr: string) => Promise.reject(Object.assign(new Error("Command failed"), { stderr }));
    const git = vi
      .fn<GitFn>()
      .mockImplementationOnce(() => fail("fatal: no origin/main"))
      .mockImplementationOnce(async () => ({ stdout: "Makefile\0" }))
      .mockImplementationOnce(() => fail("fatal: no origin/main"))
      .mockImplementationOnce(() => fail("fatal: another error"));
    const log = vi.fn();
    const { settings } = settingsOf({ mergeHoldPaths: ["Makefile"], fullReviewPaths: [] });
    const check = createUnmatchedPaths({ repo: "/repo", base: "origin/main", settings, git, env: gitEnv, log });
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(await check()).toEqual({ settingsVersionId: "settings-v1", mergeHoldPaths: [], fullReviewPaths: [] });
    // The same error after the success: a new line.
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1]![0]).toContain("fatal: no origin/main");
    // Another error: a new line.
    expect(await check()).toBeNull();
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[2]![0]).toContain("fatal: another error");
  });

  it("gives null for a directory that is not a git repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "unmatched-paths-none-"));
    try {
      const log = vi.fn();
      const { settings } = settingsOf({});
      expect(await createUnmatchedPaths({ repo: dir, base: "origin/main", settings, env: { ...gitEnv, GIT_CEILING_DIRECTORIES: tmpdir() }, log })()).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the state of the target repo", () => {
  it("sends the check in targetRepo of each report, and null without a check", async () => {
    const a = { settingsVersionId: "settings-v1", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] };
    const b = { settingsVersionId: "settings-v2", mergeHoldPaths: [], fullReviewPaths: ["docs/**"] };
    const check = vi.fn<() => Promise<UnmatchedPaths | null>>().mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    const worktrees = createWorktrees({ repo: "/repo", base: "origin/main", log: () => {}, targets: async () => STACK_TARGETS, unmatchedPaths: check });
    // Each report runs the check again, and sends its new result.
    expect(await worktrees.targetRepo()).toEqual({ mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: a });
    expect(await worktrees.targetRepo()).toEqual({ mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: b });
    expect(check).toHaveBeenCalledTimes(2);
    const none = createWorktrees({ repo: "/repo", base: "origin/main", log: () => {}, targets: async () => STACK_TARGETS });
    expect((await none.targetRepo()).unmatchedPaths).toBeNull();
  });

  it("gives unmatchedPaths null for a report from an older runner", () => {
    const older = { mode: "stack", missing: [], error: null, worktreeFailure: null };
    expect(TargetRepo.parse(older).unmatchedPaths).toBeNull();
    expect(ReportRunner.parse({ claimStop: null, usageLimit: null, targetRepo: older }).targetRepo?.unmatchedPaths).toBeNull();
  });
});
