import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Exec, spawnExec } from "../src/ops.ts";
import { createRemovalLog, pruneWorktrees, removalLine, removeWorktree } from "../src/worktree-removal.ts";
import { createWorktrees } from "../src/worktree.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const env = { ...process.env, ...GIT_ENV };
const SCRIPT = resolve(import.meta.dirname, "../../../scripts/worktree");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, stdio: "pipe" }).toString().trim();
}

// A bare origin with main, a clone of it as the repo, and a Makefile whose worktree target is scripts/worktree. The
// worktree .worktrees/<name> is on the branch <name>, pushed to origin, with the ignored files of a stack that is down.
function setup(name = "wt-1") {
  const dir = mkdtempSync(join(tmpdir(), "runner-removal-"));
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "clone", "--quiet", origin, repo);
  writeFileSync(join(repo, ".gitignore"), "/.worktrees/\n.env\n.data/\nnode_modules/\n");
  writeFileSync(join(repo, "Makefile"), `worktree:\n\t${SCRIPT}\n`);
  writeFileSync(join(repo, "README.md"), "first\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "first");
  git(repo, "push", "--quiet", "origin", "HEAD:main");
  const path = join(repo, ".worktrees", name);
  git(repo, "worktree", "add", "--quiet", "-b", name, path, "origin/main");
  writeFileSync(join(path, "feature.txt"), "feature\n");
  git(path, "add", "feature.txt");
  git(path, "commit", "--quiet", "-m", "feature");
  git(path, "push", "--quiet", "origin", `HEAD:${name}`);
  git(repo, "fetch", "--quiet", "origin");
  mkdirSync(join(path, ".data", "pg"), { recursive: true });
  mkdirSync(join(path, "node_modules", "x"), { recursive: true });
  writeFileSync(join(path, ".data", "pg", "data"), "db\n");
  writeFileSync(join(path, "node_modules", "x", "index.js"), "\n");
  writeFileSync(join(path, ".env"), "COMPOSE_PROJECT_NAME=x\n");
  return { repo, origin, path, name };
}

