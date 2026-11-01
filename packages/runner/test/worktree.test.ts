import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

  it("passes the base of the run to make, for a run stacked on its blocker", async () => {
    const { make, worktrees } = setup();
    await worktrees.ensureWorktree({ key: "WT-12", branch: "b", base: "origin/greg/wt-7" });
    expect(make.mock.calls[0]![2].env).toMatchObject({ NAME: "wt-12", BRANCH: "b", BASE: "origin/greg/wt-7" });
  });

  it("gives make WORKTREE_SKIP_FETCH=1 only when the caller fetched", async () => {
    vi.stubEnv("WORKTREE_SKIP_FETCH", "1");
    try {
      const { make, worktrees } = setup();
      await worktrees.ensureWorktree({ key: "WT-12", branch: "b", fetched: true });
      await worktrees.ensureWorktree({ key: "WT-13", branch: "c" });
      await worktrees.ensureWorktree({ key: "WT-14", branch: "d", fetched: false });
      expect(make.mock.calls.map(([, , { env }]) => env.WORKTREE_SKIP_FETCH)).toEqual(["1", undefined, undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs make once for a worktree that exists, and logs its WARN lines", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    // scripts/worktree prints no fetch WARN for a worktree that exists. The runner logs each WARN line that make prints.
    const warn = "WARN: a test line.";
    const make = vi.fn<ExecFn>(async () => ({
      stdout: `.worktrees/wt-12 exists: no change.\nWORKTREE=${path}\n`,
      stderr: `${warn}\n`,
    }));
    const log = vi.fn<(message: string) => void>();
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make, log });
    expect(await worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).toBe(path);
    expect(make).toHaveBeenCalledTimes(1);
    expect(make.mock.calls[0]![2].env).toMatchObject({ NAME: "wt-12", BRANCH: "b" });
    expect(log.mock.calls).toEqual([[`make worktree NAME=wt-12: ${warn}`]]);
  });

  it("fails with the bin message when make fails for a worktree that exists", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    const bins =
      `scripts/worktree: these bins of ${path} are not executable files:\n` +
      `  ${path}/node_modules/.bin/vitest\n` +
      `A command in the worktree then runs the bin of another checkout on PATH. ` +
      `Run pnpm install --frozen-lockfile in ${path} again.`;
    const make = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed: make worktree"), { stderr: `${bins}\n` });
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow(
      `make worktree NAME=wt-12 failed: ${bins}`,
    );
    expect(make).toHaveBeenCalledTimes(1);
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

  it("runs make two times in sequence for two calls on one issue", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const make = fakeMake(repo);
    let running = 0;
    let overlap = false;
    const exec = vi.fn<ExecFn>(async (file, args, options) => {
      overlap ||= running > 0;
      running++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return make(file, args, options);
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    const paths = await Promise.all([
      worktrees.ensureWorktree({ key: "WT-12", branch: "b" }),
      worktrees.ensureWorktree({ key: "WT-12", branch: "b" }),
    ]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(overlap).toBe(false);
    expect(paths).toEqual([join(repo, ".worktrees", "wt-12"), join(repo, ".worktrees", "wt-12")]);
  });

  it("runs make worktree after the end of a removal, as the removal of the sweep", async () => {
    const { repo, make, worktrees } = setup();
    let end!: () => void;
    const removal = worktrees.removal(join(repo, ".worktrees", "wt-12"), () => new Promise<void>((resolve) => (end = resolve)));
    const ensured = worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(make).not.toHaveBeenCalled();
    end();
    await removal;
    await ensured;
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("present waits for a removal that runs", async () => {
    const { repo, worktrees } = setup();
    const dir = join(repo, ".worktrees", "wt-12");
    mkdirSync(dir, { recursive: true });
    let end!: () => void;
    const removal = worktrees.removal(
      dir,
      () => new Promise<void>((resolve) => (end = () => (rmSync(dir, { recursive: true }), resolve()))),
    );
    const present = worktrees.present(`${dir}/`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    end();
    await removal;
    expect(await present).toBe(false);
    mkdirSync(dir);
    expect(await worktrees.present(dir)).toBe(true);
  });

  it("present waits for a removal that waits in the queue behind a make worktree", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const make = fakeMake(repo);
    let release!: () => void;
    const exec = vi.fn<ExecFn>(async (file, args, options) => {
      await new Promise<void>((resolve) => (release = resolve));
      return make(file, args, options);
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    const dir = join(repo, ".worktrees", "wt-12");
    mkdirSync(dir, { recursive: true });
    const ensured = worktrees.ensureWorktree({ key: "WT-13", branch: "b" });
    const removal = worktrees.removal(dir, async () => rmSync(dir, { recursive: true }));
    const present = worktrees.present(dir);
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    release();
    await Promise.all([ensured, removal]);
    expect(await present).toBe(false);
  });

  it("present resolves while a make worktree of another key is still running", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const exec = vi.fn<ExecFn>(() => new Promise(() => {}));
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    const dir = join(repo, ".worktrees", "wt-12");
    mkdirSync(dir, { recursive: true });
    void worktrees.ensureWorktree({ key: "WT-13", branch: "b" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    const timeout = new Promise((resolve) => setTimeout(() => resolve("waits"), 200));
    expect(await Promise.race([worktrees.present(dir), timeout])).toBe(true);
  });

  it("present waits for a make worktree of the same key, also when git made the directory", async () => {
    const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
    const dir = join(repo, ".worktrees", "wt-12");
    const exec = vi.fn<ExecFn>(() => {
      mkdirSync(dir, { recursive: true });
      return new Promise(() => {});
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    void worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    const timeout = new Promise((resolve) => setTimeout(() => resolve("waits"), 200));
    expect(await Promise.race([worktrees.present(dir), timeout])).toBe("waits");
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
