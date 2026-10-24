import type { Client, PendingHint } from "@watchtower/contract";
import { abortable } from "./abort.ts";
import { JevError, type JevPort } from "./jev.ts";

export type HintDeps = { client: Client; jev: JevPort; log?: (message: string) => void };

const key = ({ sightingId, updatedAt }: PendingHint) => `${sightingId} ${updatedAt}`;

// Asks Jev about each open sighting with no hint for the updatedAt of its issue, and stores the hint.
// After a transient failure, the sighting has no hint, so the next call asks again. When the signal
// aborts, the call stops at once. It does not wait for Jev.
export function createHints({ client, jev, log = console.error }: HintDeps) {
  // The sightings that Jev refused, by sightingId and updatedAt. Jev gets no second request for them
  // until the issue changes.
  const refused = new Set<string>();
  // True after Jev refused the token, until Jev gives an answer. It keeps the log to one line.
  let authRefused = false;
  // True after Jev throttled a round, until Jev gives an answer. It keeps the log to one line.
  let throttled = false;

  async function hint(signal?: AbortSignal): Promise<void> {
    const all = await client.sightings.pendingHints();
    // Forget the sightings that are not pending anymore, or that have a new updatedAt.
    const pendingKeys = new Set(all.map(key));
    for (const k of refused) if (!pendingKeys.has(k)) refused.delete(k);

    for (const pending of all) {
      signal?.throwIfAborted();
      if (refused.has(key(pending))) continue;
      try {
        const { model, pDev } = await abortable(jev.routing(pending, signal), signal);
        authRefused = false;
        throttled = false;
        await client.sightings.addHint(pending.sightingId, { forUpdatedAt: pending.updatedAt, model, pDev });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof JevError && err.failure === "auth") {
          // No other sighting can get an answer, so the round stops.
          if (!authRefused) log(`hints: ${err}. The sightings get no hint until Jev takes JEV_API_TOKEN.`);
          authRefused = true;
          return;
        }
        if (err instanceof JevError && err.failure === "throttled") {
          // A call for the next sighting gets a 429 too. The next round tries again.
          if (!throttled) log(`hints: ${err}. The round stops.`);
          throttled = true;
          return;
        }
        if (err instanceof JevError && err.failure === "rejected") refused.add(key(pending));
        log(`hint ${pending.issue}: ${err}`);
      }
    }
  }

  return { hint };
}
