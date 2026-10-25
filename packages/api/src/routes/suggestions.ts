import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import type { CreateSuggestion, Suggestion } from "@watchtower/contract";
import type { Store } from "../db/index.ts";
import { suggestions } from "../db/schema.ts";
import { HttpError, now } from "../http.ts";
import { requireRun } from "./runs.ts";

type SuggestionRow = typeof suggestions.$inferSelect;

const toSuggestion = ({ toolCallId: _t, ...row }: SuggestionRow): Suggestion => row;

// The issue lists of the watch, oldest first.
export function listSuggestions(store: Store, watchId: string): Suggestion[] {
  return store
    .select()
    .from(suggestions)
    .where(eq(suggestions.watchId, watchId))
    .orderBy(asc(suggestions.createdAt), asc(sql`rowid`))
    .all()
    .map(toSuggestion);
}

// Stores the list of the run in its watch. repeat is true when the store already has the tool call ID; row is then the stored row.
export function addSuggestion(
  store: Store,
  watchId: string,
  { runId, toolCallId, items }: CreateSuggestion,
): { row: Suggestion; repeat: boolean } {
  // The agent sends a tool call again when the response was lost. That call gets the stored row.
  if (toolCallId !== undefined) {
    const before = store.select().from(suggestions).where(eq(suggestions.toolCallId, toolCallId)).get();
    if (before) return { row: toSuggestion(before), repeat: true };
  }
  const run = requireRun(store, runId);
  if (run.watchId !== watchId) {
    const error = "the run is not a run of the watch";
    throw new HttpError(400, { error, issues: [{ path: "runId", message: error }] });
  }
  const row = store
    .insert(suggestions)
    .values({ id: randomUUID(), watchId, runId, items, toolCallId, createdAt: now() })
    .returning()
    .get();
  return { row: toSuggestion(row), repeat: false };
}
