import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXEC_OUTPUT_MAX, type Exec, spawnExec } from "../src/ops.ts";
import { emptyTrash, pruneWorktrees, removalLine, removeWorktree, TRASH, TRASH_TIMEOUT_MS } from "../src/worktree-removal.ts";
import { createStackSweep } from "../src/stacks.ts";
import { createWorktrees } from "../src/worktree.ts";
import { run, watchWithRuns } from "./fakes.ts";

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

// A bare origin with main, a clone of it as the repo, and a Makefile: its worktree target is scripts/worktree, and its
// down target does nothing. The worktree .worktrees/<name> is on the branch <name>, pushed to origin, with the ignored
// files of a stack that is down.
// link: .worktrees is a symlink to this directory, as scripts/worktree allows.
function setup(name = "wt-1", link?: string) {
  const dir = mkdtempSync(join(tmpdir(), "runner-removal-"));
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "clone", "--quiet", origin, repo);
  writeFileSync(join(repo, ".gitignore"), "/.worktrees\n.env\n.data/\nnode_modules/\n");
  writeFileSync(join(repo, "Makefile"), `worktree:\n\t${SCRIPT}\nup:\n\ttrue\ndown:\n\ttrue\n`);
  writeFileSync(join(repo, "README.md"), "first\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "first");
  git(repo, "push", "--quiet", "origin", "HEAD:main");
  if (link) symlinkSync(link, join(repo, ".worktrees"));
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
  it("moves a clean worktree whose commits are on origin/<branch> to the trash, with its ignored files, and keeps the branch", async () => {
    const { repo, path, name } = setup();
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
    expect(existsSync(path)).toBe(false);
    const [moved, ...more] = readdirSync(join(repo, TRASH));
    expect(more).toEqual([]);
    expect(moved).toMatch(new RegExp(`^${name}-\\d+$`));
    expect(existsSync(join(repo, TRASH, moved!, ".data", "pg", "data"))).toBe(true);
    // The prune makes git forget the worktree, and the delete of the trash frees the disk.
    expect((await pruneWorktrees({ exec: spawnExec, repo, env })).exitCode).toBe(0);
    expect(registered(repo)).not.toContain(path);
    expect(git(repo, "worktree", "list")).not.toContain(name);
    expect((await emptyTrash({ exec: spawnExec, repo, env }))?.exitCode).toBe(0);
    expect(existsSync(join(repo, TRASH))).toBe(false);
    expect(await emptyTrash({ exec: spawnExec, repo, env })).toBeUndefined();
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${name}`)).toBe(git(repo, "rev-parse", `origin/${name}`));
  }, 60_000);

  it("removes the worktree in a sweep: git forgets it, the branch stays, and the trash is gone after the sweep", async () => {
    const { repo, path, name } = setup();
    const runs = [run({ id: "r1", watchId: "w1", issue: name.toUpperCase(), status: "done", worktree: path })];
    const watches = [{ ...watchWithRuns({ id: "w1", doneAt: "2026-11-01T00:00:00.000Z" }) }];
    const client = { runs: { listReadable: async () => ({ runs, unreadable: [] }), update: async () => run() }, watches: { list: async () => watches } };
    // A docker that is not there fails only the step of the orphans.
    const sweep = createStackSweep({ repo, keep: [repo], client, serial: (fn) => fn(), env, log: () => {} });
    await sweep.sweep();
    expect(existsSync(path)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(name);
    expect(existsSync(join(repo, TRASH))).toBe(false);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${name}`)).toBe(git(repo, "rev-parse", `origin/${name}`));
  }, 60_000);

  it("removes the worktree in a sweep when .worktrees is a symlink to another disk, and deletes the trash", async () => {
    // /dev/shm is a tmpfs, so a rename from it to a directory of the repo fails with EXDEV.
    const other = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "runner-removal-link-"));
    try {
      const { repo, path, name } = setup("wt-1", other);
      const runs = [run({ id: "r1", watchId: "w1", issue: name.toUpperCase(), status: "done", worktree: path })];
      const watches = [{ ...watchWithRuns({ id: "w1", doneAt: "2026-11-01T00:00:00.000Z" }) }];
      const client = { runs: { listReadable: async () => ({ runs, unreadable: [] }), update: async () => run() }, watches: { list: async () => watches } };
      const lines: string[] = [];
      const sweep = createStackSweep({ repo, keep: [repo], client, serial: (fn) => fn(), env, log: (m) => lines.push(m) });
      await sweep.sweep();
      expect(lines).toContain(`stacks: remove ${path}: done`);
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(other)).toEqual([]);
      expect(git(repo, "worktree", "list")).not.toContain(name);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps a locked worktree: git worktree prune keeps the entry of a locked worktree", async () => {
    const { repo, path } = setup();
    git(repo, "worktree", "lock", path);
    const result = await removeWorktree(path, { exec: spawnExec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "locked" });
    expect(existsSync(join(path, "feature.txt"))).toBe(true);
    expect(existsSync(join(repo, TRASH))).toBe(false);
    expect(removalLine(path, result)).toBe(`${path} stays: it is a locked git worktree. Unlock it with git worktree unlock`);
  }, 60_000);

  it("keeps the worktree with the error when the rename to the trash fails", async () => {
    const { repo, path } = setup();
    // A file in the place of the trash directory: the mkdir of the trash fails.
    writeFileSync(join(repo, TRASH), "");
    const result = await removeWorktree(path, { exec: spawnExec, repo, env });
    expect(result).toMatchObject({ status: "kept", reason: "failed", command: `rename ${path} to ${join(repo, TRASH)}` });
    expect(removalLine(path, result)).toMatch(new RegExp(`^rename ${path} to ${join(repo, TRASH)} failed: EEXIST: .*\\. The next sweep tries again$`));
    expect(existsSync(join(path, "feature.txt"))).toBe(true);
    expect(registered(repo)).toContain(path);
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

  it("keeps a worktree directory with no .git file, and does not move it", async () => {
    const { repo, path } = setup();
    execFileSync("rm", ["-f", join(path, ".git")]);
    const exec = vi.fn<Exec>(spawnExec);
    const result = await removeWorktree(path, { exec, repo, env });
    expect(result).toEqual({ status: "kept", reason: "not-a-worktree", top: repo });
    expect(exec.mock.calls.map(([, args]) => args.join(" "))).toEqual(["rev-parse --show-toplevel --absolute-git-dir"]);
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
    await emptyTrash({ exec: spawnExec, repo, env });
    expect(existsSync(path)).toBe(false);

    for (const [key, value] of Object.entries({ ...GIT_ENV, WORKTREE_SKIP_INSTALL: "1" })) vi.stubEnv(key, value);
    const worktrees = createWorktrees({ repo, base: "origin/main" });
    expect(await worktrees.ensureWorktree({ key: name.toUpperCase(), branch: name })).toBe(path);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(name);
    expect(git(path, "rev-parse", "HEAD")).toBe(pushed);
    expect(existsSync(join(path, "feature.txt"))).toBe(true);
    expect(await removeWorktree(path, { exec: spawnExec, repo, env })).toEqual({ status: "removed" });
  }, 60_000);
});

