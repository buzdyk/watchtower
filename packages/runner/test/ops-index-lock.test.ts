import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexLockBlockers, OP_CHECK, OP_EXECUTE, OP_FINISH, OP_HEALTH } from "../src/ops-tools.ts";
import { createOps, type Exec, FETCH_STEP, FF_MERGE_STEP, INDEX_LOCK_READ, type IndexLock, KILL_GRACE_MS, LOCK_SCAN_MS, type LockCleanup, MERGE_STEP, spawnExec } from "../src/ops.ts";
import { releaseItem } from "./fakes.ts";
import { ADDED, type ExecState, fakeExec, isRead, LOCK_PATH, MERGE_TREE, opsSetup, REFRESH, stubDocker } from "./ops-fakes.ts";

// A git that got SIGKILL leaves the index lock, and the merge of the next pull fails on it with exit 128. A pull and a
// release refuse on the lock, and the blocker line tells a stale lock from the lock of a git that runs.

const STALE =
  'The index lock of the checkout (`git rev-parse --git-path index.lock`) is stale, for example of a merge that was killed: no git process of this container runs in the checkout. Check that no git runs on the host too, for example in an IDE or a terminal, then remove it: `rm "$(git rev-parse --git-path index.lock)"` in the checkout. Then run the pull again.';
const held = (pids: string) =>
  `A git that runs (pids ${pids}) has the index lock of the checkout (\`git rev-parse --git-path index.lock\`). Wait until it ends, then run the pull again. Do not remove the lock.`;
const unknown = (error: string) =>
  `The supervisor cannot tell whether the index lock of the checkout (\`git rev-parse --git-path index.lock\`) is stale: ${error}. Check with \`pgrep -a git\`. Check that no git runs on the host too, for example in an IDE or a terminal. When none runs and the lock exists, remove it: \`rm "$(git rev-parse --git-path index.lock)"\` in the checkout.`;

// A fake /proc: each process with its comm, its state and its cwd. A cwd of null: the process has no cwd link, as a
// process whose cwd cannot be read. state: S when none. dirs: the directories to make, each with a .git entry, as a
// nested repo or worktree.
type FakeProcess = { pid: number; comm: string; cwd: string | null; state?: string; dirs?: string[] };
async function fakeProc(processes: FakeProcess[]): Promise<string> {
  const proc = await mkdtemp(join(tmpdir(), "proc-"));
  for (const p of processes) {
    const dir = join(proc, String(p.pid));
    await mkdir(dir);
    await writeFile(join(dir, "comm"), `${p.comm}\n`);
    await writeFile(join(dir, "stat"), `${p.pid} (${p.comm}) ${p.state ?? "S"} 1 ${p.pid} ${p.pid} 0 -1\n`);
    for (const d of p.dirs ?? []) {
      await mkdir(d, { recursive: true });
      await writeFile(join(d, ".git"), "gitdir: /elsewhere\n");
    }
    if (p.cwd !== null) await symlink(p.cwd, join(dir, "cwd"));
  }
  return proc;
}

async function lock(cwd: string) {
  await mkdir(join(cwd, ".git"), { recursive: true });
  await writeFile(join(cwd, ".git", "index.lock"), "");
}

// The SHA of the previous release.
const PREV = "c".repeat(40);

// The pid of the supervisor, which the scan skips.
const SELF = 10;

