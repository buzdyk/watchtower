import { sql } from "drizzle-orm";
import { type AnyPgColumn, check, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { Actor, Via, Team } from "@watchtower/contract";
import { timestamptz, seq, fieldsWithout } from "./columns.ts";
import { extractions, asks } from "./extractions.ts";

// A chat (ADR 0038): a person leads it in the primary checkout of the runner. It has runs of kind chat, messages,
// extractions, searches and suggestions, and no issue.
export const chats = pgTable(
  "chats",
  {
    seq,
    id: text("id").primaryKey(),
    // The team of the chat (ADR 0033). The claim, the wakeups and the run list filter by it.
    team: text("team").$type<Team>().notNull(),
    // Who started the chat. Null for a chat that moved from a watch with no startedBy.
    startedBy: text("started_by").$type<Actor>(),
    startedVia: text("started_via").$type<Via>(),
    createdAt: timestamptz("created_at").notNull(),
    // Set by Close, null after Open.
    closedAt: timestamptz("closed_at"),
    // Who closed the chat last, and the via. Null for a chat from before the columns. Chat does not show them.
    closedBy: text("closed_by").$type<Actor>(),
    closedVia: text("closed_via").$type<Via>(),
    // The extraction or the ask whose Chat started the chat. At most one of the two is set.
    extractionId: text("extraction_id").references((): AnyPgColumn => extractions.id),
    askId: text("ask_id").references((): AnyPgColumn => asks.id),
    // The summary title of the runner, the model that wrote it and when the api stored it. Null before the
    // first summary title: the chat then has the first line of its prompt as its title.
    summaryTitle: text("summary_title"),
    summaryTitleModel: text("summary_title_model"),
    summaryTitleAt: timestamptz("summary_title_at"),
    // When the user asked for a new summary title. Null when no request waits. The title of the runner clears it.
    titleRequestedAt: timestamptz("title_requested_at"),
  },
  (t) => [
    // An item has one chat at most.
    uniqueIndex("chats_extraction_unique").on(t.extractionId).where(sql`${t.extractionId} is not null`),
    uniqueIndex("chats_ask_unique").on(t.askId).where(sql`${t.askId} is not null`),
    check("chats_one_item", sql`${t.extractionId} is null or ${t.askId} is null`),
  ],
);

// The columns of Chat. The summary title columns give the title facts of ChatListItem and ChatWithRuns.
export const chatFields = fieldsWithout(chats, "closedBy", "closedVia", "summaryTitle", "summaryTitleModel", "summaryTitleAt", "titleRequestedAt");
