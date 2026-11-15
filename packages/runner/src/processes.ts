import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// The env marker of a run. sessionEnv gives it to the Claude Code process of each run, and each process that the
// agent starts inherits it, also after setsid or nohup. A process that clears its env (env -i, sudo) loses it.
export const RUN_ID_ENV = "WATCHTOWER_RUN_ID";
// The most scans of one killRun. With KILL_WAIT_MS between two scans, a killRun ends in about 2 s.
export const KILL_ROUNDS = 20;
export const KILL_WAIT_MS = 100;

// killed: the pids of the processes that got a SIGKILL, each pid once. left: the pids of the last scan, when it found
// processes of the run. children: the pids in killed or left whose parent is the runner process. Only the SDK starts a
// process with the marker, so such a child is the Claude Code process of a turn of the run.
export type KillResult = { killed: number[]; left: number[]; children: number[] };

export type ProcessPort = {
  // Kills each process whose /proc/<pid>/environ has the marker of the run: SIGKILL, scan again, until a scan
  // finds none, for at most KILL_ROUNDS scans.
  killRun(runId: string): Promise<KillResult>;
};

// The port on /proc. It reads only the processes of its own uid: the environ of another uid cannot be read, and
// the scan skips it. A process of the same uid that is not dumpable, such as ssh-agent or gpg-agent, also has an
// environ that cannot be read, and the scan does not find it. The environ of a zombie cannot be read, so the scan
// does not find it.
export function createProcessPort({
  proc = "/proc",
  kill = (pid: number) => process.kill(pid, "SIGKILL"),
  rounds = KILL_ROUNDS,
  waitMs = KILL_WAIT_MS,
  self = process.pid,
}: {
  proc?: string;
  kill?: (pid: number) => void;
  rounds?: number;
  waitMs?: number;
  self?: number;
} = {}): ProcessPort {
  // The pids of the processes of the run. children gets each of them whose parent is self.
  async function scan(runId: string, children: Set<number>): Promise<number[]> {
    const marker = `${RUN_ID_ENV}=${runId}`;
    const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number);
    const found: number[] = [];
    for (const pid of pids) {
      if (pid === self) continue;
      // The process can end during the scan, and the environ of another uid cannot be read.
      const environ = await readFile(join(proc, String(pid), "environ"), "latin1").catch(() => "");
      if (!environ.split("\0").includes(marker)) continue;
      found.push(pid);
      if ((await parentOf(pid)) === self) children.add(pid);
    }
    return found;
  }

  // The parent pid of the process, from /proc/<pid>/stat, or null when the process ended. The name of the process,
  // between the parentheses, can have spaces and parentheses, so the fields start after the last ")".
  async function parentOf(pid: number): Promise<number | null> {
    const stat = await readFile(join(proc, String(pid), "stat"), "latin1").catch(() => "");
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return stat && Number.isInteger(parent) ? parent : null;
  }

  return {
    async killRun(runId) {
      // A process that is still in its exit at the next scan gets a second SIGKILL, and counts once.
      const killed = new Set<number>();
      const children = new Set<number>();
      const result = (left: number[]) => ({
        killed: [...killed],
        left,
        children: [...children].filter((pid) => killed.has(pid) || left.includes(pid)),
      });
      for (let round = 1; ; round++) {
        const found = await scan(runId, children);
        if (found.length === 0) return result([]);
        if (round === rounds) return result(found);
        for (const pid of found) {
          try {
            kill(pid);
            killed.add(pid);
          } catch {
            // ESRCH: the process ended before the kill.
          }
        }
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    },
  };
}
