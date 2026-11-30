import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { Actor, Via, Watch, Team } from "@watchtower/contract";
import { timestamptz, seq, fieldsWithout } from "./columns.ts";

export const watches = pgTable(
  "watches",
  {
    seq,
    id: text("id").primaryKey(),
    issue: text("issue"),
    // The team of the watch (ADR 0033). The claim, the wakeups and the run list filter by it.
    team: text("team").$type<Team>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
    // Set when the user marks the watch done, or when the merge of its PR does.
    doneAt: timestamptz("done_at"),
    // The pull request of the watch, and when the watch got it.
    prUrl: text("pr_url"),
    prOpenedAt: timestamptz("pr_opened_at"),
    // When the PR merged, and when the merge marked the watch done. A reopen keeps mergeDoneAt, so the merge
    // marks a watch done only once. A new PR clears both.
    prMergedAt: timestamptz("pr_merged_at"),
    mergeDoneAt: timestamptz("merge_done_at"),
    // The last verdict of the merge check of the runner on the PR (ADR 0021). A new PR clears it.
    mergeVerdict: jsonb("merge_verdict").$type<NonNullable<Watch["mergeVerdict"]>>(),
    // Who started the watch. Null for a watch from before the column: the migration does not fill it in.
    startedBy: text("started_by").$type<Actor>(),
    startedVia: text("started_via").$type<Via>(),
    // Who marked the watch done, and the via: the writer of Mark done, or watchtower with a null via for a close of
    // Watch Tower (closeIfNoBlocker: no work left, a published parent, the end of an ops or check run) or for the end
    // of an issue that left its team (doneReason). Null for a merge, an open watch, a watch from before the columns and
    // a close of Watch Tower that an older api wrote. The feed gives the actor user to a null done that is not a merge
    // and not the end of an ops or check run. Watch does not show them.
    doneBy: text("done_by").$type<Actor>(),
    doneVia: text("done_via").$type<Via>(),
    // Why Watch Tower ended the watch: left-team when its issue left its team (endWatchesOf), run-end when its ops run
    // or check run closed it (closeOpsWatch). A run-end that a migration found keeps the doneBy of the old close. Null for
    // each other done, for an open watch, and for an end from before the column that the migrations did not find.
    // Watch does not show it.
    doneReason: text("done_reason").$type<DoneReason>(),
    // True: each handoff run of the watch gets the full shape (Watch.fullHandoff). False for a watch from before the column.
    fullHandoff: boolean("full_handoff").notNull().default(false),
    // True for the watch of the test PR of the release checks (Watch.testPr, ADR 0027).
    testPr: boolean("test_pr").notNull().default(false),
  },
  (t) => [
    index("watches_issue_idx").on(t.issue),
    // At most one watch that is not done for an issue.
    uniqueIndex("watches_open_issue_unique").on(t.issue).where(sql`${t.doneAt} is null`),
  ],
);

// The PR log of a watch: one row for each PR that the watch had (watches.prUrl). When a new URL of the same PR
// (samePr) replaces the URL of the watch, the row of that URL gets the new URL. openedAt is the prOpenedAt of the
// watch when it got the PR, mergedAt the first prMergedAt. closedAt: the close time of GitHub of a PR closed with no
// merge. A closedAt that a runner before WT-1056 wrote is the time of its check. closedAt goes back to null when the
// runner sees the PR open again. The runner reports the close or merge of a done watch while the watch has waiting
// release checks, and once at each start of the runner for its current PR (GET /watches/unsettled-prs): a null
// mergedAt or closedAt of a done watch with no waiting release checks is known only as of the last start of the runner.
export const watchPrs = pgTable(
  "watch_prs",
  {
    seq,
    watchId: text("watch_id")
      .notNull()
      .references(() => watches.id),
    url: text("url").notNull(),
    openedAt: timestamptz("opened_at").notNull(),
    mergedAt: timestamptz("merged_at"),
    closedAt: timestamptz("closed_at"),
  },
  (t) => [primaryKey({ columns: [t.watchId, t.url] })],
);

// The columns of WatchPr.
export const watchPrFields = fieldsWithout(watchPrs, "watchId");

// The reason of an end of a watch by Watch Tower (watches.doneReason).
export type DoneReason = "left-team" | "run-end";

// The columns of Watch.
export const watchFields = fieldsWithout(watches, "doneBy", "doneVia", "doneReason");
