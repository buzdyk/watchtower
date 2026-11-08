import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// The env marker of a run. sessionEnv gives it to the Claude Code process of each run, and each process that the
// agent starts inherits it, also after setsid or nohup. A process that clears its env (env -i, sudo) loses it.
export const RUN_ID_ENV = "WATCHTOWER_RUN_ID";
// The most scans of one killRun. With KILL_WAIT_MS between two scans, a killRun ends in about 2 s.
export const KILL_ROUNDS = 20;
export const KILL_WAIT_MS = 100;

// killed: the pids of the processes that got a SIGKILL, each pid once. left: the pids of the last scan, when it found
// processes of the run.
export type KillResult = { killed: number[]; left: number[] };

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
  async function scan(runId: string): Promise<number[]> {
    const marker = `${RUN_ID_ENV}=${runId}`;
    const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name)).map(Number);
    const found: number[] = [];
    for (const pid of pids) {
      if (pid === self) continue;
      // The process can end during the scan, and the environ of another uid cannot be read.
      const environ = await readFile(join(proc, String(pid), "environ"), "latin1").catch(() => "");
      if (environ.split("\0").includes(marker)) found.push(pid);
    }
    return found;
  }

  return {
    async killRun(runId) {
      // A process that is still in its exit at the next scan gets a second SIGKILL, and counts once.
      const killed = new Set<number>();
      for (let round = 1; ; round++) {
        const found = await scan(runId);
        if (found.length === 0) return { killed: [...killed], left: [] };
        if (round === rounds) return { killed: [...killed], left: found };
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
