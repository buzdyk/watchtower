import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { CreateSuggestion, Suggestion } from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { fields, type Row, suggestions } from "../db/schema.ts";
import { HttpError, now } from "../http.ts";
import { byOwner, type Owner } from "./owner.ts";
import { requireRun } from "./runs.ts";

type SuggestionRow = Row<typeof suggestions>;

const toSuggestion = ({ toolCallId: _t, ...row }: SuggestionRow): Suggestion => row;

// The issue lists of the watch or the chat, oldest first.
export async function listSuggestions(store: Reader, owner: Owner): Promise<Suggestion[]> {
  const rows = await store
    .select(fields(suggestions))
    .from(suggestions)
    .where(byOwner(suggestions, owner))
    .orderBy(asc(suggestions.createdAt), asc(suggestions.seq));
  return rows.map(toSuggestion);
}

// Stores the list of the run in its watch or its chat. repeat is true when the store already has the tool call ID; row is then the stored row.
// checkRepeat runs on the stored row before it goes back, for example the team check of a team token.
export async function addSuggestion(
  store: Store,
  owner: Owner,
  { runId, toolCallId, items }: CreateSuggestion,
  checkRepeat: (row: Suggestion) => Promise<void> = async () => {},
): Promise<{ row: Suggestion; repeat: boolean }> {
  // The agent sends a tool call again when the response was lost. That call gets the stored row.
  if (toolCallId !== undefined) {
    const before = await first(store.select(fields(suggestions)).from(suggestions).where(eq(suggestions.toolCallId, toolCallId)).limit(1));
    if (before) {
      await checkRepeat(toSuggestion(before));
      return { row: toSuggestion(before), repeat: true };
    }
  }
  const run = await requireRun(store, runId);
  if (run.watchId !== owner.watchId || run.chatId !== owner.chatId) {
    const error = `the run is not a run of the ${owner.chatId !== null ? "chat" : "watch"}`;
    throw new HttpError(400, { error, issues: [{ path: "runId", message: error }] });
  }
  const [row] = await store
    .insert(suggestions)
    .values({ id: randomUUID(), ...owner, runId, items, toolCallId, createdAt: now() })
    .returning(fields(suggestions));
  return { row: toSuggestion(row!), repeat: false };
}