// A row of the contract: the processes of /proc for the checkout, whether the lock exists, the indexLock and the
// blocker line. processes null: /proc cannot be read. proc: the path of the fake /proc. over: the state of the fake exec.
type Row = {
  name: string;
  over?: Partial<ExecState>;
  processes: ((cwd: string) => FakeProcess[]) | null;
  lock: boolean;
  indexLock: (proc: string) => IndexLock;
  line: ((proc: string) => string) | null;
};
const missing = (proc: string) => `ENOENT: no such file or directory, scandir '${proc}'`;
const NOT_A_REPO = "fatal: not a git repository (or any of the parent directories): .git";
const noPath = `${LOCK_PATH} exited with 128: ${NOT_A_REPO}`;
const ROWS: Row[] = [
  { name: "no lock", processes: (cwd) => [{ pid: 40, comm: "git", cwd }], lock: false, indexLock: () => ({ state: "none" }), line: null },
  {
    name: "a lock and no git process in the checkout",
    processes: (cwd) => [
      { pid: SELF, comm: "git", cwd },
      { pid: 41, comm: "vim", cwd },
      { pid: 42, comm: "git", cwd: "/elsewhere" },
      { pid: 43, comm: "git", cwd: `${cwd}-other` },
    ],
    lock: true,
    indexLock: () => ({ state: "stale" }),
    line: () => STALE,
  },
  {
    name: "a lock and a git process in a nested repo of the checkout",
    processes: (cwd) => [{ pid: 44, comm: "git", cwd: join(cwd, "repos", "x", "src"), dirs: [join(cwd, "repos", "x")] }],
    lock: true,
    indexLock: () => ({ state: "stale" }),
    line: () => STALE,
  },
  {
    name: "a lock and a zombie git process with no cwd",
    processes: () => [{ pid: 45, comm: "git", cwd: null, state: "Z" }],
    lock: true,
    indexLock: () => ({ state: "stale" }),
    line: () => STALE,
  },
  {
    name: "a lock and git processes in the checkout, in a path of it, and with a cwd that cannot be read",
    processes: (cwd) => [
      { pid: 51, comm: "git", cwd },
      { pid: 52, comm: "git", cwd: join(cwd, "packages", "api") },
      { pid: 53, comm: "git", cwd: null },
      { pid: 54, comm: "git", cwd: "/elsewhere" },
      { pid: 55, comm: "git", cwd: join(cwd, "docs"), dirs: [join(cwd, "repos", "x")] },
    ],
    lock: true,
    indexLock: () => ({ state: "held", pids: [51, 52, 53, 55] }),
    line: () => held("51, 52, 53, 55"),
  },
  {
    name: "a lock and a /proc that cannot be read",
    processes: null,
    lock: true,
    indexLock: (proc) => ({ state: "unknown", error: missing(proc) }),
    line: (proc) => unknown(missing(proc)),
  },
  {
    // The git process in the checkout gives held when the scan runs: git cannot give the path, so the scan does not run.
    name: "git that cannot give the path of the lock",
    over: { fail: { [LOCK_PATH]: { exitCode: 128, output: `${NOT_A_REPO}\n` } } },
    processes: (cwd) => [{ pid: 56, comm: "git", cwd }],
    lock: true,
    indexLock: () => ({ state: "unknown", error: noPath }),
    line: () => unknown(noPath),
  },
];

// The tools on a checkout, with a fake /proc whose processes point at that checkout.
async function setupRow(action: "pull" | "release", row: Row) {
  const cwd = await mkdtemp(join(tmpdir(), "ops-"));
  const proc = row.processes ? await fakeProc(row.processes(cwd)) : join(await mkdtemp(join(tmpdir(), "proc-")), "missing");
  return { ...(await opsSetup(action, row.over, {}, 0, { proc, self: SELF, cwd })), proc };
}

describe("the index lock of a pull and a release", () => {
  for (const action of ["pull", "release"] as const) {
    const name = action === "pull" ? "The pull" : "The release";
    for (const row of ROWS) {
      it(`${action}, ${row.name}: op_check gives indexLock and the blocker line`, async () => {
        const { call, cwd, proc } = await setupRow(action, row);
        if (row.lock) await lock(cwd);
        const { json } = await call(OP_CHECK);
        expect(json.checkout.indexLock).toEqual(row.indexLock(proc));
        expect(json.pullBlockers).toEqual(row.line ? [row.line(proc)] : []);
      });

      it(`${action}, ${row.name}: op_execute ${row.line ? "refuses with the blocker line, and runs no step" : "runs the steps"}`, async () => {
        const { call, exec, fake, tools, cwd, proc } = await setupRow(action, row);
        if (row.lock) await lock(cwd);
        if (!row.line) {
          // A release needs its row in the api for the steps.
          if (action === "release") fake.releases.list.mockResolvedValue([releaseItem({ id: "rel0", runId: "old", status: "done", sha: PREV }), releaseItem({ prevSha: PREV })]);
          expect((await call(OP_EXECUTE)).json).toMatchObject({ exitCode: 0, failedStep: null });
          return;
        }
        expect(await call(OP_EXECUTE)).toMatchObject({ error: true, text: `${name} does not run. ${row.line(proc)} Nothing ran.` });
        expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH_STEP]);
        expect(fake.runs.addMessage).not.toHaveBeenCalled();
        await call(OP_FINISH, { status: "failed", summary: "Failed." });
        expect(tools.finished()!.summary).toContain(`Failed.\n\n${name} did not run. ${row.line(proc)}`);
      });
    }
  }

  it("op_execute refuses on a lock that appears after a clean op_check", async () => {
    const { call, exec, cwd } = await setupRow("pull", ROWS[1]!);
    expect((await call(OP_CHECK)).json.pullBlockers).toEqual([]);
    await lock(cwd);
    expect((await call(OP_EXECUTE)).text).toBe(`The pull does not run. ${STALE} Nothing ran.`);
    expect(exec.lines().filter((l) => !isRead(l))).toEqual([FETCH_STEP, FETCH_STEP]);
  });

  it("the supervisor does not remove the lock", async () => {
    const { call, cwd } = await setupRow("pull", ROWS[1]!);
    await lock(cwd);
    await call(OP_CHECK);
    await call(OP_EXECUTE);
    expect(existsSync(join(cwd, ".git", "index.lock"))).toBe(true);
  });

  it("runner and up do not read the lock", async () => {
    for (const action of ["runner", "up"] as const) {
      const proc = join(await mkdtemp(join(tmpdir(), "proc-")), "missing");
      const { call, cwd } = await opsSetup(action, {}, {}, 0, { proc, self: SELF });
      await lock(cwd);
      const { json } = await call(OP_CHECK);
      expect(json.checkout, action).not.toHaveProperty("indexLock");
      expect(json, action).not.toHaveProperty("pullBlockers");
    }
  });

  it("gives no blocker line for no lock", () => {
    expect(indexLockBlockers({ state: "none" })).toEqual([]);
  });
});

