import type { Client, Team, UpsertIssue } from "@watchtower/contract";
import type { IssuePage, LinearPort } from "./linear.ts";

export const TEAMS: readonly Team[] = ["NS", "WT"];

// The most issues in one PUT /issues.
const CHUNK = 100;

export type SyncDeps = { client: Client; linear: Pick<LinearPort, "listIssues">; teams?: readonly Team[] };

// The highest stored updatedAt, and the keys of the stored issues with that updatedAt.
type Cursor = { at: string | null; keys: Set<string> };

// Copies the Linear issues of the teams into Watch Tower. Each call gets the issues with an updatedAt
// at or after the highest stored one. It stores them oldest first. Linear sends the issues at the
// cursor again. The sync skips the stored ones, so it does not write an issue that did not change.
export function createSync({ client, linear, teams = TEAMS }: SyncDeps) {
  // When the signal aborts, the sync stops at once. It does not wait for a Linear request.
  async function sync(signal?: AbortSignal): Promise<void> {
    // Each call reads the cursor from the API, so a restart or an emptied store continues from it.
    const cursor = await client.issues.cursor();
    const from: Cursor = { at: cursor.at, keys: new Set(cursor.keys) };
    const fetched: UpsertIssue[] = [];
    let after: string | null = null;
    do {
      signal?.throwIfAborted();
      const page: IssuePage = await abortable(linear.listIssues({ teams, updatedSince: from.at, after, signal }), signal);
      fetched.push(...page.issues);
      after = page.next;
    } while (after);

    const fresh = fetched.filter((i) => !(from.at && time(i.updatedAt) === time(from.at) && from.keys.has(i.key)));
    // Oldest first, so that a failed PUT leaves the cursor before the issues it did not store.
    fresh.sort((a, b) => time(a.updatedAt) - time(b.updatedAt));
    for (let i = 0; i < fresh.length; i += CHUNK) {
      signal?.throwIfAborted();
      await client.issues.upsert(fresh.slice(i, i + CHUNK));
    }
  }

  return { sync };
}

const time = (at: string) => new Date(at).getTime();

// Rejects when the signal aborts, also when the promise does not settle.
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
