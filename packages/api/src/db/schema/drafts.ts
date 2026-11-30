import { type AnyPgColumn, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { DraftAction, EpicMember, PublishFailure } from "@watchtower/contract";
import { timestamptz, seq } from "./columns.ts";
import { runs } from "./runs.ts";

// The spec drafts of an epic during scoping (ADR 0008). One draft for each root issue.
export const drafts = pgTable("drafts", {
  root: text("root").primaryKey(),
  // The run that may change the draft. A later run on the root takes it over.
  runId: text("run_id")
    .notNull()
    .references((): AnyPgColumn => runs.id),
  // The root first, then its children.
  members: jsonb("members").$type<EpicMember[]>().notNull(),
  completedAt: timestamptz("completed_at"),
  updatedAt: timestamptz("updated_at").notNull(),
  // Why the last publish stopped. A new publish and the open of a new run clear it. The changes of a check
  // stay until a turn of the run reads them.
  publishFailure: jsonb("publish_failure").$type<PublishFailure>(),
});

// One document of a draft for each ref. The seq keeps the order of the first save.
export const draftDocs = pgTable(
  "draft_docs",
  {
    seq,
    root: text("root")
      .notNull()
      .references(() => drafts.root),
    ref: text("ref").notNull(),
    action: text("action").$type<DraftAction>().notNull(),
    title: text("title").notNull(),
    markdown: text("markdown").notNull(),
    blockedBy: jsonb("blocked_by").$type<string[]>().notNull(),
    problems: jsonb("problems").$type<string[]>().notNull(),
    linearKey: text("linear_key"),
    writtenAt: timestamptz("written_at"),
    relatedAt: timestamptz("related_at"),
    publishedAt: timestamptz("published_at"),
    previous: text("previous"),
    linearUpdatedAt: timestamptz("linear_updated_at"),
    // The turn of the last save. The first save of a new turn sets previous.
    turn: text("turn").notNull(),
  },
  (t) => [primaryKey({ columns: [t.root, t.ref] })],
);