// A real repo in dir, with an empty commit.
function gitInit(dir: string) {
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"], { cwd: dir });
}

// An exec whose read of the path of the lock runs the real git, and whose other reads are the fake: the checkout reads
// against origin/main need no remote.
function realLockPath(): Exec {
  const fake = fakeExec().exec;
  return (file, args, options) => (args.join(" ") === INDEX_LOCK_READ.join(" ") ? spawnExec(file, args, options) : fake(file, args, options));
}

describe("the path of the lock from git", () => {
  it("gives stale for a lock of a worktree, at its git path", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
    const main = join(dir, "main");
    const cwd = join(dir, "wt");
    gitInit(main);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt", cwd], { cwd: main });
    const path = execFileSync("git", INDEX_LOCK_READ, { cwd, encoding: "utf8" }).trim();
    const ops = createOps({ exec: realLockPath(), cwd, env: { PATH: process.env.PATH }, proc: await fakeProc([]), self: SELF });
    expect((await ops.pullCheckout()).indexLock).toEqual({ state: "none" });
    // The lock of the main checkout is not the lock of the worktree.
    await writeFile(join(main, ".git", "index.lock"), "");
    expect((await ops.pullCheckout()).indexLock).toEqual({ state: "none" });
    await writeFile(isAbsolute(path) ? path : join(cwd, path), "");
    expect(existsSync(join(main, ".git", "worktrees", "wt", "index.lock"))).toBe(true);
    expect((await ops.pullCheckout()).indexLock).toEqual({ state: "stale" });
  });

  it("gives unknown with the error of git in a directory that is not a repo", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ops-"));
    await lock(cwd);
    const ops = createOps({ exec: realLockPath(), cwd, env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: dirname(cwd) }, proc: await fakeProc([]), self: SELF });
    const { indexLock } = await ops.pullCheckout();
    expect(indexLock).toMatchObject({ state: "unknown", error: expect.stringContaining(`${LOCK_PATH} exited with 128: fatal: not a git repository`) });
    expect(indexLockBlockers(indexLock)).toEqual([unknown((indexLock as { error: string }).error)]);
  });
});

// The processes that a test of the real /proc starts. Each test kills them after it.
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

// Waits until check gives true, for at most 5 s.
async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const cwdOf = (pid: number) => {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
};
// The pids of indexLock that have their cwd in dir.
const inDir = (lock: IndexLock, dir: string) =>
  (lock.state === "held" ? lock.pids : []).filter((pid) => {
    const c = cwdOf(pid);
    return c !== null && (c === dir || c.startsWith(`${dir}/`));
  });

// A live git in cwd: git hash-object --stdin waits on its stdin, which stays open until the kill.
async function liveGit(cwd: string): Promise<number> {
  const child = spawn("git", ["hash-object", "--stdin"], { cwd, stdio: ["pipe", "ignore", "ignore"] });
  children.push(child);
  const pid = child.pid!;
  await until(() => read(`/proc/${pid}/comm`)?.trim() === "git" && cwdOf(pid) === cwd);
  return pid;
}