describe("scripts/worktree and the trash", () => {
  function make(repo: string, extra: Record<string, string>) {
    return spawnSync("make", ["worktree"], {
      cwd: repo,
      env: { ...env, WORKTREE_SKIP_INSTALL: "1", WORKTREE_SKIP_FETCH: "1", ...extra },
      encoding: "utf8",
    });
  }

  it("refuses NAME=.trash and a NAME in .trash/", () => {
    const { repo } = setup();
    for (const name of [".trash", ".trash/x"]) {
      const result = make(repo, { NAME: name });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`NAME '${name}' is in .worktrees/.trash, the trash of the runner.`);
    }
    expect(existsSync(join(repo, ".worktrees", ".trash"))).toBe(false);
  }, 60_000);

  it("does not take the ports of a .env in the trash, and takes the ports of a .env in another worktree", () => {
    const { repo, path } = setup();
    writeFileSync(join(path, ".env"), "WATCHTOWER_API_PORT=41111\nWATCHTOWER_WEB_PORT=41112\n");
    mkdirSync(join(repo, TRASH, "x"), { recursive: true });
    writeFileSync(join(repo, TRASH, "x", ".env"), "WATCHTOWER_API_PORT=42221\nWATCHTOWER_WEB_PORT=42222\n");
    // A node on PATH that logs the ports that the port pick of the script must not use, then runs the real node.
    const bin = mkdtempSync(join(tmpdir(), "runner-node-"));
    const log = join(bin, "avoid.log");
    const node = execFileSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "node"),
      `#!/usr/bin/env bash\nif [[ "$1" == -e ]]; then printf '%s\\n' "\${@:3}" >> ${log}; fi\nexec ${node} "$@"\n`,
      { mode: 0o755 },
    );
    const result = make(repo, { NAME: "wt-2", PATH: `${bin}:${process.env.PATH}` });
    expect(result.status, result.stderr).toBe(0);
    const avoid = readFileSync(log, "utf8").split("\n");
    expect(avoid).toEqual(expect.arrayContaining(["41111", "41112"]));
    expect(avoid).not.toContain("42221");
    expect(avoid).not.toContain("42222");
  }, 60_000);

  it("takes the ports of a .env in a worktree when .worktrees is a symlink", () => {
    const { path, repo } = setup("wt-1", mkdtempSync(join(tmpdir(), "runner-removal-link-")));
    writeFileSync(join(path, ".env"), "WATCHTOWER_API_PORT=43331\nWATCHTOWER_WEB_PORT=43332\n");
    const bin = mkdtempSync(join(tmpdir(), "runner-node-"));
    const log = join(bin, "avoid.log");
    const node = execFileSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "node"),
      `#!/usr/bin/env bash\nif [[ "$1" == -e ]]; then printf '%s\\n' "\${@:3}" >> ${log}; fi\nexec ${node} "$@"\n`,
      { mode: 0o755 },
    );
    const result = make(repo, { NAME: "wt-2", PATH: `${bin}:${process.env.PATH}` });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, "utf8").split("\n")).toEqual(expect.arrayContaining(["43331", "43332"]));
  }, 60_000);
});

