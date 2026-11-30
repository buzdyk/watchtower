import type { Actor, Via } from "@watchtower/contract";

// The words of a write that the overseer sent (ADR 0040): "by the overseer" for its own write, "by the user, via the
// overseer" for a write on behalf of the user. Null for each other write.
export function overseerWords(actor: string | null, via: Via): string | null {
  if (actor === "overseer") return "by the overseer";
  if (via === "overseer") return "by the user, via the overseer";
  return null;
}

// The words of the start actor of a watch in the header, after "Started".
const STARTED_BY: Record<Actor, string> = {
  user: "by the user",
  agent: "by an agent",
  watchtower: "by Watchtower",
  overseer: "by the overseer",
};

// The words after "Started": a start that the overseer sent has its words (overseerWords).
export const startedWords = (startedBy: Actor, via: Via) => overseerWords(startedBy, via) ?? STARTED_BY[startedBy];
