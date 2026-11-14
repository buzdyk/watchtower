import type { InProgressWatch } from "@watchtower/contract";
import { latestKindOf } from "./stages.ts";
import { MACHINES, prState, specState, type Machine, type MachineId } from "./processMap.ts";

// The runner sends a heartbeat each 30 s while the agent of a run works. After four missed heartbeats,
// a running run is unhealthy. A waiting run has no agent at work, so it gets no heartbeats: its icon
// shows the last one and no health. The heartbeat is for information only: it does not change the
// status of a run.
export const HEARTBEAT_LIMIT_MS = 2 * 60_000;

// A queued run that no blocker holds waits long after this time: the runner claims a free run in a few seconds.
export const QUEUED_LIMIT_MS = 30 * 60_000;

// A waiting run waits long after this time: its question has had no answer for a day.
export const WAITING_LIMIT_MS = 24 * 3_600_000;

export type MarkKind = "interrupted" | "failed" | "stale-heartbeat" | "waits-long" | "pr-no-handoff" | "not-in-spec";
export type Mark = { kind: MarkKind; text: string };

// A heartbeat is healthy while it is not older than the limit.
export const healthy = (at: string, now: number): boolean => now - new Date(at).getTime() <= HEARTBEAT_LIMIT_MS;

// The marks of a watch that is not done: what is stuck in its newest run, its PR or its states. Empty: nothing is
// stuck. A PR that is open while the newest run is a done dev run got no handoff (WT-590, WT-596).
export function marksOf(watch: InProgressWatch, now: number, machines: Machine[] = MACHINES): Mark[] {
  const marks: Mark[] = [];
  const run = watch.latestRun;
  const since = (at: string) => now - new Date(at).getTime();
  if (run) {
    if (run.status === "interrupted") marks.push({ kind: "interrupted", text: "Interrupted" });
    if (run.status === "failed") marks.push({ kind: "failed", text: "Failed" });
    if (run.status === "running" && run.lastHeartbeatAt !== null && !healthy(run.lastHeartbeatAt, now))
      marks.push({ kind: "stale-heartbeat", text: "Stale heartbeat" });
    if (run.status === "queued" && run.heldBy.length === 0 && since(run.statusAt) > QUEUED_LIMIT_MS)
      marks.push({ kind: "waits-long", text: "Waits long" });
    if (run.status === "waiting" && since(run.statusAt) > WAITING_LIMIT_MS) marks.push({ kind: "waits-long", text: "Waits long" });
  }
  const pr = prState(watch);
  if (pr === "open" && run && run.status === "done" && latestKindOf(watch) === "dev")
    marks.push({ kind: "pr-no-handoff", text: "PR with no handoff" });
  const states: [MachineId, string | null][] = [
    ["run", run?.status ?? null],
    ["issue", watch.issueStatus],
    ["pr", pr],
  ];
  for (const [id, apiState] of states) {
    const machine = machines.find((m) => m.id === id);
    if (machine && apiState !== null && specState(machine, apiState) === null)
      marks.push({ kind: "not-in-spec", text: `Not in the spec: ${machine.title} ${apiState}` });
  }
  return marks;
}

export type LiveRow = { watch: InProgressWatch; marks: Mark[]; statusAt: string };

// The rows of the live table: the rows with a mark first, then the oldest status first. A watch with no run has
// the time of the watch.
export function liveRows(watches: InProgressWatch[], now: number, machines: Machine[] = MACHINES): LiveRow[] {
  const rows = watches.map((watch) => ({ watch, marks: marksOf(watch, now, machines), statusAt: watch.latestRun?.statusAt ?? watch.createdAt }));
  return rows.sort(
    (a, b) =>
      Number(b.marks.length > 0) - Number(a.marks.length > 0) ||
      Date.parse(a.statusAt) - Date.parse(b.statusAt) ||
      a.watch.id.localeCompare(b.watch.id),
  );
}
