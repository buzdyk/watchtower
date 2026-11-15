import { existsSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { indexLockBlockers, OP_CHECK, OP_EXECUTE, OP_FINISH } from "../src/ops-tools.ts";
import { createOps, FETCH_STEP, type IndexLock } from "../src/ops.ts";
import { releaseItem } from "./fakes.ts";
import { fakeExec, isRead, opsSetup } from "./ops-fakes.ts";

// A git that got SIGKILL leaves .git/index.lock, and the merge of the next pull fails on it with exit 128. A pull and a
// release refuse on the lock, and the blocker line tells a stale lock from the lock of a git that runs.

const STALE =
  "The checkout has a stale `.git/index.lock`, for example of a merge that was killed: no git process of this container runs in the checkout. Check that no git runs on the host too, for example in an IDE or a terminal, then remove it: `rm .git/index.lock`. Then run the pull again.";
const held = (pids: string) => `The checkout has \`.git/index.lock\` of a git that runs (pids ${pids}). Wait until it ends, then run the pull again. Do not remove the lock.`;
const unknown = (error: string) =>
  `The checkout has \`.git/index.lock\`, and the supervisor cannot tell whether a git process runs: ${error}. Check with \`pgrep -a git\`. Check that no git runs on the host too, for example in an IDE or a terminal. When none runs, remove it: \`rm .git/index.lock\`.`;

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
// blocker line. processes null: /proc cannot be read. proc: the path of the fake /proc.
type Row = {
  name: string;
  processes: ((cwd: string) => FakeProcess[]) | null;
  lock: boolean;
  indexLock: (proc: string) => IndexLock;
  line: ((proc: string) => string) | null;
};
const missing = (proc: string) => `ENOENT: no such file or directory, scandir '${proc}'`;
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
];

// The tools on a checkout, with a fake /proc whose processes point at that checkout.
async function setupRow(action: "pull" | "release", row: Row) {
  const cwd = await mkdtemp(join(tmpdir(), "ops-"));
  const proc = row.processes ? await fakeProc(row.processes(cwd)) : join(await mkdtemp(join(tmpdir(), "proc-")), "missing");
  return { ...(await opsSetup(action, {}, {}, 0, { proc, self: SELF, cwd })), proc };
}

describe(".git/index.lock of a pull and a release", () => {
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

describe.runIf(process.platform === "linux")("the scan of the real /proc", () => {
  // No git process runs in a new temp directory. A git of the host whose cwd cannot be read gives held, so the test
  // accepts held when no pid has its cwd in the temp directory.
  it("gives no git process in a checkout where no git runs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ops-"));
    await lock(cwd);
    const ops = createOps({ exec: fakeExec().exec, cwd, env: {} });
    const { indexLock } = await ops.pullCheckout();
    expect(["stale", "held"]).toContain(indexLock.state);
    const pids = indexLock.state === "held" ? indexLock.pids : [];
    const inTemp = pids.filter((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`).startsWith(cwd);
      } catch {
        return false;
      }
    });
    expect(inTemp).toEqual([]);
  });

  it("gives none when .git is a file, as in a worktree", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ops-"));
    await writeFile(join(cwd, ".git"), "gitdir: /elsewhere\n");
    const ops = createOps({ exec: fakeExec().exec, cwd, env: {} });
    expect((await ops.pullCheckout()).indexLock).toEqual({ state: "none" });
  });
});
