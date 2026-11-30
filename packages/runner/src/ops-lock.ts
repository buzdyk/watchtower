import { lstat, readdir, readFile, readlink, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { KILL_GRACE_MS, type Transcript } from "./ops-exec.ts";
import type { GitReads } from "./ops-git.ts";
import { INDEX_LOCK_READ, type IndexLock, LOCK_SCAN_MS, type LockCleanup } from "./ops-steps.ts";

// Whether the index lock existed just before the merge step, or the error when the supervisor cannot read it.
export type LockBefore = { exists: boolean } | { error: string };

// The index lock of the checkout at cwd: its path, its state from the scan of /proc, and its removal after a merge step
// that timed out. proc: the /proc of the scan. self: the pid of the supervisor, which the scan skips. sleep: the wait
// between two scans (LOCK_SCAN_MS).
export function createIndexLock({
  git,
  cwd,
  proc,
  self,
  sleep,
}: {
  git: GitReads["git"];
  cwd: string;
  proc: string;
  self: number;
  sleep: (ms: number) => Promise<void>;
}) {
  // The absolute path of the lock. Throws when git cannot give it.
  async function lockPath(): Promise<string> {
    const path = await git(...INDEX_LOCK_READ);
    return isAbsolute(path) ? path : join(cwd, path);
  }

  // True when the lock at path exists. Throws when the supervisor cannot read whether it exists. ENOTDIR: a directory
  // of the path is a file, so the lock cannot exist.
  async function lockExists(path: string): Promise<boolean> {
    return lstat(path).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
        throw new Error(`cannot read ${path}: ${err.message}`);
      },
    );
  }

  // The state of the lock at path. Throws when the supervisor cannot read whether the lock exists.
  async function indexLock(path: string): Promise<IndexLock> {
    if (!(await lockExists(path))) return { state: "none" };
    return lockHolders();
  }

  // The state of a lock that exists, from the scan of /proc: stale, held, or unknown when /proc cannot be read.
  async function lockHolders(): Promise<IndexLock> {
    try {
      const pids = await gitPids();
      return pids.length ? { state: "held", pids } : { state: "stale" };
    } catch (err) {
      return { state: "unknown", error: (err as Error).message };
    }
  }

  // The pids of the processes with comm git that run in the checkout, other than the supervisor. A process runs in the
  // checkout when its cwd is the checkout or a path in it, and no directory between the cwd and the checkout has a .git
  // entry: a path in a nested repo or worktree does not count. A zombie (state Z or X) does not count. A live git
  // process whose cwd cannot be read counts: it can run in the checkout. A process that ends during the scan has no
  // comm or no stat, and the scan skips it. Throws when /proc cannot be read.
  async function gitPids(): Promise<number[]> {
    const root = await realpath(cwd).catch(() => cwd);
    const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const found: number[] = [];
    for (const pid of pids) {
      if (pid === self) continue;
      const comm = await readFile(join(proc, String(pid), "comm"), "utf8").catch(() => null);
      if (comm?.trim() !== "git") continue;
      const stat = await readFile(join(proc, String(pid), "stat"), "utf8").catch(() => null);
      if (stat === null) continue;
      // The state is the field after the ")" of comm. comm can have a ")", so the parse starts after the last one.
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      if (state === "Z" || state === "X") continue;
      const dir = await readlink(join(proc, String(pid), "cwd")).catch(() => null);
      if (dir === null || (await inCheckout(root, dir))) found.push(pid);
    }
    return found;
  }

  // True when dir is root, or a path in root with no .git entry in dir or in a directory between dir and root.
  async function inCheckout(root: string, dir: string): Promise<boolean> {
    if (dir !== root && !dir.startsWith(`${root}/`)) return false;
    for (let d = dir; d !== root; d = dirname(d)) {
      if (await lstat(join(d, ".git")).then(() => true, () => false)) return false;
    }
    return true;
  }

  // After a merge step that timed out: removes the index lock when the git of the merge step left it. That is so
  // when the lock did not exist before the merge step, the git of the merge step got the SIGKILL of the timeout
  // (killed), and the scan of /proc finds no git process in the checkout. A git that exits on SIGTERM removes its
  // own lock, so a lock after it is of another git, for example a git on the host. Each other lock stays, and the
  // output says why. None when no lock exists, also when the lock goes before its removal. pid: the pid of the git of
  // the merge step.
  async function cleanLock(out: Transcript, lockBefore: LockBefore, killed: boolean, pid: number | undefined): Promise<LockCleanup | undefined> {
    const keep = (reason: Exclude<LockCleanup, { removed: true }>["reason"], lock: IndexLock, why: string): LockCleanup => {
      out.add(`The supervisor did not remove the index lock: ${why}.\n`);
      return { removed: false, reason, lock };
    };
    const path = await lockPath().catch((err: Error) => err);
    if (path instanceof Error) return keep("unknown", { state: "unknown", error: path.message }, path.message);
    const exists = await lockExists(path).catch((err: Error) => err);
    if (exists instanceof Error) return keep("unknown", { state: "unknown", error: exists.message }, exists.message);
    if (!exists) return undefined;
    let lock = await lockHolders();
    if ("error" in lockBefore) return keep("existed", lock, `the supervisor cannot read whether it existed before the merge step: ${lockBefore.error}`);
    if (lockBefore.exists) return keep("existed", lock, "it existed before the merge step");
    if (!killed) return keep("not-killed", lock, "the merge step exited on the SIGTERM of its timeout, and git then removes its own lock, so the lock is of another git");
    // The git of the merge step can still run after the result of the timeout: in state D on a slow disk, it does
    // not exit on the SIGKILL, and the result comes KILL_GRACE_MS after the SIGKILL. While it is the only git in the checkout, the scan runs again, for up to KILL_GRACE_MS.
    // Only its pid counts: another git, also a child process of it, can hold the lock, and the lock then stays.
    const mergeGit = (l: IndexLock) => pid !== undefined && l.state === "held" && l.pids.every((p) => p === pid);
    for (let waited = 0; mergeGit(lock) && waited < KILL_GRACE_MS; waited += LOCK_SCAN_MS) {
      await sleep(LOCK_SCAN_MS);
      lock = await lockHolders();
    }
    if (lock.state === "held") return keep("held", lock, `git processes run in the checkout: pids ${lock.pids.join(", ")}`);
    if (lock.state === "unknown") return keep("unknown", lock, lock.error);
    // No force: a lock that goes before its removal, during the scans or just before it, is no removal of the
    // supervisor. Then no lock exists after the merge step, as when the merge step left none.
    try {
      await rm(path);
      out.add(`removed ${path}: the index lock that the merge step left when it timed out.\n`);
      return { removed: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        out.add(`${path} went before its removal.\n`);
        return undefined;
      }
      const error = (err as Error).message;
      out.add(`cannot remove ${path}: ${error}\n`);
      return { removed: false, reason: "rm-failed", lock, error };
    }
  }

  return { lockPath, lockExists, indexLock, cleanLock };
}
