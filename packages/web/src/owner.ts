// The page of the watch or the chat of a row (ADR 0038). Exactly one of watchId and chatId is set; a row with neither,
// such as a feed event with no watch, has no page.
export function ownerPath(row: { watchId: string | null; chatId?: string | null }): string | null {
  if (row.watchId !== null) return `/watches/${encodeURIComponent(row.watchId)}`;
  if (row.chatId) return `/chats/${encodeURIComponent(row.chatId)}`;
  return null;
}