describe.runIf(process.platform === "linux")("the scan of the real /proc", () => {
  // No git process runs in a new temp directory. A git process whose cwd cannot be read, for example of another user,
  // gives held, so the test accepts held when no pid has its cwd in the temp directory.
  it("gives no git process in a checkout where no git runs", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
    await lock(cwd);
    const ops = createOps({ exec: fakeExec().exec, cwd, env: {} });
    const { indexLock } = await ops.pullCheckout();
    expect(["stale", "held"]).toContain(indexLock.state);
    expect(inDir(indexLock, cwd)).toEqual([]);
  });

  it("gives held with a live git in the checkout, and not with a live git in a nested repo", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
    gitInit(cwd);
    await lock(cwd);
    const nested = join(cwd, "repos", "x");
    await mkdir(nested, { recursive: true });
    gitInit(nested);
    const inCheckout = await liveGit(cwd);
    const inNested = await liveGit(nested);
    const ops = createOps({ exec: fakeExec().exec, cwd, env: {} });
    const { indexLock } = await ops.pullCheckout();
    expect(indexLock.state).toBe("held");
    expect(inDir(indexLock, cwd)).toEqual([inCheckout]);
    expect(inDir(indexLock, cwd)).not.toContain(inNested);
  });

  it("does not count a zombie git in the checkout", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
    await lock(cwd);
    // sh starts git, then becomes sleep, which does not reap the git that ends: the git stays a zombie.
    const sh = spawn("sh", ["-c", "git --version >/dev/null & exec sleep 5"], { cwd, stdio: "ignore" });
    children.push(sh);
    const zombie = () =>
      (read(`/proc/${sh.pid}/task/${sh.pid}/children`) ?? "").trim().split(/\s+/).filter(Boolean).map(Number).find((pid) => {
        const stat = read(`/proc/${pid}/stat`);
        return read(`/proc/${pid}/comm`)?.trim() === "git" && stat !== null && stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
      });
    await until(() => zombie() !== undefined && read(`/proc/${sh.pid}/comm`)?.trim() === "sleep");
    const pid = zombie()!;
    const ops = createOps({ exec: fakeExec().exec, cwd, env: {} });
    const { indexLock } = await ops.pullCheckout();
    expect(indexLock.state === "held" ? indexLock.pids : []).not.toContain(pid);
    expect(inDir(indexLock, cwd)).toEqual([]);
  });
});

// The removal of the index lock after a merge step that timed out (WT-891): the supervisor removes the lock only when
// the lock did not exist before the merge step, the git of the merge step got the SIGKILL of the timeout, and no git
// process of this container runs in the checkout. Each row of the contract, for the --ff-only and the --no-edit merge
// step of pull and release.

// A merge step that timed out, with the pid of its git (MERGE_PID). killed: the git of the merge step still ran at the
// SIGKILL of the timeout.
const MERGE_PID = 60;
const TIMED_OUT = (step: string, killed = true) => ({ exitCode: 124, output: `${step} timed out after 60 s\n`, killed, pid: MERGE_PID });
const REMOVED = (step: string) => `\`${step}\` timed out and left the index lock of the checkout (\`git rev-parse --git-path index.lock\`), and the supervisor removed it.`;
const LOCK_FILE = (cwd: string) => join(cwd, ".git", "index.lock");
// A path whose lstat fails with ENAMETOOLONG.
const LONG_PATH = `/${"a".repeat(300)}/index.lock`;
const longPathError = `cannot read ${LONG_PATH}: ENAMETOOLONG: name too long, lstat '${LONG_PATH}'`;

