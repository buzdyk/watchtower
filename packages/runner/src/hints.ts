import type { Client, PendingExtractionHint, PendingHint } from "@watchtower/contract";
import { abortable } from "./abort.ts";
import { BranchFilesError } from "./branch-files.ts";
import { EXTRACTION_HINT_QUESTION, JevError, type JevPort } from "./jev.ts";
import type { TeamClient } from "./team.ts";

export type HintDeps = {
  client: TeamClient;
  jev: JevPort;
  // The paths that the branch of the worktree changes. Empty for a null worktree. It rejects when git
  // fails, with a BranchFilesError when it logged the failure itself. The caller picks the base from the
  // issue: the branch of its blocker for a stacked branch, else origin/<prBase> of the runner.
  branchFiles: (worktree: string | null, issue: string | null) => Promise<string[]>;
  log?: (message: string) => void;
};

const key = ({ sightingId, updatedAt }: PendingHint) => `${sightingId} ${updatedAt}`;
const extractionKey = ({ extractionId }: PendingExtractionHint) => `${extractionId} ${EXTRACTION_HINT_QUESTION}`;

// One kind of pending item: how to list them, ask Jev and store the hint.
type Kind<P> = {
  pending: () => Promise<P[]>;
  key: (pending: P) => string;
  label: (pending: P) => string;
  ask: (pending: P, signal?: AbortSignal) => Promise<void>;
};

// Asks Jev about each open sighting with no hint for the updatedAt of its issue, and about each unfiled
// extraction with no hint for EXTRACTION_HINT_QUESTION, and stores the hints. After a transient failure,
// the item has no hint, so the next call asks again. When the signal aborts, the call stops at once. It
// does not wait for Jev or for git.
export function createHints({ client, jev, branchFiles, log = console.error }: HintDeps) {
  // The items that Jev refused: sightings by sightingId and updatedAt, extractions by extractionId and
  // question. Jev gets no second request for them until the issue or the question changes.
  const refused = new Set<string>();
  // True after Jev refused the token, until Jev gives an answer. It keeps the log to one line.
  let authRefused = false;
  // True after Jev throttled a round, until Jev gives an answer. It keeps the log to one line.
  let throttled = false;

  const sightings: Kind<PendingHint> = {
    pending: () => client.sightings.pendingHints(),
    key,
    label: (p) => p.issue,
    async ask(pending, signal) {
      const { model, pDev } = await abortable(jev.routing(pending, signal), signal);
      authRefused = throttled = false;
      await client.sightings.addHint(pending.sightingId, { forUpdatedAt: pending.updatedAt, model, pDev });
    },
  };

  const extractions: Kind<PendingExtractionHint> = {
    pending: () => client.extractions.pendingHints(EXTRACTION_HINT_QUESTION),
    key: extractionKey,
    label: (p) => `extraction ${p.extractionId}`,
    async ask({ extractionId, worktree, ...text }, signal) {
      const files = await abortable(branchFiles(worktree, text.issue?.key ?? null), signal);
      const { model, probabilities } = await abortable(jev.extraction({ ...text, files }, signal), signal);
      authRefused = throttled = false;
      await client.extractions.addHint(extractionId, { question: EXTRACTION_HINT_QUESTION, model, probabilities });
    },
  };

  // False when the round stops: Jev refused the token or throttled the round.
  async function round<P>(kind: Kind<P>, pendingKeys: Set<string>, signal?: AbortSignal): Promise<boolean> {
    const all = await kind.pending();
    for (const p of all) pendingKeys.add(kind.key(p));

    for (const pending of all) {
      signal?.throwIfAborted();
      if (refused.has(kind.key(pending))) continue;
      try {
        await kind.ask(pending, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof JevError && err.failure === "auth") {
          // No other item can get an answer, so the round stops.
          if (!authRefused) log(`hints: ${err}. The sightings and the extractions get no hint until Jev takes JEV_API_TOKEN.`);
          authRefused = true;
          return false;
        }
        if (err instanceof JevError && err.failure === "throttled") {
          // A call for the next item gets a 429 too. The next round tries again.
          if (!throttled) log(`hints: ${err}. The round stops.`);
          throttled = true;
          return false;
        }
        if (err instanceof JevError && err.failure === "rejected") refused.add(kind.key(pending));
        // branchFiles logged the git failure, once for each worktree. The next round asks again.
        if (err instanceof BranchFilesError) continue;
        log(`hint ${kind.label(pending)}: ${err}`);
      }
    }
    return true;
  }

  async function hint(signal?: AbortSignal): Promise<void> {
    // The keys of the items that are pending in this round. A round that stops early keeps the refused keys
    // of the kind that it did not list.
    const pendingKeys = new Set<string>();
    const done = (await round(sightings, pendingKeys, signal)) && (await round(extractions, pendingKeys, signal));
    // Forget the items that are not pending anymore, or that have a new updatedAt or question.
    if (done) for (const k of refused) if (!pendingKeys.has(k)) refused.delete(k);
  }

  return { hint };
}
