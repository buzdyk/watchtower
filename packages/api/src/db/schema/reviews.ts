import { type AnyPgColumn, boolean, index, integer, jsonb, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import type {
  Finding,
  FindingStatus,
  PutTestFailure,
  ReleaseCommit,
  ReleasePr,
  ReleaseStatus,
  ReplyRoundStatus,
  Severity,
  Team,
  Triage,
  Verdict,
} from "@watchtower/contract";
import { timestamptz, seq } from "./columns.ts";
import { runs } from "./runs.ts";
import { watches } from "./watches.ts";
import { extractions } from "./extractions.ts";

export const reviews = pgTable(
  "reviews",
  {
    seq,
    id: text("id").primaryKey(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    reviewerRunId: text("reviewer_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    coversSha: text("covers_sha"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("reviews_repo_pr_idx").on(t.repo, t.pr)],
);

export const findings = pgTable(
  "findings",
  {
    seq,
    id: text("id").primaryKey(),
    reviewId: text("review_id")
      .notNull()
      .references(() => reviews.id),
    label: text("label").notNull(),
    severity: text("severity").$type<Severity>().notNull(),
    path: text("path").notNull(),
    line: integer("line").notNull(),
    endLine: integer("end_line"),
    side: text("side").$type<Finding["side"]>().notNull(),
    scenario: text("scenario").notNull(),
    fix: text("fix").notNull(),
    pinningTest: text("pinning_test"),
    // Set by each answer and each verdict, so the status does not depend on the order of two tables.
    status: text("status").$type<FindingStatus>().notNull().default("open"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [unique("findings_review_label_unique").on(t.reviewId, t.label)],
);

export const findingAnswers = pgTable(
  "finding_answers",
  {
    seq,
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id),
    triage: text("triage").$type<Triage>().notNull(),
    body: text("body").notNull(),
    fixedIn: text("fixed_in"),
    pinningTest: text("pinning_test"),
    linkedIssue: text("linked_issue"),
    // A filed finding with no Linear issue yet: the extraction that holds it (WT-141).
    extractionId: text("extraction_id").references((): AnyPgColumn => extractions.id),
    authorRunId: text("author_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("finding_answers_finding_idx").on(t.findingId)],
);

export const findingVerdicts = pgTable(
  "finding_verdicts",
  {
    seq,
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id),
    verdict: text("verdict").$type<Verdict>().notNull(),
    body: text("body").notNull(),
    authorRunId: text("author_run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("finding_verdicts_finding_idx").on(t.findingId)],
);

// The draft replies of an answer run (ReplyRound).
export const replyRounds = pgTable(
  "reply_rounds",
  {
    seq,
    id: text("id").primaryKey(),
    watchId: text("watch_id")
      .notNull()
      .references((): AnyPgColumn => watches.id),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    pushSha: text("push_sha").notNull(),
    status: text("status").$type<ReplyRoundStatus>().notNull(),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [index("reply_rounds_watch_idx").on(t.watchId)],
);

// The record of a release ops run (ADR 0023), one for each release run.
export const releases = pgTable(
  "releases",
  {
    seq,
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id),
    // The team of the run (ADR 0033). number counts the done releases of each team.
    team: text("team").$type<Team>().notNull(),
    status: text("status").$type<ReleaseStatus>().notNull(),
    sha: text("sha"),
    prevSha: text("prev_sha"),
    failedStep: text("failed_step"),
    prs: jsonb("prs").$type<ReleasePr[]>().notNull(),
    commits: jsonb("commits").$type<ReleaseCommit[]>().notNull().default([]),
    prsError: text("prs_error"),
    // The failed test files of the test phase of op_resolve (WT-1154). The API reads the issue and the state from the extraction.
    testFailures: jsonb("test_failures").$type<PutTestFailure[]>().notNull().default([]),
    startedAt: timestamptz("started_at").notNull(),
    finishedAt: timestamptz("finished_at"),
    // The publish of the release (ADR 0026). number: the highest number of the team + 1 when the release becomes done,
    // not a serial column, which numbers each row. The unique index allows many nulls.
    number: integer("number"),
    tag: text("tag"),
    githubUrl: text("github_url"),
    commentedIssues: jsonb("commented_issues").$type<string[]>().notNull().default([]),
    publishedAt: timestamptz("published_at"),
    publishError: text("publish_error"),
  },
  (t) => [uniqueIndex("releases_run_unique").on(t.runId), uniqueIndex("releases_team_number_unique").on(t.team, t.number)],
);

// The seq keeps the order of the replies in the round.
export const replies = pgTable(
  "replies",
  {
    seq,
    id: text("id").primaryKey(),
    roundId: text("round_id")
      .notNull()
      .references(() => replyRounds.id),
    threadId: text("thread_id").notNull(),
    pr: integer("pr").notNull(),
    path: text("path"),
    label: text("label"),
    triage: text("triage").$type<Triage>().notNull(),
    body: text("body").notNull(),
    resolve: boolean("resolve").notNull(),
    dropped: boolean("dropped").notNull().default(false),
    postedAt: timestamptz("posted_at"),
  },
  (t) => [index("replies_round_idx").on(t.roundId)],
);