// A row: whether the merge step times out (else it exits 128), whether its git gets SIGKILL, whether it leaves the
// lock, the processes of /proc (null: unreadable), and the scans after which the git of the merge step exits (exits).
// before and after: what changes the lock around the merge step, as setupCleanup stages it. sleeps: the waits between
// the scans of /proc, 0 when none.
type CleanupRow = {
  name: string;
  timedOut?: boolean;
  killed?: boolean;
  leavesLock: boolean;
  processes?: ((cwd: string) => FakeProcess[]) | null;
  before?: "lock" | "existed" | "read-fails";
  after?: "path-fails" | "lstat-fails" | "dir" | "appears";
  exitCode?: number;
  exits?: number;
  // The lock goes with the git of the merge step, after the wait of exits.
  lockGoes?: boolean;
  sleeps?: number;
  cleanup: ((proc: string) => LockCleanup) | null;
  line: ((step: string, proc: string, cleanup: LockCleanup | undefined) => string) | null;
};
const CLEANUP_ROWS: CleanupRow[] = [
  { name: "a merge step that did not time out, and a lock of another git", timedOut: false, leavesLock: false, after: "appears", cleanup: null, line: null },
  { name: "a timeout and no lock", leavesLock: false, cleanup: null, line: null },
  {
    name: "a timeout, a lock, no lock before and no git process",
    leavesLock: true,
    processes: (cwd) => [{ pid: 42, comm: "git", cwd: "/elsewhere" }, { pid: 43, comm: "sleep", cwd }],
    cleanup: () => ({ removed: true }),
    line: (step) => REMOVED(step),
  },
  {
    name: "a lock before the merge step: the merge step fails on it",
    leavesLock: true,
    before: "lock",
    exitCode: 128,
    cleanup: null,
    line: null,
  },
  {
    name: "a timeout and a lock that existed before the merge step",
    leavesLock: true,
    before: "existed",
    cleanup: () => ({ removed: false, reason: "existed", lock: { state: "stale" } }),
    line: () => STALE,
  },
  {
    name: "a timeout, a lock, and a read of the lock before the merge step that failed",
    leavesLock: true,
    before: "read-fails",
    cleanup: () => ({ removed: false, reason: "existed", lock: { state: "stale" } }),
    line: () => STALE,
  },
  {
    name: "a timeout that ended on SIGTERM, and a lock of another git",
    killed: false,
    leavesLock: true,
    after: "appears",
    cleanup: () => ({ removed: false, reason: "not-killed", lock: { state: "stale" } }),
    line: () => STALE,
  },
  {
    name: "a timeout, a lock, and a git process in the checkout",
    leavesLock: true,
    processes: (cwd) => [{ pid: 51, comm: "git", cwd }],
    cleanup: () => ({ removed: false, reason: "held", lock: { state: "held", pids: [51] } }),
    line: () => held("51"),
  },
  {
    name: "a timeout, a lock, and the git of the merge step that ends after the first scan",
    leavesLock: true,
    processes: (cwd) => [{ pid: MERGE_PID, comm: "git", cwd, state: "D" }],
    exits: 1,
    sleeps: 1,
    cleanup: () => ({ removed: true }),
    line: (step) => REMOVED(step),
  },
  {
    name: "a timeout, a lock, and the git of the merge step that ends and takes the lock with it after the first scan",
    leavesLock: true,
    processes: (cwd) => [{ pid: MERGE_PID, comm: "git", cwd, state: "D" }],
    exits: 1,
    lockGoes: true,
    sleeps: 1,
    cleanup: null,
    line: null,
  },
  {
    name: "a timeout, a lock, and the git of the merge step that does not end",
    leavesLock: true,
    processes: (cwd) => [{ pid: MERGE_PID, comm: "git", cwd, state: "D" }],
    sleeps: KILL_GRACE_MS / LOCK_SCAN_MS,
    cleanup: () => ({ removed: false, reason: "held", lock: { state: "held", pids: [MERGE_PID] } }),
    line: () => held(String(MERGE_PID)),
  },
  {
    name: "a timeout, a lock, and the git of the merge step with another git in the checkout",
    leavesLock: true,
    processes: (cwd) => [{ pid: 51, comm: "git", cwd }, { pid: MERGE_PID, comm: "git", cwd }],
    exits: 1,
    cleanup: () => ({ removed: false, reason: "held", lock: { state: "held", pids: [51, MERGE_PID] } }),
    line: () => held(`51, ${MERGE_PID}`),
  },
  {
    name: "a timeout, a lock, and a /proc that cannot be read",
    leavesLock: true,
    processes: null,
    cleanup: (proc) => ({ removed: false, reason: "unknown", lock: { state: "unknown", error: missing(proc) } }),
    line: (_, proc) => unknown(missing(proc)),
  },
  {
    name: "a timeout, a lock, and a path of the lock that git cannot give",
    leavesLock: true,
    after: "path-fails",
    cleanup: () => ({ removed: false, reason: "unknown", lock: { state: "unknown", error: noPath } }),
    line: () => unknown(noPath),
  },
  {
    name: "a timeout, a lock, and a lock that the supervisor cannot read",
    leavesLock: true,
    after: "lstat-fails",
    cleanup: () => ({ removed: false, reason: "unknown", lock: { state: "unknown", error: longPathError } }),
    line: () => unknown(longPathError),
  },
  {
    name: "a timeout, a stale lock, and an rm that fails",
    leavesLock: false,
    after: "dir",
    cleanup: () => ({ removed: false, reason: "rm-failed", lock: { state: "stale" }, error: expect.stringContaining("index.lock") as unknown as string }),
    line: (_, __, cleanup) => `${STALE} The supervisor cannot remove it: ${(cleanup as { error: string }).error}`,
  },
];
const rowNamed = (name: string) => CLEANUP_ROWS.find((r) => r.name === name)!;
const REMOVES = rowNamed("a timeout, a lock, no lock before and no git process");
const HELD = rowNamed("a timeout, a lock, and a git process in the checkout");

