import { bigint, boolean, index, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import type { CheckoutUpdateStatus, DiskSpace, LinearCheck, StackReport, TargetRepo } from "@watchtower/contract";
import { timestamptz } from "./columns.ts";

// One row for each team: the last report of the update of the primary checkout of the runner of the team. No row
// before the first report.
export const checkoutReport = pgTable("checkout_report", {
  team: text("team").primaryKey(),
  status: text("status").$type<CheckoutUpdateStatus>().notNull(),
  base: text("base").notNull(),
  commit: text("commit"),
  behind: integer("behind"),
  reason: text("reason"),
  reportedAt: timestamptz("reported_at").notNull(),
});

// The last check of the disks of the runner of each team, in one row for each team, as the checkout report.
export const diskReport = pgTable("disk_report", {
  team: text("team").primaryKey(),
  minFree: bigint("min_free", { mode: "number" }).notNull(),
  disks: jsonb("disks").$type<DiskSpace[]>().notNull(),
  held: boolean("held").notNull(),
  reportedAt: timestamptz("reported_at").notNull(),
});

// One row for each team: the last snapshot of the worktree stacks of the host (ADR 0032), as the checkout report.
// A new snapshot replaces the row. stacks is null when docker compose ls failed, and error says why. The run ids are
// checked on the write: an id that is not a run is stored as null.
export const stacksReport = pgTable("stacks_report", {
  team: text("team").primaryKey(),
  stacks: jsonb("stacks").$type<StackReport[]>(),
  error: text("error"),
  reportedAt: timestamptz("reported_at").notNull(),
});

// One row for each team (ADR 0033): the last report of the state of the claim of the runner of the team, and its
// runner lease. No row before the first report, lease or drain record of the team. The three claim columns are all
// null when the runner claims runs. reportedAt is null when a lease or a drain record made the row and no report came
// yet. The three lease columns are all null when no runner holds the lease.
export const runnerReport = pgTable("runner_report", {
  team: text("team").primaryKey(),
  claimStopReason: text("claim_stop_reason"),
  claimStopSince: timestamptz("claim_stop_since"),
  claimRetryAt: timestamptz("claim_retry_at"),
  // The pause of the runner at a Claude usage limit. Null when the runner is not paused.
  usageLimitSince: timestamptz("usage_limit_since"),
  usageLimitResetsAt: timestamptz("usage_limit_resets_at"),
  usageLimitType: text("usage_limit_type"),
  // The GitHub repo (owner/name) and the CONTRACT_VERSION of the runner. Null when the runner did not send them.
  repo: text("repo"),
  contract: text("contract"),
  // The agent turns of the runner (ReportRunner.slots). Null when the runner did not send them.
  slotsMaxRuns: integer("slots_max_runs"),
  slotsActive: integer("slots_active"),
  slotsForced: integer("slots_forced"),
  // The chat turns (WT-929). Null for a report from before them: it reads as 0.
  slotsChats: integer("slots_chats"),
  // The host and the code version of the runner (ReportRunner.host, ReportRunner.code). Null when the runner did not
  // send them.
  host: text("host"),
  codeCommit: text("code_commit"),
  codeDigest: text("code_digest"),
  // The open PRs of the team and the limit of max_open_prs (ReportRunner.openPrs). Null when the team has no limit,
  // when the runner has no count yet, or when the runner did not send them.
  openPrsCount: integer("open_prs_count"),
  openPrsLimit: integer("open_prs_limit"),
  // The state of the target repo (ReportRunner.targetRepo), as one value: its worktreeFailure is a nested record. Null
  // when the runner did not send it.
  targetRepo: jsonb("target_repo").$type<TargetRepo>(),
  // The check of the Linear team with LINEAR_TOKEN (ReportRunner.linear), as one value. Null when the runner did not
  // send it.
  linear: jsonb("linear").$type<LinearCheck>(),
  reportedAt: timestamptz("reported_at"),
  leaseRunner: text("lease_runner"),
  leasePid: integer("lease_pid"),
  leaseExpiresAt: timestamptz("lease_expires_at"),
  // The last take or renew of the lease that held, by the clock of the API. The release keeps it.
  heartbeatAt: timestamptz("heartbeat_at"),
  // The drain record of the team (WT-818). Null when the team has none. drainOpsRunId is null also for a drain of
  // make runner or make up in a console. The write that ends the ops run of the record clears it.
  drainOpsRunId: text("drain_ops_run_id"),
  drainRunner: text("drain_runner"),
  drainSince: timestamptz("drain_since"),
  drainUntil: timestamptz("drain_until"),
  // The stop of a person on the drain line of the Ops page (WT-997). Null until a person presses Stop.
  drainStopAt: timestamptz("drain_stop_at"),
});

// The log of the runner lease of each team: runner_report keeps only the last lease and heartbeat. The take of the
// lease writes a row for a restart or after a heartbeat gap (see leaseLogRow). at is by the clock of the API.
export const runnerLeaseLog = pgTable(
  "runner_lease_log",
  {
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    team: text("team").notNull(),
    at: timestamptz("at").notNull(),
    runner: text("runner").notNull(),
    pid: integer("pid"),
    restart: boolean("restart").notNull(),
    // The last heartbeat before the take, when the take came after a gap. Null when no gap.
    gapFrom: timestamptz("gap_from"),
  },
  (t) => [index("runner_lease_log_team_at_idx").on(t.team, t.at)],
);

// One row for each team: the last report of the supervisor of the team (ADR 0017, ADR 0033). No row before the first
// report. A new report of the team replaces it.
export const supervisorReport = pgTable("supervisor_report", {
  team: text("team").primaryKey(),
  pid: integer("pid").notNull(),
  reportedAt: timestamptz("reported_at").notNull(),
});
