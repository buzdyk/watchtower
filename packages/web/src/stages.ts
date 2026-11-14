import type { InProgressWatch, RunKind } from "@watchtower/contract";

// The sections of the watches that are not done. A watch with an issue is in the section of the kind
// of its newest run. A merge or an answer run works on the PR, so it is a handoff. A watch without an issue, an ops
// or a check watch, is in Scoping: as a scoping run, its run works in the primary checkout. A chat is not a watch: the
// Chats page shows it (ADR 0038).
export const STAGES = {
  scoping: { title: "Scoping", empty: "No watches in scoping." },
  dev: { title: "Dev", empty: "No watches in dev." },
  handoff: { title: "Handoff", empty: "No watches in handoff." },
} as const;

export type Stage = keyof typeof STAGES;

// The kind of the newest run of a watch. A run from before the kind was stored is an implementation run when it has a
// branch, as in the runner. Null for a watch with no run.
export function latestKindOf(watch: InProgressWatch): RunKind | null {
  const run = watch.latestRun;
  if (!run) return null;
  return run.kind ?? (run.branch ? "implementation" : "scoping");
}

export function stageOf(watch: InProgressWatch): Stage {
  if (!watch.issue) return "scoping";
  const kind = latestKindOf(watch) ?? "scoping";
  if (kind === "implementation") return "dev";
  if (kind === "handoff" || kind === "merge" || kind === "answer") return "handoff";
  return "scoping";
}
