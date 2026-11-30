import { ApiRequestError, type Client, type Run, type UnreadableRunError } from "@watchtower/contract";
import { rawKind } from "./errors.ts";

// The check of the stale runs, for the runner (each run except the ops runs) and the supervisor (only the ops runs).

// A run with no sign of life in this many heartbeats is stale.
export const STALE_BEATS = 3;

export type StaleSweep = {
  client: { runs: Pick<Client["runs"], "listReadable" | "interrupt"> };
  now: () => number;
  heartbeatMs: number;
  // True for a kind of run that this side checks. The kind of an unreadable run is its raw kind, or null.
  owns: (kind: string | null) => boolean;
  // True for a run of this side that a process of this side runs now.
  skip: (r: Run) => boolean;
  // The error of the interrupt.
  reason: string;
  // Gets each unreadable run of this side.
  skipUnreadable: (err: UnreadableRunError) => void;
  stopped: () => boolean;
  log: (line: string) => void;
};

// Interrupts each running run of this side that skip does not take and whose last sign of life is older than
// STALE_BEATS heartbeats. The last sign of life is the last heartbeat, else the claim. A 409 of the interrupt means
// that the run is not running any more. The check returns when the stop came, also between two interrupts: another
// process can resume the run and run its turn. Returns the readable runs, of each side, that are running after the
// check, or [] after the stop.
export async function interruptStale(o: StaleSweep): Promise<Run[]> {
  const { runs, unreadable } = await o.client.runs.listReadable({ status: "running" });
  if (o.stopped()) return [];
  for (const err of unreadable) if (o.owns(rawKind(err))) o.skipUnreadable(err);
  const running = new Map<string, Run>();
  for (const r of runs) {
    running.set(r.id, r);
    if (!o.owns(r.kind) || o.skip(r)) continue;
    const alive = r.lastHeartbeatAt ?? r.claimedAt;
    if (alive === null || o.now() - Date.parse(alive) <= STALE_BEATS * o.heartbeatMs) continue;
    // An interrupt before this one awaits. The stop can come in that time.
    if (o.stopped()) return [];
    try {
      await o.client.runs.interrupt(r.id, o.reason);
      o.log(`${r.kind === "ops" ? "ops run" : "run"} ${r.id}: ${o.reason}`);
    } catch (err) {
      // 409: the run is not running any more, for example since its runner ended it.
      if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
    }
    running.delete(r.id);
  }
  return [...running.values()];
}
