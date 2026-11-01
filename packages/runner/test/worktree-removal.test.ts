import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXEC_OUTPUT_MAX, type Exec, spawnExec } from "../src/ops.ts";
import { pruneWorktrees, REMOVE_TIMEOUT_MS, removalLine, removeWorktree } from "../src/worktree-removal.ts";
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
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "changes", files: ["README.md"], cut: false });
    expect(existsSync(join(path, "README.md"))).toBe(true);
  }, 60_000);

  it("keeps a worktree with an untracked file that is not ignored", async () => {
    const { repo, path } = setup();
    writeFileSync(join(path, "notes.md"), "notes\n");
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "changes", files: ["notes.md"], cut: false });
    expect(existsSync(path)).toBe(true);
  }, 60_000);

  it("keeps a worktree with an untracked file when the config of the repo hides the untracked files", async () => {
    const { repo, path } = setup();
    git(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(path, "notes.md"), "notes\n");
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "changes", files: ["notes.md"], cut: false });
    expect(existsSync(join(path, "notes.md"))).toBe(true);
  }, 60_000);

  it("keeps a worktree whose branch has commits on no branch of origin, with the count", async () => {
    const { repo, path } = setup();
    for (const n of [1, 2]) git(path, "commit", "--quiet", "--allow-empty", "-m", `local ${n}`);
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "kept", reason: "unpushed", commits: 2 });
    expect(existsSync(path)).toBe(true);
  }, 60_000);

  it("keeps a worktree directory with no .git file, and does not run git worktree remove", async () => {
    const { repo, path } = setup();
    execFileSync("rm", ["-f", join(path, ".git")]);
    const exec = vi.fn<Exec>(spawnExec);
    const result = await removeWorktree(path, { exec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "not-a-worktree", top: repo });
    expect(exec.mock.calls.map(([, args]) => args.join(" "))).toEqual(["rev-parse --show-toplevel"]);
    expect(existsSync(join(path, "feature.txt"))).toBe(true);
    expect(removalLine(path, result)).toBe(`${path} stays: it is not a git worktree, git in it finds ${repo}. Remove it by hand`);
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

const STATUS = "git status --porcelain --untracked-files=all --ignore-submodules=none";

describe("removeWorktree with a fake exec", () => {
  const repo = "/repo";
  const path = "/repo/.worktrees/wt-1";
  function fake(results: Record<string, { exitCode: number; output: string }>) {
    return vi.fn<Exec>(async (file, args, { cwd }) => {
      const line = [file, ...args].join(" ");
      return results[line] ?? { exitCode: 0, output: line === "git rev-parse --show-toplevel" ? `${cwd}\n` : "" };
    });
  }

  it("runs the checks in the worktree and the removal in the repo, with no --force, no WATCHTOWER_RUN and a timeout", async () => {
    const exec = fake({ [`git rev-list --count HEAD --not --remotes=origin`]: { exitCode: 0, output: "0\n" } });
    const signal = new AbortController().signal;
    expect(await removeWorktree(path, { exec, repo, env: { WATCHTOWER_RUN: "r1", PATH: "/bin" }, signal })).toEqual({ status: "removed" });
    expect(exec.mock.calls.map(([file, args, { cwd }]) => [[file, ...args].join(" "), cwd])).toEqual([
      ["git rev-parse --show-toplevel", path],
      ["git status --porcelain --untracked-files=all --ignore-submodules=none", path],
      ["git rev-list --count HEAD --not --remotes=origin", path],
      [`git worktree remove ${path}`, repo],
    ]);
    for (const [, , options] of exec.mock.calls) {
      expect(options.env.WATCHTOWER_RUN).toBeUndefined();
      expect(options.timeout).toBeGreaterThan(0);
    }
    // A stop of the sweep kills a check, but not git worktree remove: a kill in the middle of the delete breaks the worktree.
    expect(exec.mock.calls.slice(0, -1).every(([, , options]) => options.signal === signal)).toBe(true);
    const remove = exec.mock.calls.at(-1)![2];
    expect(remove.signal).toBeUndefined();
    expect(remove.timeout).toBe(REMOVE_TIMEOUT_MS);
    expect(REMOVE_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it("keeps the worktree with the output of git when git worktree remove fails", async () => {
    const exec = fake({
      "git rev-list --count HEAD --not --remotes=origin": { exitCode: 0, output: "0\n" },
      [`git worktree remove ${path}`]: { exitCode: 128, output: "fatal: cannot remove a locked working tree\n" },
    });
    const result = await removeWorktree(path, { exec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "failed", command: `git worktree remove ${path}`, output: "fatal: cannot remove a locked working tree" });
    expect(removalLine(path, result)).toBe(
      `git worktree remove ${path} failed: fatal: cannot remove a locked working tree. The next sweep tries again`,
    );
  });

  it("keeps the worktree when the count of commits is not a number", async () => {
    const exec = fake({});
    expect(await removeWorktree(path, { exec, repo, env })).toEqual({
      status: "kept",
      reason: "failed",
      command: `git rev-list --count HEAD --not --remotes=origin in ${path}`,
      output: "no output",
    });
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it("keeps the worktree and does not remove it when a check fails", async () => {
    const exec = fake({ [STATUS]: { exitCode: 128, output: "fatal: bad config\n" } });
    const result = await removeWorktree(path, { exec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "failed", command: `${STATUS} in ${path}`, output: "fatal: bad config" });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(removalLine(path, result)).toBe(`${STATUS} in ${path} failed: fatal: bad config. The next sweep tries again`);
  });

  it("does not log a part of a path, and says at least, when exec cut the output of git status", async () => {
    // The end of a long output: the first line starts in the middle of the path src/very/long/name.ts.
    const whole = Array.from({ length: 2000 }, (_, i) => `?? src/very/long/name-${i}.ts`).join("\n") + "\n";
    const output = whole.slice(-EXEC_OUTPUT_MAX);
    const exec = fake({ [STATUS]: { exitCode: 0, output } });
    const result = await removeWorktree(path, { exec, repo, env });
    const lines = output.split("\n").filter((l) => l !== "");
    expect(lines[0]!.startsWith("?? ")).toBe(false);
    expect(result).toMatchObject({ status: "kept", reason: "changes", cut: true, files: lines.slice(1).map((l) => l.slice(3)) });
    const line = removalLine(path, result);
    expect(line).toMatch(new RegExp(`^${path} stays: it has at least ${lines.length} changed or untracked files \\(src/very/long/name-\\d+\\.ts, `));
    expect(line).not.toContain(lines[0]!.slice(3));
  });
});
