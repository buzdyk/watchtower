import type { UsageTotals } from "@watchtower/contract";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

// A count of tokens in short form: 1234567 gives 1.2M, 340000 gives 340K, 999 gives 999.
export const shortTokens = (n: number) => compact.format(n);

// The cache tokens as one number: the tokens read from the cache and the tokens written to it.
export const cacheTokens = (usage: UsageTotals) => usage.cacheReadTokens + usage.cacheCreationTokens;

// The cost in US dollars, with cents: 4.1 gives $4.10. The runs use a Claude subscription, so the cost is an estimate
// at the API list prices.
export const estimatedCost = (usd: number) => `≈ $${usd.toFixed(2)} at API prices`;
