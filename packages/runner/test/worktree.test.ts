import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createWorktrees, repoRoot, type ExecFn } from "../src/worktree.ts";

// A stand-in for `make worktree`: it makes the directory scripts/worktree would make.
function fakeMake(repo: string) {
  return vi.fn<ExecFn>(async (_file, _args, { env }) => {
    mkdirSync(join(repo, ".worktrees", env.NAME!), { recursive: true });
    return { stdout: "", stderr: "" };
  });
}

function setup(exec?: ExecFn) {
  const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
  const make = fakeMake(repo);
  const worktrees = createWorktrees({ repo, base: "origin/main", exec: exec ?? make });
  return { repo, make, worktrees };
}

describe("ensureWorktree", () => {
  it("runs make worktree with the lower-case key, the branch and the base", async () => {
    const { repo, make, worktrees } = setup();
    const path = await worktrees.ensureWorktree({ key: "WT-12", branch: "greg/wt-12-store" });
    expect(path).toBe(join(repo, ".worktrees", "wt-12"));
    expect(make).toHaveBeenCalledTimes(1);
    const [file, args, options] = make.mock.calls[0]!;
    expect([file, args, options.cwd]).toEqual(["make", ["worktree"], repo]);
    expect(options.env).toMatchObject({ NAME: "wt-12", BRANCH: "greg/wt-12-store", BASE: "origin/main" });
  });

  it("reuses a worktree that exists without make", async () => {
    const { repo, make, worktrees } = setup();
    mkdirSync(join(repo, ".worktrees", "wt-12"), { recursive: true });
    const path = await worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    expect(path).toBe(join(repo, ".worktrees", "wt-12"));
    expect(make).not.toHaveBeenCalled();
  });

  it("uses the worktree that make reports, when the branch is checked out under another name", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const other = join(repo, ".worktrees", "greg-store");
    mkdirSync(other, { recursive: true });
    const make = vi.fn<ExecFn>(async () => ({
      stdout: `scripts/worktree\nThe branch b is checked out in ${other}: no change.\nWORKTREE=${other}\n`,
      stderr: "",
    }));
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
    expect(await worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).toBe(other);
  });

  it("logs each WARN line of a make that succeeds, with the worktree name", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    const warn = "WARN: b and origin/b have diverged; the worktree uses the local branch.";
    const fetchWarn = "WARN: git fetch origin failed or took too long; the script uses the refs that it has.";
    const make = vi.fn<ExecFn>(async () => ({
      stdout: `WORKTREE=${path}\n`,
      stderr: `${fetchWarn}\nfatal: other text\n${warn}\n`,
    }));
    const log = vi.fn<(message: string) => void>();
    const exists = (p: string) => p !== path || make.mock.calls.length > 0;
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make, exists, log });
    expect(await worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).toBe(path);
    expect(log.mock.calls).toEqual([
      [`make worktree NAME=wt-12: ${fetchWarn}`],
      [`make worktree NAME=wt-12: ${warn}`],
    ]);
  });

  it("fails when the worktree that make reports does not exist", async () => {
    const { repo, worktrees } = setup(
      vi.fn<ExecFn>(async () => ({ stdout: "WORKTREE=/no/such/dir\n", stderr: "" })),
    );
    mkdirSync(join(repo, ".worktrees"), { recursive: true });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow(
      "did not create /no/such/dir",
    );
  });

  it("runs make once for two calls on one issue", async () => {
    const { make, worktrees } = setup();
    await Promise.all([
      worktrees.ensureWorktree({ key: "WT-12", branch: "b" }),
      worktrees.ensureWorktree({ key: "WT-12", branch: "b" }),
    ]);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("reports the stderr of a failed make", async () => {
    const failing = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "scripts/worktree: no free ports found.\n" });
    });
    const { worktrees } = setup(failing);
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow(
      "make worktree NAME=wt-12 failed: scripts/worktree: no free ports found.",
    );
  });

  it("fails when make leaves no worktree", async () => {
    const { worktrees } = setup(vi.fn<ExecFn>(async () => ({ stdout: "", stderr: "" })));
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow(
      "did not create",
    );
  });
});

describe("repoRoot", () => {
  it("is the parent of the common git dir", async () => {
    const exec = vi.fn<ExecFn>(async () => ({ stdout: "/srv/app/.git\n", stderr: "" }));
    expect(await repoRoot(exec, {})).toBe("/srv/app");
    expect(exec.mock.calls[0]![1]).toEqual(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  });

  it("uses WATCHTOWER_REPO when it is set", async () => {
    const exec = vi.fn<ExecFn>();
    expect(await repoRoot(exec, { WATCHTOWER_REPO: "/srv/other" })).toBe("/srv/other");
    expect(exec).not.toHaveBeenCalled();
  });
});
