import { z } from "zod";
import { BlockerKey, IssueKey, Team, TeamFilter, Timestamp } from "./base.ts";

// --- Issues ------------------------------------------------------------------

// The team of a route that keeps one state for each team (ADR 0033). The query must have it: a runner of a second
// team must not act as WT.
export const TeamQuery = z.object({ team: Team });

// --- Team tokens -------------------------------------------------------------

// A team token acts only for its team (docs/team-tokens.md). Only the global token makes and revokes them. The token
// carries only the team: the runner reads the repo from the origin of the checkout that it starts in.
export const TeamTokenRepo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
export const TeamTokenCreate = z.object({ team: Team });
export const TeamToken = z.object({
  id: z.uuid(),
  team: Team,
  // The repo of a token from before the team-only tokens. Null for a token of the team only.
  repo: z.string().nullable(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
// The answer of POST /team-tokens: the only answer with the token.
export const TeamTokenCreated = TeamToken.extend({ token: z.string() });
// The team of the token of the request. Null for the global token, or for no token.
export const TokenSelf = z.object({ team: Team.nullable() });
// The payload of a team token: its team, which a runner reads with no call. A token from before the team-only tokens
// also has a repo: the runner ignores it.
export const TeamTokenPayload = z.object({ v: z.literal(1), team: Team, repo: TeamTokenRepo.optional() });

// --- Teams -------------------------------------------------------------------

// A row of the teams table: a team of the api (ADR 0033). A person makes it in the web app, before the token of the
// team. The runner does not make it.
export const TeamRow = z.strictObject({ team: Team, createdAt: z.string() });
// The body of POST /teams.
export const TeamCreate = z.strictObject({ team: Team });

// The answer of DELETE /teams/:team: the team, and the count of each kind of row that the delete revoked or removed.
export const TeamDeleted = z.object({
  team: Team,
  revokedTokens: z.number().int().nonnegative(),
  issues: z.number().int().nonnegative(),
  sightings: z.number().int().nonnegative(),
  settingsVersions: z.number().int().nonnegative(),
});

export const IssuePr = z.object({ url: z.string().url(), title: z.string() });

// An issue that blocks another one: the "blocks" relation of Linear. The blocker can be in a team that
// Watch Tower does not store, so the relation keeps its key, its status and its closedAt.
export const IssueBlocker = z.object({
  key: BlockerKey,
  // The title of the blocker, from the synced issues. Null when the store has no row for the blocker.
  title: z.string().nullable().default(null),
  // The name of the workflow state of the blocker, for example "In Progress".
  status: z.string(),
  // When the blocker was completed or canceled.
  closedAt: Timestamp.nullable(),
});

// A copy of a Linear issue. Linear stays the source of truth.
export const Issue = z.object({
  key: IssueKey,
  team: Team,
  title: z.string(),
  // The name of the workflow state, for example "Todo".
  status: z.string(),
  parent: IssueKey.nullable(),
  labels: z.array(z.string()),
  description: z.string(),
  // The GitHub PR links of the issue.
  prs: z.array(IssuePr),
  // When the issue was completed or canceled.
  closedAt: Timestamp.nullable(),
  // The updatedAt of the issue in Linear.
  updatedAt: Timestamp,
  // When the API last wrote the row.
  syncedAt: Timestamp,
  // The issues that block the issue, sorted by key: the team, then the number.
  blockers: z.array(IssueBlocker),
});

// A comma list of IssueKey, for example "WT-1,WT-2". Parsed as the status of ExtractionListQuery.
const IssueKeyList = z
  .string()
  .transform((value) => value.split(","))
  .pipe(z.array(IssueKey).min(1));

// GET /issues. status and keys both apply. keys: only the rows of these keys. A key without a row is not in the
// result. No filter gives all the rows.
export const IssueListQuery = z.object({ status: z.string().optional(), keys: IssueKeyList.optional() }).extend(TeamFilter.shape);

// GET /watches, newest first. issue and issues both apply. issues: only the watches of these issues, in any state.
// No filter gives all the watches.
export const WatchListQuery = z.object({ issue: IssueKey.optional(), issues: IssueKeyList.optional() }).extend(TeamFilter.shape);

// Only the key, the title and the team of a synced issue. The team is the team of the row, not the prefix of the key
// (an issue that moves to another team can keep its key).
export const IssueTitle = Issue.pick({ key: true, title: true, team: true });

// The Linear statuses of a closed issue. An issue in another status is closed when it has a closedAt: a team can
// name its own completed status, for example "Released".
export const CLOSED_STATUSES = ["Done", "Canceled", "Duplicate"];

export const isClosed = (issue: Pick<Issue, "status" | "closedAt">) =>
  issue.closedAt !== null || CLOSED_STATUSES.includes(issue.status);

// A time that the issue spent in one Linear status: the stateHistory of the issue in Linear. endedAt: null for the
// current status.
export const IssueStatusSpan = z.object({
  // The name of the Linear state, for example "In Progress". Null when Linear gives no state.
  status: z.string().min(1).nullable(),
  startedAt: Timestamp,
  endedAt: Timestamp.nullable(),
});

// The API sets syncedAt. The blockers come with SetIssueBlockers.
export const UpsertIssue = Issue.omit({ syncedAt: true, blockers: true }).extend({
  // The createdAt of the issue in Linear. The API does not store it.
  createdAt: Timestamp,
  // The keys the issue had before it moved to another team. The API deletes their rows and stores these keys: a done
  // watch on one of them stays done (ADR 0033).
  previousKeys: z.array(IssueKey).default([]),
  // True when the issue moved in from a team outside the sync of the runner. Linear keeps the createdAt of the
  // issue after the move, so the API decides sightable by the updatedAt, also when it stores a row of the previous
  // key (ADR 0033). The API does not store it.
  movedIn: z.boolean().default(false),
  // The status spans of the issue, oldest first. They replace the stored spans of the issue, also when the stored row
  // is newer. Absent: the stored spans stay.
  statusSpans: z.array(IssueStatusSpan).optional(),
});

export const UpsertIssues = z.array(UpsertIssue);

// The query of PUT /issues. fetchStartedAt: when the sync started to get all the issues from Linear. Each team has
// its own first sync. The first PUT /issues with an issue of a team sets the first sync of the team to the earlier of
// fetchStartedAt and the time of the PUT. With no fetchStartedAt, it sets it to the time of the PUT. rescope: the
// sync reads all the issues of a new scope of the team. A new issue with no stored row of a previous key is then not
// sightable: the issues that exist when the team starts to see them are not sightings (ADR 0002).
export const UpsertIssuesQuery = z.object({
  fetchStartedAt: Timestamp.optional(),
  rescope: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
});

// The keys of the issues that Linear deleted or moved out of the teams. The API deletes their rows, and the open watch
// of each key ends (ISSUE_LEFT_TEAM).
export const RemoveIssues = z.array(IssueKey);

// One "blocks" relation: blocker blocks issue.
// The sync sends no title: the API reads it from the synced issues.
export const IssueBlocking = z.object({ issue: IssueKey, blocker: IssueBlocker.omit({ title: true }) });

// The "blocks" relations. With a team, they replace the stored relations whose blocked issue is of the team. With
// no team, they replace all the stored relations. So a removed relation goes.
export const SetIssueBlockers = z.array(IssueBlocking);

// Where the sync continues: the highest stored updatedAt of the issues of the team, and the keys of those issues
// with that updatedAt. With no team, of all the issues. Null and no keys when no such issue is stored. noSpans: up to
// ISSUE_NO_SPANS_MAX keys of the stored issues of the team whose spans were never read, the newest update first.
// project: the Linear project of the last sync of the team with no error, as the sync resolved it. Null for the
// whole team, and before the first such sync. rescoping: a sync of a new scope started to remove or write issues, and no
// sync ended with no error after it. The store can then hold the issues of two scopes. An api from before it gives none.
// linearTeam: the key of the Linear team of the last sync of the team with no error. Null before the first such sync of
// a runner that sends it.
export const IssueCursor = z.object({
  at: Timestamp.nullable(),
  keys: z.array(IssueKey),
  noSpans: z.array(IssueKey),
  project: z.string().nullable().default(null),
  rescoping: z.boolean().default(false),
  linearTeam: z.string().nullable().default(null),
});

// The body of POST /issues/sync: the project of the sync, as the sync resolved it. Null or no body: the whole team.
// linearTeam: the key of the Linear team that the sync read. Null or none: a runner from before it.
export const SyncIssues = z.strictObject({
  linearTeam: Team.nullable().default(null),
  project: z.string().min(1).nullable().default(null),
});

// The most keys in IssueCursor.noSpans.
export const ISSUE_NO_SPANS_MAX = 50;

// When the last issue sync ended with no error. Null before the first such sync. When every sync
// fails, the time stays old, so a reader can see that the copy is stale.
export const IssueSyncStatus = z.object({ lastSyncAt: Timestamp.nullable() });

export type TeamQuery = z.input<typeof TeamQuery>;
export type IssuePr = z.infer<typeof IssuePr>;
export type IssueBlocker = z.infer<typeof IssueBlocker>;
export type IssueBlocking = z.infer<typeof IssueBlocking>;
export type Issue = z.infer<typeof Issue>;
export type IssueTitle = z.infer<typeof IssueTitle>;
export type IssueStatusSpan = z.infer<typeof IssueStatusSpan>;
export type UpsertIssue = z.input<typeof UpsertIssue>;
export type IssueCursor = z.infer<typeof IssueCursor>;
export type IssueSyncStatus = z.infer<typeof IssueSyncStatus>;
export type SyncIssues = z.input<typeof SyncIssues>;
export type TeamTokenCreate = z.input<typeof TeamTokenCreate>;
export type TeamToken = z.infer<typeof TeamToken>;
export type TeamTokenCreated = z.infer<typeof TeamTokenCreated>;
export type TeamDeleted = z.infer<typeof TeamDeleted>;
export type TeamRow = z.infer<typeof TeamRow>;
export type TeamCreate = z.input<typeof TeamCreate>;
export type TokenSelf = z.infer<typeof TokenSelf>;
export type TeamTokenPayload = z.infer<typeof TeamTokenPayload>;
