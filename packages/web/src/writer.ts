import type { Via } from "@watchtower/contract";

// The words of a write that the overseer sent (ADR 0040): "by the overseer" for its own write, "by the user, via the
// overseer" for a write on behalf of the user. Null for each other write.
export function overseerWords(actor: string | null, via: Via): string | null {
  if (actor === "overseer") return "by the overseer";
  if (via === "overseer") return "by the user, via the overseer";
  return null;
}
