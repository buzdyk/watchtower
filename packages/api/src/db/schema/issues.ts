import { sql } from "drizzle-orm";
import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { HintAnswer, IssuePr, SightingStatus, Team } from "@watchtower/contract";
import { timestamptz, seq } from "./columns.ts";
import { watches } from "./watches.ts";

// A copy of each Linear issue of the teams.
export const issues = pgTable(
  "issues",
  {
    key: text("key").primaryKey(),
    team: text("team").$type<Team>().notNull(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    parent: text("parent"),
    labels: jsonb("labels").$type<string[]>().notNull(),
    description: text("description").notNull(),
    prs: jsonb("prs").$type<IssuePr[]>().notNull(),
    closedAt: timestamptz("closed_at"),
    updatedAt: timestamptz("updated_at").notNull(),
    syncedAt: timestamptz("synced_at").notNull(),
    // True: the issue can become a sighting. Linear created it after the first sync of its team started. Or it moved
    // in from a team that Watch Tower does not store, and Linear changed it after the first sync of its new team
    // started. Or a change after the first sync of its team gave it another status.
    sightable: boolean("sightable").notNull().default(false),
    // The keys that the issue had before it moved to another team (UpsertIssue.previousKeys). A done watch on one of
    // these keys stays done (ADR 0033). Empty for an issue that did not move, and for a row from before the column.
    previousKeys: jsonb("previous_keys").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    // When an upsert with statusSpans last replaced the spans of the issue (issue_status_spans), also with no spans.
    // Null: the spans were never read, and the key is in IssueCursor.noSpans.
    spansReadAt: timestamptz("spans_read_at"),
  },
  (t) => [index("issues_status_idx").on(t.status), index("issues_updated_at_idx").on(t.updatedAt)],
);

// The "blocks" relations of Linear: blocker blocks issue. The blocker can be in a team that Watch Tower
// does not store, so the row keeps its status and closedAt.
export const issueBlockers = pgTable(
  "issue_blockers",
  {
    issue: text("issue").notNull(),
    blocker: text("blocker").notNull(),
    status: text("status").notNull(),
    closedAt: timestamptz("closed_at"),
  },
  (t) => [primaryKey({ columns: [t.issue, t.blocker] })],
);

// The status spans of a synced issue (UpsertIssue.statusSpans): the time the issue spent in each Linear status. n: the
// order of the span, oldest first, from 0. An upsert with spans replaces all the spans of the issue, and the spans
// go with the row of the issue.
export const issueStatusSpans = pgTable(
  "issue_status_spans",
  {
    issue: text("issue")
      .notNull()
      .references(() => issues.key, { onDelete: "cascade" }),
    n: integer("n").notNull(),
    status: text("status"),
    startedAt: timestamptz("started_at").notNull(),
    endedAt: timestamptz("ended_at"),
  },
  (t) => [primaryKey({ columns: [t.issue, t.n] })],
);

// One row for each team: when the first sync of the team started. Issues of the team that Linear creates after it
// can become sightings.
export const issueSync = pgTable("issue_sync", {
  team: text("team").primaryKey(),
  firstSyncAt: timestamptz("first_sync_at").notNull(),
});

// One row for each team: when the last issue sync of the team ended with no error, and the Linear project that it read
// (null: the whole team). rescoping: a sync of a new scope started to write, and no sync ended with no error after it.
// No row before the first such sync or mark. A mark before the first sync with no error gives a null lastSyncAt.
export const issueSyncStatus = pgTable("issue_sync_status", {
  team: text("team").primaryKey(),
  lastSyncAt: timestamptz("last_sync_at"),
  project: text("project"),
  rescoping: boolean("rescoping").notNull().default(false),
  // The key of the Linear team of the last sync with no error (WT-1076). Null before the first such sync of a runner
  // that sends it.
  linearTeam: text("linear_team"),
});

// One sighting for each issue at most. A decided sighting stays, so the issue does not come back.
export const sightings = pgTable(
  "sightings",
  {
    seq,
    id: text("id").primaryKey(),
    issue: text("issue").notNull(),
    // The team of the issue row when the sighting opened, or when the issue moved to a new key or team. A decided
    // sighting keeps it after its issue row goes (WT-1076).
    team: text("team").$type<Team>().notNull(),
    status: text("status").$type<SightingStatus>().notNull(),
    message: text("message"),
    watchId: text("watch_id").references(() => watches.id),
    createdAt: timestamptz("created_at").notNull(),
    decidedAt: timestamptz("decided_at"),
  },
  (t) => [uniqueIndex("sightings_issue_unique").on(t.issue), index("sightings_status_idx").on(t.status)],
);

// The log of the Jev hints: one for each sighting and updatedAt of its issue. A hint for an older
// updatedAt stays. A hint is deleted with its sighting.
export const sightingHints = pgTable(
  "sighting_hints",
  {
    id: text("id").primaryKey(),
    sightingId: text("sighting_id")
      .notNull()
      .references(() => sightings.id, { onDelete: "cascade" }),
    forUpdatedAt: timestamptz("for_updated_at").notNull(),
    model: text("model").notNull(),
    pDev: doublePrecision("p_dev").notNull(),
    answer: text("answer").$type<HintAnswer>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("sighting_hints_sighting_updated_at_unique").on(t.sightingId, t.forUpdatedAt)],
);