// The tools of an action whose merge step fails as the row says. local: a checkout with a local commit, so the merge
// step is the merge with --no-edit.
async function setupCleanup(action: "pull" | "release", row: CleanupRow, local: boolean, over: Partial<ExecState> = {}) {
  const step = local ? MERGE_STEP : FF_MERGE_STEP;
  const cwd = await mkdtemp(join(tmpdir(), "ops-"));
  const processes = row.processes === undefined ? () => [] : row.processes;
  const proc = processes ? await fakeProc(processes(cwd)) : join(await mkdtemp(join(tmpdir(), "proc-")), "missing");
  const failure = row.timedOut === false ? { exitCode: 128, output: "fatal: Unable to write new index file\n" } : TIMED_OUT(step, row.killed ?? true);
  // Each wait between two scans of /proc. After the wait of row.exits, the git of the merge step is out of /proc.
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    if (processes && sleeps.length === row.exits) await rm(join(proc, String(MERGE_PID)), { recursive: true, force: true });
    if (row.lockGoes && sleeps.length === row.exits) await rm(LOCK_FILE(cwd));
  };
  const s = await opsSetup(action, { fail: { [step]: failure }, failLock: row.leavesLock, ...(local ? { ahead: 1 } : {}), ...over }, {}, 0, { proc, self: SELF, cwd, sleep });
  const fake = s.exec.exec.getMockImplementation()!;
  // The reads of the path of the lock: the first in the checks of op_execute, the second before the merge step, the
  // third after it.
  let lockReads = 0;
  s.exec.exec.mockImplementation(async (file, args, options) => {
    const line = [file, ...args].join(" ");
    if (line === LOCK_PATH) {
      lockReads++;
      if ((row.before === "read-fails" && lockReads === 2) || (row.after === "path-fails" && lockReads === 3)) return { exitCode: 128, output: `${NOT_A_REPO}\n` };
      if (row.after === "lstat-fails" && lockReads === 3) return { exitCode: 0, output: `${LONG_PATH}\n` };
    }
    if (line === ADDED && (row.before === "lock" || row.before === "existed")) await lock(options.cwd);
    // The git of the lock before the merge step ends and removes its lock before the merge step takes it.
    if (line === step && row.before === "existed") await rm(LOCK_FILE(options.cwd));
    const out = await fake(file, args, options);
    if (line === step && row.after === "dir") await mkdir(join(LOCK_FILE(options.cwd), "x"), { recursive: true });
    if (line === step && row.after === "appears") await lock(options.cwd);
    return out;
  });
  return { ...s, step, proc, sleeps };
}

async function finishFailed(call: (name: string, args?: Record<string, unknown>) => Promise<unknown>, action: "pull" | "release") {
  if (action === "release") await call(OP_HEALTH);
  await call(OP_FINISH, { status: "failed", summary: "The merge failed." });
}

