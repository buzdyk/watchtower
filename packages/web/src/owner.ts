import type { Team } from "@watchtower/contract";
import { itemPath } from "./team.tsx";

// The pages of a watch, a chat and a run, under the team of the item when the row has it. A row with no team gives the
// path with no team: its route loads the item to find its team.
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
