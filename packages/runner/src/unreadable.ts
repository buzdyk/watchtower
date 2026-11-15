import { ApiRequestError, type Client, type UnreadableRunError } from "@watchtower/contract";
import { unreadableLine } from "./errors.ts";

// The runs that a process cannot read, for the runner, the supervisor and the ops tools.

// Logs a line for a run that the process cannot read, once for each run ID in the life of the process. A run
// without a readable ID logs as null.
export function logOnce(log: (line: string) => void): (runId: string | null, line: string) => void {
  const logged = new Set<string | null>();
  return (runId, line) => {
    if (logged.has(runId)) return;
    logged.add(runId);
    log(line);
  };
}

// Logs a run that the process (who: "runner" or "supervisor") cannot read and skips, once for each run ID. The
// process does not interrupt or fail such a run, and does not ack its wakeups: a newer process on the same api
// can read it.
export function unreadableSkipper(
  log: (line: string) => void,
  who: string,
): (where: string, err: UnreadableRunError, runId?: string | null) => void {
  const once = logOnce(log);
  return (where, err, runId = err.runId) =>
    once(runId, `${where}: ${unreadableLine(err, runId)}. The ${who} skips the run: a newer ${who} can read it.`);
}

// Fails each unreadable run in unfailed (run ID to the error). A run stays there until its PATCH succeeds or
// answers 404: a 404 means that the run is gone, so nothing is left to fail. A failed PATCH does not stop the
// others. who names the process and next the step that tries again, for the log. After stopped gives true, no
// PATCH starts.
export async function failUnfailed(
  client: Client,
  unfailed: Map<string, string>,
  log: (line: string) => void,
  who: string,
  next: string,
  stopped: () => boolean = () => false,
): Promise<void> {
  for (const [runId, error] of unfailed) {
    if (stopped()) return;
    try {
      await client.runs.failUnreadable(runId, error);
      unfailed.delete(runId);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) {
        unfailed.delete(runId);
        log(`run ${runId}: the unreadable run is gone: ${err}`);
        continue;
      }
      log(`run ${runId}: the ${who} cannot fail the unreadable run. The next ${next} tries again: ${err}`);
    }
  }
}