describe("the removal of the index lock after a merge step that timed out", () => {
  for (const action of ["pull", "release"] as const) {
    for (const local of [false, true]) {
      const stepName = local ? MERGE_STEP : FF_MERGE_STEP;
      for (const row of CLEANUP_ROWS) {
        it(`${action}, ${stepName}, ${row.name}`, async () => {
          const { call, cwd, tools, step, proc, sleeps } = await setupCleanup(action, row, local);
          const exitCode = row.exitCode ?? (row.timedOut === false ? 128 : 124);
          const { json } = await call(OP_EXECUTE);
          expect(json).toMatchObject({ failedStep: step, exitCode });
          if (row.cleanup) expect(json.lockCleanup).toEqual(row.cleanup(proc));
          else expect(json).not.toHaveProperty("lockCleanup");
          const removed = row.cleanup?.(proc).removed === true;
          // The lock goes only on removed: true. A lock that the merge step left, or of another git, stays.
          expect(existsSync(LOCK_FILE(cwd))).toBe(!removed && !row.lockGoes && (row.leavesLock || row.after === "dir" || row.after === "appears"));
          expect(json.outputTail.includes(`removed ${LOCK_FILE(cwd)}`)).toBe(removed);
          expect(json.outputTail.includes(`${LOCK_FILE(cwd)} went before its removal`)).toBe(row.lockGoes === true);
          expect(sleeps).toEqual(Array(row.sleeps ?? 0).fill(LOCK_SCAN_MS));
          await finishFailed(call, action);
          const summary = tools.finished()!.summary;
          if (row.line) {
            expect(summary).toContain(`\`${step}\` exited with ${exitCode}.\n\n${row.line(step, proc, json.lockCleanup)}`);
          } else {
            expect(summary).not.toContain("index lock");
          }
          if (row.after === "dir") expect(json.outputTail).toContain(`cannot remove ${LOCK_FILE(cwd)}: `);
          if (row.before === "lock") {
            // git did not start the merge: the lock of another git was in the way. It stays a blocker.
            expect(json.outputTail).toContain(`fatal: Unable to create '${LOCK_FILE(cwd)}': File exists.`);
            expect((await call(OP_CHECK)).json.pullBlockers).toEqual([STALE]);
          }
        });
      }

      it(`${action}, ${stepName}: with a lock that stays, ${local ? "git merge --abort fails on it, and no restore runs" : "the restore fails on it"}`, async () => {
        const file = "packages/api/src/app.ts";
        const { call, cwd, exec } = await setupCleanup(action, HELD, local, { failChanges: [file] });
        const fake = exec.exec.getMockImplementation()!;
        exec.exec.mockImplementation(async (f, args, options) => {
          const out = await fake(f, args, options);
          if ([f, ...args].join(" ") === MERGE_STEP) exec.state.mergeInProgress = true;
          return out;
        });
        const { json } = await call(OP_EXECUTE);
        expect(json).toMatchObject({ lockCleanup: { removed: false, reason: "held" } });
        expect(existsSync(LOCK_FILE(cwd))).toBe(true);
        expect(json.outputTail).toContain("Unable to create");
        if (local) {
          // MERGE_HEAD stays after the failed abort and the failed git reset --merge, so the restore does not run.
          expect(json).toMatchObject({ aborted: false, resetMerge: false });
          // git update-index --refresh takes the lock of the index too, so it fails on it.
          expect(json.outputTail).toContain(`$ ${REFRESH}\nfatal: Unable to create '${LOCK_FILE(cwd)}': File exists.\n${REFRESH} exited with 128.`);
          expect(json).not.toHaveProperty("restoredFiles");
        } else {
          // No merge is in progress after --ff-only: no abort runs, and each restore fails on the lock.
          expect(json).not.toHaveProperty("aborted");
          expect(json).toMatchObject({ restoredFiles: [], changesLeft: [file] });
        }
      });
    }

    it(`${action}: after removed: true, git merge --abort and the restore run and pass`, async () => {
      const file = "packages/api/src/app.ts";
      const { call, cwd, exec } = await setupCleanup(action, REMOVES, true, { failChanges: [file] });
      const fake = exec.exec.getMockImplementation()!;
      exec.exec.mockImplementation(async (f, args, options) => {
        const out = await fake(f, args, options);
        if ([f, ...args].join(" ") === MERGE_STEP) exec.state.mergeInProgress = true;
        return out;
      });
      const { json } = await call(OP_EXECUTE);
      expect(json).toMatchObject({ lockCleanup: { removed: true }, aborted: true, headMoved: false, restoredFiles: [file], changesLeft: [] });
      expect(existsSync(LOCK_FILE(cwd))).toBe(false);
      // The removal comes first in the cleanup: before git merge --abort and the restore.
      const out: string = json.outputTail;
      expect(out.indexOf(`removed ${LOCK_FILE(cwd)}`)).toBeGreaterThan(-1);
      expect(out.indexOf(`removed ${LOCK_FILE(cwd)}`)).toBeLessThan(out.indexOf("$ git merge --abort"));
      expect(out.indexOf("$ git merge --abort")).toBeLessThan(out.indexOf("$ git --literal-pathspecs restore"));
      expect(out).not.toContain("Unable to create");
    });

    it(`${action}: removes the lock also when the merge step moved HEAD before it timed out`, async () => {
      const { call, cwd } = await setupCleanup(action, REMOVES, false, { failHead: "b".repeat(40) });
      const { json } = await call(OP_EXECUTE);
      expect(json).toMatchObject({ lockCleanup: { removed: true }, headMoved: true });
      expect(json).not.toHaveProperty("restoredFiles");
      expect(existsSync(LOCK_FILE(cwd))).toBe(false);
    });
  }
});

// The result of the check of git merge-tree with no conflict.
const CLEAN_CHECK = { exitCode: 0, output: `${"f".repeat(40)}\0` };