const registered = (repo: string) => git(repo, "worktree", "list", "--porcelain");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("removeWorktree in a real repo", () => {
  it("removes a clean worktree whose commits are on origin/<branch>, with its ignored files, and keeps the branch", async () => {
    const { repo, path, name } = setup();
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
    expect(existsSync(path)).toBe(false);
    expect(registered(repo)).not.toContain(path);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${name}`)).toBe(git(repo, "rev-parse", `origin/${name}`));
  }, 60_000);

  it("removes a worktree whose commits are only on origin/main", async () => {
    const { repo, path, name } = setup();
    git(path, "push", "--quiet", "origin", "HEAD:main");
    git(path, "push", "--quiet", "origin", "--delete", name);
    git(repo, "fetch", "--quiet", "--prune", "origin");
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
  }, 60_000);

  it("keeps a worktree with a change to a tracked file", async () => {
    const { repo, path } = setup();
    writeFileSync(join(path, "README.md"), "changed\n");
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "changes", files: ["README.md"] });
    expect(existsSync(join(path, "README.md"))).toBe(true);
  }, 60_000);

  it("keeps a worktree with an untracked file that is not ignored", async () => {
    const { repo, path } = setup();
    writeFileSync(join(path, "notes.md"), "notes\n");
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "changes", files: ["notes.md"] });
    expect(existsSync(path)).toBe(true);
  }, 60_000);

  it("keeps a worktree whose branch has commits on no branch of origin, with the count", async () => {
    const { repo, path } = setup();
    for (const n of [1, 2]) git(path, "commit", "--quiet", "--allow-empty", "-m", `local ${n}`);
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "unpushed", commits: 2 });
    expect(existsSync(path)).toBe(true);
  }, 60_000);

  it("keeps a path that is not in .worktrees/ of the repo, and runs no command", async () => {
    const { repo } = setup();
    const exec = vi.fn<Exec>();
    for (const dir of [repo, join(repo, ".worktrees"), join(repo, ".worktrees", ".."), join(repo, "..", "other")]) {
      expect(await removeWorktree(dir, { exec, repo, env })).toEqual({ status: "kept", reason: "outside" });
    }
    expect(exec).not.toHaveBeenCalled();
  }, 60_000);

  it("prunes the entry of a worktree directory that is gone", async () => {
    const { repo, path } = setup();
    execFileSync("rm", ["-rf", path]);
    expect(registered(repo)).toContain(path);
    expect((await pruneWorktrees({ exec: spawnExec, repo, env })).exitCode).toBe(0);
    expect(registered(repo)).not.toContain(path);
  }, 60_000);

  it("makes the worktree again with make worktree for a reopened watch, from the pushed branch", async () => {
    const { repo, path, name } = setup();
    const pushed = git(repo, "rev-parse", `origin/${name}`);
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
    await pruneWorktrees({ exec: spawnExec, repo, env });

    for (const [key, value] of Object.entries({ ...GIT_ENV, WORKTREE_SKIP_INSTALL: "1" })) vi.stubEnv(key, value);
    const worktrees = createWorktrees({ repo, base: "origin/main" });
    expect(await worktrees.ensureWorktree({ key: name.toUpperCase(), branch: name })).toBe(path);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(name);
    expect(git(path, "rev-parse", "HEAD")).toBe(pushed);
    expect(existsSync(join(path, "feature.txt"))).toBe(true);
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
  }, 60_000);
});

describe("removeWorktree with a fake exec", () => {
  const repo = "/repo";
  const path = "/repo/.worktrees/wt-1";
  function fake(results: Record<string, { exitCode: number; output: string }>) {
    return vi.fn<Exec>(async (file, args) => results[[file, ...args].join(" ")] ?? { exitCode: 0, output: "" });
  }

  it("runs the checks in the worktree and the removal in the repo, with no --force, no WATCHTOWER_RUN and a timeout", async () => {
    const exec = fake({ [`git rev-list --count HEAD --not --remotes=origin`]: { exitCode: 0, output: "0\n" } });
    expect(await removeWorktree(path, { exec, repo, env: { WATCHTOWER_RUN: "r1", PATH: "/bin" } })).toEqual({ status: "removed" });
    expect(exec.mock.calls.map(([file, args, { cwd }]) => [[file, ...args].join(" "), cwd])).toEqual([
      ["git status --porcelain", path],
      ["git rev-list --count HEAD --not --remotes=origin", path],
      [`git worktree remove ${path}`, repo],
    ]);
    for (const [, , options] of exec.mock.calls) {
      expect(options.env.WATCHTOWER_RUN).toBeUndefined();
      expect(options.timeout).toBeGreaterThan(0);
    }
  });

  it("keeps the worktree with the output of git when git worktree remove fails", async () => {
    const exec = fake({
      "git rev-list --count HEAD --not --remotes=origin": { exitCode: 0, output: "0\n" },
      [`git worktree remove ${path}`]: { exitCode: 128, output: "fatal: cannot remove a locked working tree\n" },
    });
    const result = await removeWorktree(path, { exec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "failed", output: "fatal: cannot remove a locked working tree" });
    expect(removalLine(path, result)).toBe(
      `worktree ${path}: not removed, git failed: fatal: cannot remove a locked working tree. The next sweep tries again.`,
    );
  });

  it("keeps the worktree and does not remove it when a check fails", async () => {
    const exec = fake({ "git status --porcelain": { exitCode: 128, output: "fatal: not a git repository\n" } });
    expect(await removeWorktree(path, { exec, repo, env })).toEqual({ status: "kept", reason: "failed", output: "fatal: not a git repository" });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe("createRemovalLog", () => {
  it("logs the same line of a worktree once, and again when it changes", () => {
    const log = vi.fn();
    const record = createRemovalLog(log);
    const dir = "/repo/.worktrees/wt-1";
    record(dir, { status: "kept", reason: "changes", files: ["a.ts"] });
    record(dir, { status: "kept", reason: "changes", files: ["a.ts"] });
    record("/repo/.worktrees/wt-2", { status: "kept", reason: "unpushed", commits: 3 });
    record(dir, { status: "kept", reason: "changes", files: ["a.ts", "b.ts"] });
    record(dir, { status: "removed" });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      `worktree ${dir}: kept, it has 1 changed or untracked files (a.ts).`,
      "worktree /repo/.worktrees/wt-2: kept, 3 commits of its branch are on no branch of origin.",
      `worktree ${dir}: kept, it has 2 changed or untracked files (a.ts, b.ts).`,
      `worktree ${dir}: removed.`,
    ]);
  });
});
