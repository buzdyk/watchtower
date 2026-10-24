import type { Client } from "@watchtower/contract";
import type { JevPort } from "./jev.ts";

export type HintDeps = { client: Client; jev: JevPort; log?: (message: string) => void };

// Asks Jev about each open sighting with no hint for the updatedAt of its issue, and stores the hint.
// A failed call leaves the sighting without a hint, so the next call asks again.
export function createHints({ client, jev, log = console.error }: HintDeps) {
  async function hint(signal?: AbortSignal): Promise<void> {
    for (const pending of await client.sightings.pendingHints()) {
      signal?.throwIfAborted();
      try {
        const { model, pDev } = await jev.routing(pending, signal);
        await client.sightings.addHint(pending.sightingId, { forUpdatedAt: pending.updatedAt, model, pDev });
      } catch (err) {
        if (signal?.aborted) throw err;
        log(`hint ${pending.issue}: ${err}`);
      }
    }
  }

  return { hint };
}
