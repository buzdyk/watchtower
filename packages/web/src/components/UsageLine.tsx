import type { UsageTotals } from "@watchtower/contract";
import { cacheTokens, estimatedCost, shortTokens } from "../usage.ts";

// The tokens and the estimated cost of a run, or of all the runs of a watch. Nothing when the usage is null: no query
// gave usage yet. label names the line, for example "Tokens".
export function UsageLine({ usage, label }: { usage: UsageTotals | null; label: string }) {
  if (!usage) return null;
  return (
    <p className="card-meta">
      <span>
        {label}: {shortTokens(usage.inputTokens)} input, {shortTokens(usage.outputTokens)} output,{" "}
        {shortTokens(cacheTokens(usage))} cache
      </span>
      <span>{estimatedCost(usage.costUsd)}</span>
    </p>
  );
}
