import { type AnyPgColumn, index, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type {
  Via,
  AskStatus,
  CheckStatus,
  ExtractionAction,
  ExtractionDecider,
  ExtractionStatus,
  SearchInjection,
  SearchSource,
  SearchStatus,
  SuggestionItem,
  Team,
} from "@watchtower/contract";
import { timestamptz, seq, oneOwner } from "./columns.ts";
import { runs, messages } from "./runs.ts";
import { releases } from "./reviews.ts";
import { watches } from "./watches.ts";
import { chats } from "./chats.ts";

// Work without a ticket that an agent recorded in a run.
export const extractions = pgTable(
  "extractions",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    team: text("team").$type<Team>().notNull(),
    status: text("status").$type<ExtractionStatus>().notNull(),
    issue: text("issue"),
    // Why the last filing failed for good.
    error: text("error"),
    // The commit of a fixed extraction.
    sha: text("sha"),
    // The watch that the link started after Scope or Dev.
    startedWatchId: text("started_watch_id").references(() => watches.id),
    // Who took the last action. Null while unfiled and not filing.
    decidedBy: text("decided_by").$type<ExtractionDecider>(),
    decidedVia: text("decided_via").$type<Via>(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    // The user message of the last Fix here. Null before Fix here, and for a Fix here from before the column.
    fixMessageId: text("fix_message_id").references(() => messages.id),
    createdAt: timestamptz("created_at").notNull(),
    // When the extraction got filed, dropped or fixed. Null while it is unfiled or fixing.
    decidedAt: timestamptz("decided_at"),
  },
  (t) => [
    index("extractions_watch_idx").on(t.watchId),
    index("extractions_chat_idx").on(t.chatId),
    uniqueIndex("extractions_tool_call_idx").on(t.toolCallId),
    oneOwner("extractions_one_owner", t),
  ],
);

// An action that only the user can do, which the agent of a run recorded with record_ask.
export const asks = pgTable(
  "asks",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<AskStatus>().notNull(),
    // The page of the action and its label. Null when the agent gave no page.
    url: text("url"),
    urlLabel: text("url_label"),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
    // When the user marked the ask done or dismissed it.
    closedAt: timestamptz("closed_at"),
  },
  (t) => [
    index("asks_watch_idx").on(t.watchId),
    index("asks_chat_idx").on(t.chatId),
    index("asks_status_idx").on(t.status),
    uniqueIndex("asks_tool_call_idx").on(t.toolCallId),
    oneOwner("asks_one_owner", t),
  ],
);

// A release check that the agent of a run recorded with record_check (ADR 0024). It waits for the first done
// release that brings the PR of its watch, or that starts after the merge of the PR. That release starts a check run, which records its result.
export const checks = pgTable(
  "checks",
  {
    seq,
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").$type<CheckStatus>().notNull(),
    releaseId: text("release_id").references(() => releases.id),
    checkRunId: text("check_run_id").references((): AnyPgColumn => runs.id),
    resultBody: text("result_body"),
    extractionId: text("extraction_id").references(() => extractions.id),
    askId: text("ask_id").references(() => asks.id),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
    doneAt: timestamptz("done_at"),
  },
  (t) => [
    index("checks_watch_idx").on(t.watchId),
    index("checks_status_idx").on(t.status),
    index("checks_check_run_idx").on(t.checkRunId),
    uniqueIndex("checks_tool_call_idx").on(t.toolCallId),
  ],
);

// A search of the web by a run (search_web). No column holds the text of a page.
export const searches = pgTable(
  "searches",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    question: text("question").notNull(),
    status: text("status").$type<SearchStatus>().notNull(),
    summary: text("summary"),
    sources: jsonb("sources").$type<SearchSource[]>().notNull(),
    queries: jsonb("queries").$type<string[]>().notNull(),
    fetched: jsonb("fetched").$type<string[]>().notNull(),
    error: text("error"),
    // The Jev score of the fetched pages (WT-683). Null with no score.
    injection: jsonb("injection").$type<SearchInjection>(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    index("searches_watch_idx").on(t.watchId),
    index("searches_chat_idx").on(t.chatId),
    uniqueIndex("searches_tool_call_idx").on(t.toolCallId),
    oneOwner("searches_one_owner", t),
  ],
);

// An issue list that the agent of a chat sent with suggest_issues (ADR 0038).
export const suggestions = pgTable(
  "suggestions",
  {
    seq,
    id: text("id").primaryKey(),
    // Exactly one of watchId and chatId is set (ADR 0038).
    watchId: text("watch_id").references(() => watches.id),
    chatId: text("chat_id").references(() => chats.id),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    // In the order of the agent.
    items: jsonb("items").$type<SuggestionItem[]>().notNull(),
    // The agent tool call that made the row.
    toolCallId: text("tool_call_id"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [
    index("suggestions_watch_idx").on(t.watchId),
    index("suggestions_chat_idx").on(t.chatId),
    uniqueIndex("suggestions_tool_call_idx").on(t.toolCallId),
    oneOwner("suggestions_one_owner", t),
  ],
);

// The hints of Jev on unfiled extractions. One for each extraction and question. The hints stay after the
// action of the user.
export const extractionHints = pgTable(
  "extraction_hints",
  {
    id: text("id").primaryKey(),
    extractionId: text("extraction_id")
      .notNull()
      .references(() => extractions.id, { onDelete: "cascade" }),
    // The decision and the variant, for example "extraction@v1".
    question: text("question").notNull(),
    model: text("model").notNull(),
    probabilities: jsonb("probabilities").$type<Record<ExtractionAction, number>>().notNull(),
    answer: text("answer").$type<ExtractionAction>(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("extraction_hints_extraction_question_unique").on(t.extractionId, t.question)],
);