describe("the .gitignore of the repo", () => {
  it("ignores .worktrees when it is a symlink to another directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-ignore-"));
    const repo = join(dir, "repo");
    git(dir, "init", "--quiet", repo);
    writeFileSync(join(repo, ".gitignore"), readFileSync(resolve(import.meta.dirname, "../../../.gitignore"), "utf8"));
    symlinkSync(mkdtempSync(join(tmpdir(), "runner-ignore-link-")), join(repo, ".worktrees"));
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("?? .gitignore");
  });
});

const STATUS = "git status --porcelain --untracked-files=all --ignore-submodules=none";
const TOP = "git rev-parse --show-toplevel --absolute-git-dir";

describe("removeWorktree with a fake exec", () => {
  const repo = "/repo";
  const path = "/repo/.worktrees/wt-1";
  function fake(results: Record<string, { exitCode: number; output: string }>) {
    return vi.fn<Exec>(async (file, args, { cwd }) => {
      const line = [file, ...args].join(" ");
      return results[line] ?? { exitCode: 0, output: line === TOP ? `${cwd}\n/repo/.git/worktrees/wt-1\n` : "" };
    });
  }

  it("runs the checks in the worktree, with no WATCHTOWER_RUN, the signal and a timeout, and moves the worktree", async () => {
    // The path does not exist: the checks pass, and the rename fails.
    const exec = fake({ [`git rev-list --count HEAD --not --remotes=origin`]: { exitCode: 0, output: "0\n" } });
    const signal = new AbortController().signal;
    const result = await removeWorktree(path, { exec, repo, env: { WATCHTOWER_RUN: "r1", PATH: "/bin" }, signal });
    expect(result).toMatchObject({ status: "kept", reason: "failed", command: `rename ${path} to /repo/${TRASH}` });
    expect(exec.mock.calls.map(([file, args, { cwd }]) => [[file, ...args].join(" "), cwd])).toEqual([
      [TOP, path],
      ["git status --porcelain --untracked-files=all --ignore-submodules=none", path],
      ["git rev-list --count HEAD --not --remotes=origin", path],
    ]);
    for (const [, , options] of exec.mock.calls) {
      expect(options.env.WATCHTOWER_RUN).toBeUndefined();
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.signal).toBe(signal);
    }
  });

  it("deletes the trash with rm -rf, with the signal, so that a stop kills the delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-trash-"));
    mkdirSync(join(dir, TRASH, "wt-1-1"), { recursive: true });
    const exec = fake({});
    const signal = new AbortController().signal;
    expect(await emptyTrash({ exec, repo: dir, env: { WATCHTOWER_RUN: "r1", PATH: "/bin" }, signal })).toEqual({ exitCode: 0, output: "" });
    expect(exec).toHaveBeenCalledExactlyOnceWith("rm", ["-rf", "--", join(dir, TRASH)], expect.objectContaining({ cwd: dir, signal, timeout: TRASH_TIMEOUT_MS }));
    expect(exec.mock.calls[0]![2].env.WATCHTOWER_RUN).toBeUndefined();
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
