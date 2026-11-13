import type { Client, IssueBlocking, Team, UpsertIssue } from "@watchtower/contract";
import { abortable } from "./abort.ts";
import { type BlockingPage, type IssuePage, isMovedCursor, type LinearPort } from "./linear.ts";

// The most issues in one PUT /issues.
const CHUNK = 100;

// The pages of the other teams start this much before the start of the last sync with no error: the clock of
// Linear and the clock of the runner can differ.
const MOVED_SKEW_MS = 60_000;

// team: the team of the runner (ADR 0033). The sync reads and stores only the issues of the team.
export type SyncDeps = { client: Client; linear: Pick<LinearPort, "listIssues" | "listBlockings">; team: Team };

// The highest stored updatedAt of the issues of the team, and the keys of those issues with that updatedAt.
type Cursor = { at: string | null; keys: Set<string> };

// Copies the Linear issues of the team into Watch Tower. Each call gets the issues with an updatedAt
// at or after the highest stored one. It stores them oldest first. Linear sends the issues at the
// cursor again. The sync skips the stored ones, so it does not write an issue that did not change.
// Before it stores them, it removes the rows of the issues that Linear deleted or moved out of the team.
// Then it reads all the "blocks" relations and replaces the stored ones: a change to a relation does not
// always change the updatedAt of the issue.
export function createSync({ client, linear, team }: SyncDeps) {
  const teams = [team];
  // The start of the last sync of this process that ended with no error. After it, the pages of the other teams get
  // the later of this time and the cursor of the team: the cursor of a team with no change stays old, and the
  // other teams change all the time. A restart reads the pages of the other teams from the cursor again.
  let lastStart: number | null = null;
  // When the signal aborts, the sync stops at once. It does not wait for a Linear request.
  async function sync(signal?: AbortSignal): Promise<void> {
    const started = Date.now();
    // Each call reads the cursor of the team from the API, so a restart or an emptied store continues from it.
    const cursor = await client.issues.cursor({ team });
    const from: Cursor = { at: cursor.at, keys: new Set(cursor.keys) };
    // On a fetch of all the issues of the team, the API can set the first sync of the team to this time, so an issue that Linear creates
    // during the fetch comes after the first sync.
    const opts = from.at ? {} : { fetchStartedAt: new Date().toISOString() };
    const movedSince =
      from.at && lastStart !== null ? new Date(Math.max(time(from.at), lastStart - MOVED_SKEW_MS)).toISOString() : from.at;
    let fetched: UpsertIssue[] = [];
    const gone: string[] = [];
    let after: string | null = null;
    do {
      signal?.throwIfAborted();
      const updatedSince = isMovedCursor(after) ? movedSince : from.at;
      const page: IssuePage = await abortable(linear.listIssues({ teams, updatedSince, after, signal }), signal);
      // A gone key drops the copies of its issue from the earlier pages: Linear deleted the issue or moved
      // it out after those pages. A copy on a later page is newer, for example after a restore, and stays.
      const goneNow = new Set(page.gone);
      fetched = fetched.filter((i) => !goneNow.has(i.key));
      fetched.push(...page.issues);
      gone.push(...page.gone);
      after = page.next;
    } while (after);

    // Before the upserts, so that a failed remove stops the sync before the cursor moves, and the next
    // sync gets these issues again. Their blocker rows go with the setBlockers below.
    if (gone.length) {
      signal?.throwIfAborted();
      await client.issues.remove([...new Set(gone)]);
    }

    const fresh = fetched.filter((i) => !(from.at && time(i.updatedAt) === time(from.at) && from.keys.has(i.key)));
    // Oldest first, so that a failed PUT leaves the cursor before the issues it did not store.
    fresh.sort((a, b) => time(a.updatedAt) - time(b.updatedAt));
    for (let i = 0; i < fresh.length; i += CHUNK) {
      signal?.throwIfAborted();
      await client.issues.upsert(fresh.slice(i, i + CHUNK), opts);
    }
    const blockings: IssueBlocking[] = [];
    after = null;
    do {
      signal?.throwIfAborted();
      const page: BlockingPage = await abortable(linear.listBlockings({ teams, after, signal }), signal);
      blockings.push(...page.blockings);
      after = page.next;
    } while (after);
    signal?.throwIfAborted();
    await client.issues.setBlockers(blockings, { team });
    // Only a sync with no error gets here, so the stored time tells a reader how old the copy is.
    signal?.throwIfAborted();
    await client.issues.synced({ team });
    lastStart = started;
  }

  return { sync };
}

const time = (at: string) => new Date(at).getTime();
