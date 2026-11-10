import type { InProgressWatch, RunKind } from "@watchtower/contract";
import { isChatWatch } from "./pages/StartWatchForm.tsx";

// The sections of the watches that are not done. A watch with an issue is in the section of the kind
// of its newest run. A merge or an answer run works on the PR, so it is a handoff. A chat, with or without an issue,
// and a watch without an issue are in Chats. The Watches pages and the scene of the Dashboard place a watch with it.
export const STAGES = {
  scoping: { title: "Scoping", empty: "No watches in scoping." },
  dev: { title: "Dev", empty: "No watches in dev." },
  handoff: { title: "Handoff", empty: "No watches in handoff." },
  chats: { title: "Chats", empty: "No chats in progress." },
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
  if (!watch.issue || isChatWatch(watch)) return "chats";
  const kind = latestKindOf(watch) ?? "scoping";
  if (kind === "implementation") return "dev";
  if (kind === "handoff" || kind === "merge" || kind === "answer") return "handoff";
  return "scoping";
}
