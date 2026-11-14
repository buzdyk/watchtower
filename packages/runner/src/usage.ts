import { randomUUID } from "node:crypto";
import type { ModelUsage as SdkModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { CreateUsage, UsageSource } from "@watchtower/contract";

// The modelUsage of the result message of an Agent SDK query. An old SDK or a stub can give no modelUsage.
export type QueryUsage = Record<string, SdkModelUsage> | undefined;

// The body of POST /runs/:id/usage for the result of one query: a new key, the source, and each model of modelUsage.
// costUSD becomes costUsd. A model with no costBasis gets list, as the SDK says. Null when modelUsage has no model:
// the runner posts nothing.
export function usageBody(source: UsageSource, modelUsage: QueryUsage, at: string, key: string = randomUUID()): CreateUsage | null {
  const entries = Object.entries(modelUsage ?? {});
  if (entries.length === 0) return null;
  const models: CreateUsage["models"] = {};
  for (const [model, u] of entries) {
    models[model] = {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadInputTokens: u.cacheReadInputTokens,
      cacheCreationInputTokens: u.cacheCreationInputTokens,
      costUsd: u.costUSD,
      costBasis: u.costBasis ?? "list",
    };
  }
  return { key, source, models, at };
}
