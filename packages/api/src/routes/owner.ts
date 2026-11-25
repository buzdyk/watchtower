import { eq, like, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Team } from "@watchtower/contract";
import { chats, watches } from "../db/schema.ts";
import { HttpError } from "../http.ts";

// The watch or the chat of a row: exactly one of the two is set (ADR 0038).
export type Owner = { watchId: string; chatId: null } | { watchId: null; chatId: string };

export const ofWatch = (watchId: string): Owner => ({ watchId, chatId: null });
export const ofChat = (chatId: string): Owner => ({ watchId: null, chatId });

// The owner of a row that has both columns. The check of the store sets exactly one of them.
export function ownerOf(row: { watchId: string | null; chatId: string | null }): Owner {
  if (row.watchId !== null) return ofWatch(row.watchId);
  if (row.chatId !== null) return ofChat(row.chatId);
  throw new Error("a row with no watch and no chat");
}

// The rows of the table that the owner holds.
export function byOwner(table: { watchId: AnyPgColumn; chatId: AnyPgColumn }, owner: Owner): SQL {
  return owner.watchId !== null ? eq(table.watchId, owner.watchId) : eq(table.chatId, owner.chatId);
}

// The rows of the table whose watch or chat is of the team (ADR 0033, ADR 0038).
export const ownedByTeam = (table: { watchId: AnyPgColumn; chatId: AnyPgColumn }, team: Team): SQL =>
  sql`(exists (select 1 from ${watches} where ${watches.id} = ${table.watchId} and ${watches.team} = ${team}) or exists (select 1 from ${chats} where ${chats.id} = ${table.chatId} and ${chats.team} = ${team}))`;

// The rows whose issue key has the prefix of the team: the team of an issue key is the part before the "-"
// (teamOfKey). A Team has only A-Z and 0-9, so it has no wildcard of LIKE.
export const keyOfTeam = (key: AnyPgColumn, team: Team): SQL => like(key, `${team}-%`);

// Throws 400 on runId when the run is a run of a chat: the run of a chat has only search_web, record_extraction and
// suggest_issues of the watchtower tools (ADR 0038). what: the row that the chat run cannot make.
export function requireWatchRun<T extends { watchId: string | null }>(run: T, what: string): T & { watchId: string } {
  if (run.watchId === null) {
    const error = `a chat run makes no ${what}`;
    throw new HttpError(400, { error, issues: [{ path: "runId", message: error }] });
  }
  return run as T & { watchId: string };
}
