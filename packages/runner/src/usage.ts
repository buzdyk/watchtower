import { randomUUID } from "node:crypto";
import type { ModelUsage as SdkModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { CreateUsage, UsageSource } from "@watchtower/contract";

// The modelUsage of the result message of an Agent SDK query. A stub can give none.
export type QueryUsage = Record<string, SdkModelUsage> | undefined;

// The body of POST /runs/:id/usage for the result of one query: a new key, the SDK session of the query, the source,
// and each model of modelUsage.
// costUSD becomes costUsd. A model with no costBasis gets list, as the SDK says. A model with 0 in each token count
// and in costUSD is left out: the SDK can give a zeroed usage for a crash or a startup error, and the api keeps the
// newest value of each model of a session. Null when no model is left: the runner posts nothing.
export function usageBody(source: UsageSource, modelUsage: QueryUsage, sessionId: string, at: string, key: string = randomUUID()): CreateUsage | null {
  const models: CreateUsage["models"] = {};
  for (const [model, u] of Object.entries(modelUsage ?? {})) {
    if (u.inputTokens === 0 && u.outputTokens === 0 && u.cacheReadInputTokens === 0 && u.cacheCreationInputTokens === 0 && u.costUSD === 0) continue;
    models[model] = {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadInputTokens: u.cacheReadInputTokens,
      cacheCreationInputTokens: u.cacheCreationInputTokens,
      costUsd: u.costUSD,
      costBasis: u.costBasis ?? "list",
    };
  }
  if (Object.keys(models).length === 0) return null;
  return { key, sessionId, source, models, at };
}
