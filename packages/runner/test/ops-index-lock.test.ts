import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexLockBlockers, OP_CHECK, OP_EXECUTE, OP_FINISH } from "../src/ops-tools.ts";
import { createOps, type Exec, FETCH_STEP, INDEX_LOCK_READ, type IndexLock, spawnExec } from "../src/ops.ts";
import { releaseItem } from "./fakes.ts";
import { type ExecState, fakeExec, isRead, LOCK_PATH, opsSetup } from "./ops-fakes.ts";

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