// A checkout with a local commit, whose merge of origin/main holds the index lock: a merge driver of the repo that
// sleeps. The driver first writes the marker driverStarted, in the temp dir and not in the checkout. git runs the driver
// only while it holds the lock of the merge: git can also take a short lock before it, for the refresh of the index. The
// rest of the commands run the real git.
async function slowMerge() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
  const origin = join(dir, "origin");
  const cwd = join(dir, "checkout");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  gitInit(origin);
  await writeFile(join(origin, "f"), "base\n");
  await writeFile(join(origin, "g"), "base\n");
  await writeFile(join(origin, ".gitattributes"), "f merge=slow\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "base");
  execFileSync("git", ["clone", "-q", origin, cwd]);
  await writeFile(join(origin, "f"), "theirs\n");
  await writeFile(join(origin, "g"), "theirs\n");
  g(origin, "commit", "-q", "-am", "theirs");
  await writeFile(join(cwd, "f"), "ours\n");
  g(cwd, "commit", "-q", "-am", "ours");
  const driver = join(dir, "slow-driver");
  const driverStarted = join(dir, "driver-started");
  await writeFile(driver, `#!/bin/sh\ntouch '${driverStarted}'\nexec sleep 30\n`);
  await chmod(driver, 0o755);
  g(cwd, "config", "merge.slow.driver", driver);
  g(cwd, "config", "user.name", "t");
  g(cwd, "config", "user.email", "t@t");
  return { cwd, g: (...args: string[]) => g(cwd, ...args), ours: g(cwd, "rev-parse", "HEAD").trim(), lockFile: LOCK_FILE(cwd), driverStarted };
}

describe.runIf(process.platform === "linux")("the removal of the lock after a real git merge that timed out", () => {
  // The exec gives the merge step SIGKILL once the driver runs, thus while git holds the lock of the merge, as the
  // timeout does to a git that does not end on its SIGTERM, and exits 124. The work tree then has a change of the killed merge to a tracked file.
  it("removes the lock of a git that got SIGKILL, then restores the tracked file, and leaves HEAD", async () => {
    const { cwd, g, ours, lockFile, driverStarted } = await slowMerge();
    const killed: Exec = async (file, args, options) => {
      // The check of git merge-tree would run the slow driver too: it finds no conflict, and the merge fails all the same.
      if ([file, ...args].join(" ") === MERGE_TREE) return CLEAN_CHECK;
      if ([file, ...args].join(" ") !== MERGE_STEP) return spawnExec(file, args, options);
      const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: true, stdio: "ignore" });
      children.push(child);
      await until(() => existsSync(driverStarted));
      expect(existsSync(lockFile)).toBe(true);
      process.kill(-child.pid!, "SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
      expect(existsSync(lockFile)).toBe(true);
      await writeFile(join(cwd, "g"), "half of the merge\n");
      return { exitCode: 124, output: `${MERGE_STEP} timed out after 60 s\n`, killed: true };
    };
    const { exec } = stubDocker(killed);
    const ops = createOps({ exec, cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME }, retryMs: 0 });
    const checkout = await ops.pullCheckout();
    expect(checkout).toMatchObject({ ahead: 1, behind: 0, indexLock: { state: "none" } });
    const result = await ops.execute("pull", null, 1);
    expect(result).toMatchObject({ exitCode: 124, failedStep: MERGE_STEP, lockCleanup: { removed: true }, headMoved: false, restoredFiles: ["g"], changesLeft: [] });
    expect(existsSync(lockFile)).toBe(false);
    expect(g("rev-parse", "HEAD").trim()).toBe(ours);
    expect(g("status", "--porcelain", "--untracked-files=no")).toBe("");
  }, 20_000);

  // The timeout of spawnExec sends SIGTERM first: git removes its own lock and exits. A lock after it is of another
  // git, for example a git on the host that the scan of /proc does not see. The supervisor does not remove it.
  it("keeps a lock of another git after a merge step that exited on the SIGTERM of its timeout", async () => {
    const { cwd, g, ours, lockFile } = await slowMerge();
    const timedOut: Exec = async (file, args, options) => {
      // The check of git merge-tree would run the slow driver too: it finds no conflict, and the merge fails all the same.
      if ([file, ...args].join(" ") === MERGE_TREE) return CLEAN_CHECK;
      if ([file, ...args].join(" ") !== MERGE_STEP) return spawnExec(file, args, options);
      const result = await spawnExec(file, args, { ...options, timeout: 500 });
      expect(result).toMatchObject({ exitCode: 124, killed: false, pid: expect.any(Number) });
      expect(existsSync(lockFile)).toBe(false);
      // A git on the host takes the lock after the merge step.
      await writeFile(lockFile, "");
      return result;
    };
    const { exec } = stubDocker(timedOut);
    const ops = createOps({ exec, cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME }, retryMs: 0 });
    const result = await ops.execute("pull", null, 1);
    expect(result).toMatchObject({ exitCode: 124, failedStep: MERGE_STEP, lockCleanup: { removed: false, reason: "not-killed" } });
    expect(existsSync(lockFile)).toBe(true);
    expect(result.outputTail).not.toContain(`removed ${lockFile}`);
    expect(g("rev-parse", "HEAD").trim()).toBe(ours);
  }, 20_000);
});
