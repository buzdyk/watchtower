import { z } from "zod";
import { Id, IssueKey, Timestamp } from "./base.ts";

// --- Usage -------------------------------------------------------------------

// The token usage and the estimated cost of the Agent SDK queries of the runs. The store keeps each row with no
// retention limit, not in activity.

// The query of the runner that gave the usage: a turn of a run, a search of the web, an ops query, or a summary title
// of a chat.
export const UsageSource = z.enum(["turn", "search", "ops", "title"]);
// The price table of costUsd, from the SDK. list: the list prices of Claude Code. managed: the rates of the managed
// settings of the organization. unknown: no price matched the model, so costUsd is a guess.
export const CostBasis = z.enum(["list", "managed", "unknown"]);

// The bound of each token field of one stored row: the api clamps the row to it. A sum of up to 900,000 rows stays
// below 2^53, so a read of the totals gives an exact integer, and UsageTotals parses it.
export const MAX_USAGE_TOKENS = 1e10;
// The bound of costUsd of one model of a body.
export const MAX_USAGE_COST_USD = 1e6;

// A token field of a body: a total of the session, so a long session can go above MAX_USAGE_TOKENS.
const tokens = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ModelUsage = z.object({
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadInputTokens: tokens,
  cacheCreationInputTokens: tokens,
  // An estimate. costBasis gives the price table.
  costUsd: z.number().min(0).max(MAX_USAGE_COST_USD),
  costBasis: CostBasis,
});

// The body of POST /runs/:id/usage: the modelUsage of the SDK result of one query, by model ID. The SDK adds up the
// modelUsage of all the turns of a session, so the body carries the totals of the session, and the api stores the
// difference to the newest body of the session that is not late, in the order of at. A field below that body, or a
// model of that body that is not in the body, is a reset: the api stores the body as is. A body with an at before that
// body, or with the same at and a reset, is late: it adds a query and no tokens. key: the runner makes it for each
// query, so a retry of the same query adds no row. sessionId: the SDK session of the query. The api clamps each token
// field of a stored row to MAX_USAGE_TOKENS, and keeps the session totals of the body as they are.
export const CreateUsage = z.object({
  key: Id,
  sessionId: Id,
  source: UsageSource,
  models: z.record(z.string().min(1), ModelUsage).refine((m) => Object.keys(m).length > 0, "at least one model"),
  at: Timestamp,
});

// The sums of the usage rows. queries: the number of keys.
export const UsageTotals = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheCreationTokens: z.number().int(),
  costUsd: z.number(),
  queries: z.number().int(),
});

// A watch with a merged PR, and the usage of all the runs of the watch. GET /usage/prs: newest merge first.
export const UsagePr = z.object({
  watchId: Id,
  issue: IssueKey.nullable(),
  prUrl: z.string(),
  mergedAt: Timestamp,
  usage: UsageTotals,
});

export type UsageSource = z.infer<typeof UsageSource>;
export type CostBasis = z.infer<typeof CostBasis>;
export type ModelUsage = z.infer<typeof ModelUsage>;
export type CreateUsage = z.input<typeof CreateUsage>;
export type UsageTotals = z.infer<typeof UsageTotals>;
export type UsagePr = z.infer<typeof UsagePr>;
