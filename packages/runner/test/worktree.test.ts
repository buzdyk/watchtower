import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTeamToken } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createWorktrees, releaseRepo, repoRoot, type ExecFn, WORKTREE_KILL_GRACE_MS, WORKTREE_TIMEOUT_MS } from "../src/worktree.ts";
import { readMakeTargets } from "../src/makefile.ts";
import { deferred } from "./fakes.ts";

// A temp repo whose Makefile has the targets of a repo in stack mode.
function tempRepo(makefile = "worktree:\nup:\ndown:\n"): string {
  const repo = mkdtempSync(join(tmpdir(), "runner-repo-"));
  writeFileSync(join(repo, "Makefile"), makefile);
  return repo;
}

// A stand-in for `make worktree`: it makes the directory scripts/worktree would make.
function fakeMake(repo: string) {
  return vi.fn<ExecFn>(async (_file, _args, { env }) => {
    mkdirSync(join(repo, ".worktrees", env.NAME!), { recursive: true });
    return { stdout: "", stderr: "" };
  });
}

function setup(exec?: ExecFn) {
  const repo = tempRepo();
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
    const repo = tempRepo();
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

  // make worktree needs no token of the runner: the runner fetches first (docs/target-repo.md).
  it("runs make worktree with no token of the runner, and masks a WARN line and a failure that print a token", async () => {
    const repo = tempRepo();
    const tokens = { GH_TOKEN: "gh-secret-1", GITHUB_TOKEN: "ghs-secret-5", LINEAR_TOKEN: "lin-secret-2", WATCHTOWER_TOKEN: "wt-secret-3", JEV_API_TOKEN: "jev-secret-4" };
    const env = { PATH: "/bin", ...tokens };
    const printed = Object.values(tokens).join(" ");
    let fail = false;
    const make = vi.fn<ExecFn>(async (_file, _args, { env: makeEnv }) => {
      if (fail) throw Object.assign(new Error("Command failed: make worktree"), { stderr: `scripts/worktree: ${printed}\n` });
      mkdirSync(join(repo, ".worktrees", makeEnv.NAME!), { recursive: true });
      return { stdout: "", stderr: `WARN: ${printed}\n` };
    });
    const log = vi.fn<(message: string) => void>();
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make, log, env });
    await worktrees.ensureWorktree({ key: "WT-12", branch: "b", fetched: true });
    const makeEnv = make.mock.calls[0]![2].env;
    for (const key of Object.keys(tokens)) expect(makeEnv[key], key).toBeUndefined();
    expect(makeEnv).toMatchObject({ PATH: "/bin", NAME: "wt-12", WORKTREE_SKIP_FETCH: "1" });
    fail = true;
    const error = await worktrees.ensureWorktree({ key: "WT-13", branch: "c" }).catch((err: Error) => err.message);
    expect(log.mock.calls).toHaveLength(1);
    const text = `${log.mock.calls[0]![0]}\n${error}`;
    expect(text).toContain("make worktree NAME=wt-12: WARN: [redacted]");
    expect(text).toContain("make worktree NAME=wt-13 failed: scripts/worktree: [redacted]");
    for (const value of Object.values(tokens)) expect(text).not.toContain(value);
  });

  // A make worktree that hangs, for example in a side repo, must not block the serial queue.
  it("fails a make worktree that does not end in WORKTREE_TIMEOUT_MS, and runs the next make in the queue", async () => {
    vi.useFakeTimers();
    try {
      const repo = tempRepo();
      const done = fakeMake(repo);
      const make = vi.fn<ExecFn>((file, args, options) => (options.env.NAME === "wt-12" ? new Promise(() => {}) : done(file, args, options)));
      const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
      const hung = worktrees.ensureWorktree({ key: "WT-12", branch: "b" }).catch((err: Error) => err.message);
      const next = worktrees.ensureWorktree({ key: "WT-13", branch: "c" });
      // The read of the Makefile is real I/O: make starts after it.
      await vi.waitFor(() => expect(make).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(WORKTREE_TIMEOUT_MS + WORKTREE_KILL_GRACE_MS);
      expect(make.mock.calls.map(([, , o]) => [o.env.NAME, o.timeout])).toEqual([["wt-12", WORKTREE_TIMEOUT_MS]]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await hung).toBe("make worktree NAME=wt-12 did not end in 10 min (WORKTREE_TIMEOUT_MS): the runner killed it, and the run fails.");
      expect(await next).toBe(join(repo, ".worktrees", "wt-13"));
      expect(make.mock.calls.map(([, , o]) => o.env.NAME)).toEqual(["wt-12", "wt-13"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // The default exec kills make and its child processes at the timeout, as the sweep kills make down.
  it("kills a real make worktree and its child processes at the timeout", async () => {
    const repo = tempRepo("worktree:\n\tsleep 30 & echo $$! > child.pid; wait\nup:\ndown:\n");
    const worktrees = createWorktrees({ repo, base: "origin/main", timeout: 300 });
    const started = Date.now();
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow(
      "make worktree NAME=wt-12 did not end in 0.3 s (WORKTREE_TIMEOUT_MS): the runner killed it, and the run fails.",
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(readFileSync(join(repo, "child.pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  });

  it("fails with the bin message when make fails for a worktree that exists", async () => {
    const repo = tempRepo();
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
    const repo = tempRepo();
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
    const repo = tempRepo();
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    const warn = "WARN: b and origin/b have diverged; the worktree uses the local branch.";
    const fetchWarn = "WARN: git fetch origin failed (fatal: unable to access origin); the script uses the refs that it has.";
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
    const repo = tempRepo();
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

  it("runs make worktree after the end of a slot of serial, as the slot of the sweep", async () => {
    const { make, worktrees } = setup();
    let end!: () => void;
    const slot = worktrees.serial(() => new Promise<void>((resolve) => (end = resolve)));
    const ensured = worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(make).not.toHaveBeenCalled();
    end();
    await slot;
    await ensured;
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("present does not wait for a slot of serial: a resume waits for the slot of the sweep before present", async () => {
    const { repo, worktrees } = setup();
    const dir = join(repo, ".worktrees", "wt-12");
    mkdirSync(dir, { recursive: true });
    void worktrees.serial(() => new Promise<void>(() => {}));
    const timeout = new Promise((resolve) => setTimeout(() => resolve("waits"), 200));
    expect(await Promise.race([worktrees.present(dir), timeout])).toBe(true);
  });

  it("present resolves while a make worktree of another key is still running", async () => {
    const repo = tempRepo();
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
    const repo = tempRepo();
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

  it("present waits for a make worktree of the same key, also when git made the directory and the repo is a symlink", async () => {
    // WATCHTOWER_REPO is a symlink, and scripts/worktree reports the real path of the worktree.
    const real = tempRepo();
    const link = join(mkdtempSync(join(tmpdir(), "runner-link-")), "repo");
    symlinkSync(real, link);
    const dir = join(real, ".worktrees", "wt-12");
    const exec = vi.fn<ExecFn>(() => {
      mkdirSync(dir, { recursive: true });
      return new Promise(() => {});
    });
    const worktrees = createWorktrees({ repo: link, base: "origin/main", exec });
    void worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    const timeout = new Promise((resolve) => setTimeout(() => resolve("waits"), 200));
    expect(await Promise.race([worktrees.present(dir), timeout])).toBe("waits");
  });

  it("present waits for a make worktree when the repo is the real path and present gets the path through a symlink of the repo", async () => {
    const real = tempRepo();
    const link = join(mkdtempSync(join(tmpdir(), "runner-link-")), "repo");
    symlinkSync(real, link);
    const exec = vi.fn<ExecFn>(() => {
      mkdirSync(join(real, ".worktrees", "wt-12"), { recursive: true });
      return new Promise(() => {});
    });
    const worktrees = createWorktrees({ repo: real, base: "origin/main", exec });
    void worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    const timeout = new Promise((resolve) => setTimeout(() => resolve("waits"), 200));
    expect(await Promise.race([worktrees.present(join(link, ".worktrees", "wt-12")), timeout])).toBe("waits");
  });

  it("present waits for a make worktree when .worktrees is a symlink", async () => {
    const repo = tempRepo();
    const target = mkdtempSync(join(tmpdir(), "runner-worktrees-"));
    symlinkSync(target, join(repo, ".worktrees"));
    const dir = join(target, "wt-12");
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

  it("present does not wait for a make worktree of a directory of the same name outside .worktrees", async () => {
    const repo = tempRepo();
    const other = join(mkdtempSync(join(tmpdir(), "runner-other-")), "wt-12");
    mkdirSync(other);
    const exec = vi.fn<ExecFn>(() => new Promise(() => {}));
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    void worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    expect(await worktrees.present(other)).toBe(true);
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

// True when the promise has settled, after the pending I/O and microtasks.
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return done;
}

// The stop of a run during its make worktree (WT-709).
describe("ensureWorktree with the signal of the stop of the run", () => {
  it("a stop while the make waits in the queue: make does not start, the call rejects with the reason, and the next slot starts", async () => {
    const repo = tempRepo();
    const done = fakeMake(repo);
    const first = deferred();
    const exec = vi.fn<ExecFn>(async (file, args, options) => {
      if (options.env.NAME === "wt-11") await first.promise;
      return done(file, args, options);
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    const running = worktrees.ensureWorktree({ key: "WT-11", branch: "a" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    const stop = new AbortController();
    const onStep = vi.fn();
    const waiting = worktrees.ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal, onStep });
    const next = worktrees.ensureWorktree({ key: "WT-13", branch: "c" });
    stop.abort("stopped by the user");
    // The call rejects at once, while the first make still runs.
    await expect(waiting).rejects.toBe("stopped by the user");
    first.resolve();
    expect(await running).toBe(join(repo, ".worktrees", "wt-11"));
    expect(await next).toBe(join(repo, ".worktrees", "wt-13"));
    expect(exec.mock.calls.map(([, , o]) => o.env.NAME)).toEqual(["wt-11", "wt-13"]);
    // The make that waits is not the make worktree step of the log line of a runner stop.
    expect(onStep).not.toHaveBeenCalled();
  });

  it("a stop while make runs: the exec gets the abort, the call rejects after the exec settles, and only then does the next make start", async () => {
    const repo = tempRepo();
    const done = fakeMake(repo);
    const exited = deferred();
    let signal: AbortSignal | undefined;
    const exec = vi.fn<ExecFn>(async (file, args, options) => {
      if (options.env.NAME !== "wt-12") return done(file, args, options);
      signal = options.signal;
      await exited.promise;
      throw new Error("Command failed: make worktree exited with 143");
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec });
    const stop = new AbortController();
    const onStep = vi.fn();
    const call = worktrees.ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal, onStep });
    const next = worktrees.ensureWorktree({ key: "WT-13", branch: "c" });
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    stop.abort("stopped by the user");
    expect(signal).toBe(stop.signal);
    // The step of the log line of a runner stop: make runs, and the abort sends it SIGTERM.
    expect(onStep.mock.calls).toEqual([[{ name: "the read of the Makefile", signal: null }], [{ name: "make worktree", signal: "SIGTERM" }]]);
    expect(await isSettled(call)).toBe(false);
    // present waits for the make of the worktree until it exits.
    expect(await isSettled(worktrees.present(join(repo, ".worktrees", "wt-12")))).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
    exited.resolve();
    // The reason of the stop, not the error of make.
    await expect(call).rejects.toBe("stopped by the user");
    expect(await next).toBe(join(repo, ".worktrees", "wt-13"));
  });

  it("a stop while the Makefile is read: the step of the log line is the read of the Makefile, and make does not start", async () => {
    const repo = tempRepo();
    const exec = vi.fn<ExecFn>();
    const read = deferred();
    const targets = async () => {
      await read.promise;
      return readMakeTargets(repo);
    };
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, targets });
    const stop = new AbortController();
    const onStep = vi.fn();
    const call = worktrees.ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal, onStep });
    await vi.waitFor(() => expect(onStep).toHaveBeenCalled());
    stop.abort("stopped by the user");
    expect(onStep).toHaveBeenCalledExactlyOnceWith({ name: "the read of the Makefile", signal: null });
    read.resolve();
    await expect(call).rejects.toBe("stopped by the user");
    expect(exec).not.toHaveBeenCalled();
  });

  it("at WORKTREE_TIMEOUT_MS, waits WORKTREE_KILL_GRACE_MS for the exit of make, not KILL_GRACE_MS", async () => {
    vi.useFakeTimers();
    try {
      const repo = tempRepo();
      const done = fakeMake(repo);
      // make ends 20 s after its timeout: in the undo of scripts/worktree.
      const exec = vi.fn<ExecFn>(async (file, args, options) => {
        await new Promise((resolve) => setTimeout(resolve, WORKTREE_TIMEOUT_MS + 20_000));
        return done(file, args, options);
      });
      const worktrees = createWorktrees({ repo, base: "origin/main", exec });
      const call = worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
      await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(WORKTREE_TIMEOUT_MS + 20_000);
      expect(await call).toBe(join(repo, ".worktrees", "wt-12"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills a real make worktree and its child processes at a stop, in the session of the runner, waits longer than KILL_GRACE_MS for its undo, and rejects after make exits", { timeout: 15_000 }, async () => {
    // The undo takes 3 s: longer than KILL_GRACE_MS, so the SIGKILL of the default grace would cut it.
    const recipe = [
      "worktree:",
      "\tps -o sid= -p $$$$ > sid.txt",
      "\tsleep 30 & echo $$! > child.pid; trap 'sleep 3; echo undone > undo.txt; exit 143' TERM; wait",
      "up:",
      "down:",
      "",
    ].join("\n");
    const repo = tempRepo(recipe);
    const worktrees = createWorktrees({ repo, base: "origin/main" });
    const stop = new AbortController();
    const call = worktrees.ensureWorktree({ key: "WT-12", branch: "b", signal: stop.signal });
    await vi.waitFor(() => expect(readFileSync(join(repo, "child.pid"), "utf8")).toMatch(/\d/), { timeout: 5_000 });
    const sid = readFileSync(join(repo, "sid.txt"), "utf8").trim();
    const ours = execFileSync("ps", ["-o", "sid=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
    expect(sid).toBe(ours);
    const started = Date.now();
    stop.abort("stopped by the user");
    await expect(call).rejects.toBe("stopped by the user");
    // The trap of the recipe ran before the call rejected: the undo of scripts/worktree gets its time.
    expect(readFileSync(join(repo, "undo.txt"), "utf8")).toBe("undone\n");
    expect(Date.now() - started).toBeLessThan(WORKTREE_KILL_GRACE_MS);
    const pid = Number(readFileSync(join(repo, "child.pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  });
});

// The contract of a target repo (docs/target-repo.md), with fake Makefiles.
describe("ensureWorktree and the targets of the repo", () => {
  it("runs make worktree in a repo with worktree only", async () => {
    const repo = tempRepo("worktree:\n\tscripts/worktree\n");
    const make = fakeMake(repo);
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
    expect(await worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).toBe(join(repo, ".worktrees", "wt-12"));
    expect(make).toHaveBeenCalledOnce();
  });

  it.each([
    ["only up", "worktree:\nup:\n", `The Makefile of REPO misses the make targets down.`],
    ["only down", "worktree:\ndown:\n", `The Makefile of REPO misses the make targets up.`],
    ["no worktree", "up:\ndown:\n", `The Makefile of REPO misses the make targets worktree.`],
    ["no worktree and only up", "up:\n", `The Makefile of REPO misses the make targets worktree, down.`],
    ["no Makefile", null, `REPO has no Makefile, so it misses the make targets worktree.`],
  ])("fails before make worktree in a repo with %s, and names the missing targets and the doc", async (_name, makefile, error) => {
    const repo = makefile === null ? mkdtempSync(join(tmpdir(), "runner-repo-")) : tempRepo(makefile);
    const make = fakeMake(repo);
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
    const ensuring = worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    await expect(ensuring).rejects.toThrow(error.replace("REPO", repo));
    await expect(ensuring).rejects.toThrow("See docs/target-repo.md of Watch Tower.");
    expect(make).not.toHaveBeenCalled();
  });

  it("reads the Makefile again before each make worktree", async () => {
    const repo = tempRepo("worktree:\nup:\n");
    const make = fakeMake(repo);
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: make });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow("misses the make targets down");
    writeFileSync(join(repo, "Makefile"), "worktree:\nup:\ndown:\n");
    await worktrees.ensureWorktree({ key: "WT-12", branch: "b" });
    expect(make).toHaveBeenCalledOnce();
  });
});

// The state of the target repo in the runner report, and a make worktree that breaks the contract (WT-1059).
describe("targetRepo", () => {
  const stack = { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null };

  // The porcelain of git worktree list: the main checkout, and the worktree at path on branch.
  const porcelain = (repo: string, path: string, branch: string) =>
    `worktree ${repo}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\nworktree ${path}\nHEAD ${"b".repeat(40)}\nbranch refs/heads/${branch}\n\n`;

  // A repo with a ready worktree of branch b at .worktrees/wt-12: git lists it, and it has its .git.
  function readyRepo() {
    const repo = tempRepo();
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".git"), "gitdir: x\n");
    const git = vi.fn<ExecFn>(async () => ({ stdout: porcelain(repo, path, "b"), stderr: "" }));
    return { repo, path, git };
  }

  const failing = (code = 2) =>
    vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "scripts/worktree: no bins.\n", exitCode: code });
    });

  it("gives the mode of the Makefile: stack, no-stack, partial with the missing targets, and partial with no Makefile", async () => {
    for (const [makefile, state] of [
      ["worktree:\nup:\ndown:\n", stack],
      ["worktree:\n", { ...stack, mode: "no-stack" }],
      ["worktree:\nup:\n", { ...stack, mode: "partial", missing: ["down"] }],
      ["down:\n", { ...stack, mode: "partial", missing: ["worktree", "up"] }],
    ] as const) {
      const worktrees = createWorktrees({ repo: tempRepo(makefile), base: "origin/main", exec: vi.fn<ExecFn>() });
      expect(await worktrees.targetRepo(), makefile).toEqual(state);
    }
    const repo = tempRepo();
    rmSync(join(repo, "Makefile"));
    expect(await createWorktrees({ repo, base: "origin/main" }).targetRepo()).toEqual({ ...stack, mode: "partial", missing: ["worktree"] });
  });

  it("gives unreadable with the masked error of the read when the Makefile does not read", async () => {
    const repo = tempRepo();
    rmSync(join(repo, "Makefile"));
    mkdirSync(join(repo, "Makefile"));
    const env = { GH_TOKEN: "gh-secret-1" };
    const worktrees = createWorktrees({ repo, base: "origin/main", env, targets: () => readMakeTargets(repo).catch((err: Error) => Promise.reject(Object.assign(err, { message: `${err.message} gh-secret-1` }))) });
    const state = await worktrees.targetRepo();
    expect(state).toMatchObject({ mode: "unreadable", missing: [], worktreeFailure: null });
    expect(state.error).toContain(`The Makefile of ${repo} does not read:`);
    expect(state.error).toContain("[redacted]");
    expect(state.error).not.toContain("gh-secret-1");
  });

  it("reads the Makefile again on each call: a change of the Makefile gives the new mode", async () => {
    const repo = tempRepo();
    const worktrees = createWorktrees({ repo, base: "origin/main" });
    expect((await worktrees.targetRepo()).mode).toBe("stack");
    writeFileSync(join(repo, "Makefile"), "worktree:\n");
    expect((await worktrees.targetRepo()).mode).toBe("no-stack");
  });

  it("fails a make worktree that exits non-zero on a ready worktree of BRANCH with the error of the contract, and sets worktreeFailure", async () => {
    const { repo, path, git } = readyRepo();
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: failing(2), git, now: () => Date.parse("2026-11-28T09:00:00.000Z") });
    const error = await worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" }).catch((err: Error) => err.message);
    expect(error).toBe(
      `make worktree NAME=wt-12 exited 2 on the ready worktree ${path} of b. A target repo exits 0 there: see docs/target-repo.md of Watch Tower. scripts/worktree: no bins.`,
    );
    expect(git.mock.calls[0]!.slice(0, 2)).toEqual(["git", ["worktree", "list", "--porcelain"]]);
    expect(git.mock.calls[0]![2].cwd).toBe(repo);
    expect((await worktrees.targetRepo()).worktreeFailure).toEqual({
      at: "2026-11-28T09:00:00.000Z",
      runId: "r1",
      name: "wt-12",
      branch: "b",
      path,
      error: "scripts/worktree: no bins.",
    });
    // A new runner process starts with no failure.
    expect((await createWorktrees({ repo, base: "origin/main", git }).targetRepo()).worktreeFailure).toBeNull();
  });

  it("finds the ready worktree in a real git repo", async () => {
    const repo = tempRepo();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", "-b", "b", join(".worktrees", "wt-12"));
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: failing(1) });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow(/exited 1 on the ready worktree .*wt-12 of b\./);
    expect((await worktrees.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1", branch: "b" });
    // Another branch has no ready worktree: the error of today.
    await expect(worktrees.ensureWorktree({ key: "WT-13", branch: "c", runId: "r2" })).rejects.toThrow("make worktree NAME=wt-13 failed: scripts/worktree: no bins.");
  });

  it("masks a token and clips a long stderr in worktreeFailure", async () => {
    const { repo, git } = readyRepo();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed"), { stderr: `gh-secret-1 ${"x".repeat(3000)}`, exitCode: 2 });
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git, env: { GH_TOKEN: "gh-secret-1" } });
    const error = await worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" }).catch((err: Error) => err.message);
    expect(error).not.toContain("gh-secret-1");
    const failure = (await worktrees.targetRepo()).worktreeFailure!;
    expect(failure.error.startsWith("[redacted] x")).toBe(true);
    expect(failure.error).toHaveLength(2000);
  });

  it("keeps the error of make and sets no worktreeFailure when make does not start on a ready worktree", async () => {
    const { repo, git } = readyRepo();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "spawn make ENOENT\n", exitCode: 127, code: "ENOENT" });
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow(
      new Error("make worktree NAME=wt-12 failed: spawn make ENOENT"),
    );
    expect((await worktrees.targetRepo()).worktreeFailure).toBeNull();
    // The make of the runner, with no make on PATH.
    const real = createWorktrees({ repo, base: "origin/main", git, env: { PATH: join(repo, "no-bin") } });
    await expect(real.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow("make worktree NAME=wt-12 failed: spawn make ENOENT");
    expect((await real.targetRepo()).worktreeFailure).toBeNull();
    // A recipe that exits 127 started: it breaks the contract.
    const recipe = createWorktrees({ repo, base: "origin/main", exec: failing(127), git });
    await expect(recipe.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow("exited 127 on the ready worktree");
    expect((await recipe.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1" });
  });

  it("changes nothing when make worktree fails with no ready worktree: not listed, not in .worktrees, another branch, no .git, or git fails", async () => {
    const repo = tempRepo();
    const path = join(repo, ".worktrees", "wt-12");
    mkdirSync(path, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "runner-outside-"));
    writeFileSync(join(outside, ".git"), "gitdir: x\n");
    // A worktree of another branch, with its .git: only the branch rejects it.
    const other = join(repo, ".worktrees", "wt-13");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, ".git"), "gitdir: x\n");
    const gits: ExecFn[] = [
      // Only the main checkout.
      async () => ({ stdout: `worktree ${repo}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\n`, stderr: "" }),
      async () => ({ stdout: porcelain(repo, outside, "b"), stderr: "" }),
      async () => ({ stdout: porcelain(repo, other, "other"), stderr: "" }),
      // The worktree has no .git.
      async () => ({ stdout: porcelain(repo, path, "b"), stderr: "" }),
      async () => {
        throw new Error("not a git repository");
      },
    ];
    for (const git of gits) {
      const worktrees = createWorktrees({ repo, base: "origin/main", exec: failing(), git });
      await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow("make worktree NAME=wt-12 failed: scripts/worktree: no bins.");
      expect(await worktrees.targetRepo()).toEqual(stack);
    }
  });

  it("changes nothing at a timeout or a stop of make worktree on a ready worktree", async () => {
    vi.useFakeTimers();
    try {
      const { repo, git } = readyRepo();
      const exec = vi.fn<ExecFn>(() => new Promise(() => {}));
      const worktrees = createWorktrees({ repo, base: "origin/main", exec, git });
      const hung = worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" }).catch((err: Error) => err.message);
      await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(WORKTREE_TIMEOUT_MS + WORKTREE_KILL_GRACE_MS + 1_000);
      expect(await hung).toContain("did not end in 10 min");
      expect((await worktrees.targetRepo()).worktreeFailure).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    const { repo, git } = readyRepo();
    const stop = new AbortController();
    const exec = vi.fn<ExecFn>(async (_file, _args, { signal }) => {
      stop.abort("stopped");
      throw Object.assign(new Error("killed"), { stderr: "", exitCode: null, signal });
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1", signal: stop.signal })).rejects.toBe("stopped");
    expect((await worktrees.targetRepo()).worktreeFailure).toBeNull();
  });

  it("keeps a held worktreeFailure when a later make worktree fails with no ready worktree, times out, or stops", async () => {
    const { repo, git } = readyRepo();
    let ready = true;
    const listed: ExecFn = async (...args) => (ready ? git(...args) : { stdout: `worktree ${repo}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\n`, stderr: "" });
    const stop = new AbortController();
    let make: ExecFn = failing(2);
    const exec = vi.fn<ExecFn>((...args) => make(...args));
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git: listed });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow("on the ready worktree");
    // No ready worktree.
    ready = false;
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r2" })).rejects.toThrow("make worktree NAME=wt-12 failed");
    expect((await worktrees.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1" });
    ready = true;
    // A timeout.
    make = async () => {
      throw Object.assign(new Error("timed out"), { timedOut: true });
    };
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r3" })).rejects.toThrow("did not end in");
    expect((await worktrees.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1" });
    // A stop.
    make = async () => {
      stop.abort("stopped");
      throw Object.assign(new Error("killed"), { stderr: "", exitCode: null });
    };
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r4", signal: stop.signal })).rejects.toBe("stopped");
    expect((await worktrees.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1" });
  });

  it("records no worktreeFailure for a make worktree with no run", async () => {
    const { repo, git } = readyRepo();
    const worktrees = createWorktrees({ repo, base: "origin/main", exec: failing(2), git });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b" })).rejects.toThrow("exited 2 on the ready worktree");
    expect((await worktrees.targetRepo()).worktreeFailure).toBeNull();
  });

  it("names a make worktree with no exit code as exited non-zero", async () => {
    const { repo, path, git } = readyRepo();
    const exec = vi.fn<ExecFn>(async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "no", exitCode: null });
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow(
      `make worktree NAME=wt-12 exited non-zero on the ready worktree ${path} of b.`,
    );
  });

  it("clears worktreeFailure when a later make worktree on a ready worktree exits 0, and keeps it after a success with no ready worktree", async () => {
    const { repo, path, git } = readyRepo();
    let fail = true;
    const exec = vi.fn<ExecFn>(async (_file, _args, { env }) => {
      if (fail) throw Object.assign(new Error("Command failed"), { stderr: "no", exitCode: 2 });
      mkdirSync(join(repo, ".worktrees", env.NAME!), { recursive: true });
      return { stdout: "", stderr: "" };
    });
    const worktrees = createWorktrees({ repo, base: "origin/main", exec, git });
    await expect(worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r1" })).rejects.toThrow("on the ready worktree");
    fail = false;
    // A new worktree of another branch: no ready worktree, the failure stays.
    await worktrees.ensureWorktree({ key: "WT-13", branch: "c", runId: "r2" });
    expect((await worktrees.targetRepo()).worktreeFailure).toMatchObject({ runId: "r1" });
    expect(await worktrees.ensureWorktree({ key: "WT-12", branch: "b", runId: "r3" })).toBe(path);
    expect((await worktrees.targetRepo()).worktreeFailure).toBeNull();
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

  // With a team token, the clone in WATCHTOWER_HOME of the repo of the origin of WATCHTOWER_CHECKOUT, when
  // WATCHTOWER_REPO is not set.
  it("is $WATCHTOWER_HOME/repos/<name> of the repo of the checkout with a team token, and WATCHTOWER_REPO still wins", async () => {
    const exec = vi.fn<ExecFn>(async (_file, args, options) => {
      expect([args, options.cwd]).toEqual([["remote", "get-url", "origin"], "/srv/nest-scout"]);
      return { stdout: "git@github.com:buzdyk/nest-scout.git\n", stderr: "" };
    });
    const WATCHTOWER_TOKEN = makeTeamToken({ team: "NS" });
    const WATCHTOWER_CHECKOUT = "/srv/nest-scout";
    expect(await repoRoot(exec, { WATCHTOWER_TOKEN, WATCHTOWER_CHECKOUT, WATCHTOWER_HOME: "/srv/wt" })).toBe("/srv/wt/repos/nest-scout");
    expect(await repoRoot(exec, { WATCHTOWER_TOKEN, WATCHTOWER_CHECKOUT, HOME: "/home/dev" })).toBe("/home/dev/.watchtower/repos/nest-scout");
    expect(exec).toHaveBeenCalledTimes(2);
    const other = vi.fn<ExecFn>();
    expect(await repoRoot(other, { WATCHTOWER_TOKEN, WATCHTOWER_REPO: "/srv/other" })).toBe("/srv/other");
    expect(other).not.toHaveBeenCalled();
    await expect(repoRoot(other, { WATCHTOWER_TOKEN, WATCHTOWER_HOME: "/srv/wt" })).rejects.toThrow("WATCHTOWER_CHECKOUT is not set");
  });
});

describe("releaseRepo", () => {
  it("is WATCHTOWER_REPO of the env, the repo of the runner", async () => {
    expect(await releaseRepo({ WATCHTOWER_REPO: "/r" })()).toBe("/r");
  });
});
