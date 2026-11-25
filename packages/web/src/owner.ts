import type { Team } from "@watchtower/contract";
import { teamOfIssue } from "./runners.tsx";
import { itemPath } from "./team.tsx";

// The team of a row with the issue of its watch: the prefix of the key. Null for a row with no issue: the path with no
// team loads the item to find its team.
export const teamOf = (issue: string | null | undefined): Team | null => (issue ? teamOfIssue(issue) : null);

// The pages of a watch, a chat and a run, under the team of the item when the row has it.
export const watchPath = (watchId: string, team?: Team | null) => itemPath(team, `/watches/${encodeURIComponent(watchId)}`);
export const chatPath = (chatId: string, team?: Team | null) => itemPath(team, `/chats/${encodeURIComponent(chatId)}`);
export const runPath = (runId: string, team?: Team | null) => itemPath(team, `/runs/${encodeURIComponent(runId)}`);

// The page of the watch or the chat of a row (ADR 0038). Exactly one of watchId and chatId is set; a row with neither,
// such as a feed event with no watch, has no page.
export function ownerPath(row: { watchId: string | null; chatId?: string | null }, team?: Team | null): string | null {
  if (row.watchId !== null) return watchPath(row.watchId, team);
  if (row.chatId) return chatPath(row.chatId, team);
  return null;
}
