import type { Client, IssueBlocking, Team, UpsertIssue } from "@watchtower/contract";
import { abortable } from "./abort.ts";
import { type BlockingPage, type IssuePage, type IssueSpans, isMovedCursor, type LinearPort, SPANS_BATCH } from "./linear.ts";

// The most issues in one PUT /issues.
const CHUNK = 100;

// The pages of the other teams start this much before the start of the last sync with no error: the clock of
// Linear and the clock of the runner can differ.
const MOVED_SKEW_MS = 60_000;

// team: the Watch Tower team of the runner (ADR 0033). Each store write goes to it. linearTeam: linear_team of the settings
// of the team at each sync, the key of its Linear team. Null or none: the Linear team whose key is the team key. Each
// Linear request reads the Linear team. project: linear_project of the settings of the team at each sync, the ref of the
// Linear project of the team. Null or no project: the whole Linear team.
export type SyncDeps = {
  client: Client;
  // resolveProject: needed only with a project.
  linear: Pick<LinearPort, "listIssues" | "listBlockings" | "listStatusSpans"> & Partial<Pick<LinearPort, "resolveProject">>;
  team: Team;
  linearTeam?: () => Team | null;
  project?: () => string | null;
};

// The highest stored updatedAt of the issues of the team, and the keys of those issues with that updatedAt.
type Cursor = { at: string | null; keys: Set<string> };

// Copies the Linear issues of the team into Watch Tower. Each call gets the issues with an updatedAt
// at or after the highest stored one. It stores them oldest first. Linear sends the issues at the
// cursor again. The sync skips the stored ones, so it does not write an issue that did not change.
// Before it stores them, it removes the rows of the issues that Linear deleted or moved out of the team.
// Each stored issue goes with its status spans. After the changed issues, the sync stores the spans of the stored
// issues whose spans were never read (IssueCursor.noSpans), a batch on each sync.
// Then it reads all the "blocks" relations and replaces the stored ones: a change to a relation does not
// always change the updatedAt of the issue.
// With a project, the sync keeps only the issues of the team in the project, and an issue that leaves the project is
// gone. When the Linear team or the resolved project is not the one of the last sync with no error (IssueCursor.linearTeam,
// IssueCursor.project), or a sync of a new scope did not end (IssueCursor.rescoping), the sync reads all the issues of
// the scope, and removes each stored issue of the team that the read did not give.
export function createSync({ client, linear, team, linearTeam = () => null, project = () => null }: SyncDeps) {
  // The start of the last sync of this process that ended with no error. After it, the pages of the other teams get
  // the later of this time and the cursor of the team: the cursor of a team with no change stays old, and the
  // other teams change all the time. A restart reads the pages of the other teams from the cursor again.
  let lastStart: number | null = null;
  // When the signal aborts, the sync stops at once. It does not wait for a Linear request. checked: linear_team of the
  // settings that the caller read for this sync, for example before the check of the Linear team, so that the check
  // and the sync use the same Linear team. Without it, the sync reads linearTeam once at its start. The sync does not
  // read linearTeam again during the sync.
  async function sync(signal?: AbortSignal, checked?: Team | null): Promise<void> {
    const started = Date.now();
    // The key of the Linear team, read at each sync, so a change of the setting applies to the next sync.
    const setting = checked === undefined ? linearTeam() : checked;
    const linearKey = setting ?? team;
    const teams = [linearKey];
    // The project is resolved at each sync, so a change of the setting or in Linear applies to the next sync. A ref that
    // Linear does not give throws here, before the sync removes or writes anything.
    const ref = project();
    signal?.throwIfAborted();
    const scope = ref ? await abortable(resolve(linearKey, ref), signal) : null;
    // Each call reads the cursor of the team from the API, so a restart or an emptied store continues from it.
    const cursor = await client.issues.cursor({ team });
    // A new scope: a change of linear_team or linear_project, also during a stop of the runner. Until a full read of the
    // new scope ends with no error, the cursor keeps the old Linear team and project, so the next sync reads it all again.
    // A full read that removed or wrote issues and then failed leaves the mark of the cursor: the store can hold the
    // issues of two scopes, so the next sync reads it all again, also when the setting went back to the scope of the
    // cursor. A cursor with no Linear team is of the Linear team whose key is the team key.
    const rescope =
      cursor.at !== null && (scope !== (cursor.project ?? null) || linearKey !== (cursor.linearTeam ?? team) || cursor.rescoping);
    const from: Cursor = rescope ? { at: null, keys: new Set() } : { at: cursor.at, keys: new Set(cursor.keys) };
    // With no project, the requests carry no project key.
    const inScope = scope ? { project: scope } : {};
    // On a fetch of all the issues of the team, the API can set the first sync of the team to this time, so an issue that Linear creates
    // during the fetch comes after the first sync. The full read of a new scope is not a first sync: the first sync of
    // the team stays. Each write of that read carries rescope, so a new issue of the new scope is not a sighting.
    const opts = rescope ? { rescope: true } : cursor.at ? {} : { fetchStartedAt: new Date().toISOString() };
    const movedSince =
      from.at && lastStart !== null ? new Date(Math.max(time(from.at), lastStart - MOVED_SKEW_MS)).toISOString() : from.at;
    let fetched: UpsertIssue[] = [];
    const gone: string[] = [];
    let after: string | null = null;
    do {
      signal?.throwIfAborted();
      const updatedSince = isMovedCursor(after) ? movedSince : from.at;
      const page: IssuePage = await abortable(linear.listIssues({ teams, updatedSince, after, ...inScope, signal }), signal);
      // A gone key drops the copies of its issue from the earlier pages: Linear deleted the issue or moved
      // it out after those pages. A copy on a later page is newer, for example after a restore, and stays.
      const goneNow = new Set(page.gone);
      fetched = fetched.filter((i) => !goneNow.has(i.key));
      // The row of each issue is of the Watch Tower team, not of the Linear team of the issue.
      fetched.push(...page.issues.map((i) => ({ ...i, team })));
      gone.push(...page.gone);
      after = page.next;
    } while (after);

    // A full read of a new scope: each stored issue of the team that the read did not give is out of the scope, and is
    // gone. A stored key that a read issue gives as a previous key is not gone: the PUT of the read issue moves its row,
    // with its sightable flag and its decided sighting. An issue that the read gives with the stored updatedAt did not
    // change, so it is not written again. Linear sets movedIn for a previous key outside the Linear team of the sync. An
    // issue with a previous key of a stored row of the team is not a move in: the issue moved within the old scope of
    // the team, and the API keeps the sightable flag of the row. Linear gives each previous key of the issue, so the
    // other previous keys do not count. With no previous key of a stored row of the team, the movedIn of Linear stays,
    // also for a previous key of the old Linear team.
    let unchanged = new Set<string>();
    if (rescope) {
      signal?.throwIfAborted();
      const stored = (await client.issues.list({ team })).filter((i) => i.team === team);
      const storedKeys = new Set(stored.map((i) => i.key));
      fetched = fetched.map((i) =>
        i.movedIn
          ? { ...i, movedIn: !(i.previousKeys ?? []).some((k) => storedKeys.has(k)) }
          : i,
      );
      const read = new Map(fetched.map((i) => [i.key, i]));
      const moving = new Set(fetched.flatMap((i) => i.previousKeys ?? []));
      gone.push(...stored.filter((i) => !read.has(i.key) && !moving.has(i.key)).map((i) => i.key));
      unchanged = new Set(stored.filter((i) => read.has(i.key) && time(read.get(i.key)!.updatedAt) === time(i.updatedAt)).map((i) => i.key));
      // Before the first remove or write. synced clears the mark.
      if (!cursor.rescoping) {
        signal?.throwIfAborted();
        await client.issues.rescoping({ team });
      }
    }

    // Before the upserts, so that a failed remove stops the sync before the cursor moves, and the next
    // sync gets these issues again. Their blocker rows go with the setBlockers below.
    if (gone.length) {
      signal?.throwIfAborted();
      await client.issues.remove([...new Set(gone)], { team });
    }

    const fresh = fetched.filter(
      (i) => !unchanged.has(i.key) && !(from.at && time(i.updatedAt) === time(from.at) && from.keys.has(i.key)),
    );
    // Oldest first, so that a failed PUT or a failed Linear request leaves the cursor before the issues it did not
    // store. Each chunk reads its spans before its PUT. Linear gives no spans of an issue that it deleted or moved
    // after the pages: the PUT of that issue has no statusSpans, and the stored spans stay.
    fresh.sort((a, b) => time(a.updatedAt) - time(b.updatedAt));
    for (let i = 0; i < fresh.length; i += CHUNK) {
      const chunk = fresh.slice(i, i + CHUNK);
      const spans = await readSpans(linearKey, chunk.map((issue) => issue.key), signal);
      signal?.throwIfAborted();
      await client.issues.upsert(
        chunk.map((issue) => {
          const found = spans.get(issue.key);
          return found ? { ...issue, statusSpans: found.statusSpans } : issue;
        }),
        opts,
      );
    }

    // A stored issue whose spans were never read keeps its stored fields and updatedAt, so the API writes only its
    // spans, and the cursor does not move past an issue that changed after the pages. Linear gives no spans of a key
    // that it does not show to the user or that has no state history: the PUT sends an empty statusSpans, so the key
    // leaves noSpans. Linear gives the createdAt, which the API reads only when the row is gone. With no createdAt, the
    // epoch keeps such a row not sightable.
    const goneKeys = new Set(gone);
    const freshKeys = new Set(fresh.map((i) => i.key));
    const missing = cursor.noSpans.filter((key) => !freshKeys.has(key) && !goneKeys.has(key));
    if (missing.length) {
      const spans = await readSpans(linearKey, missing, signal);
      const stored = await client.issues.list({ keys: missing });
      const backfill: UpsertIssue[] = stored.map(({ syncedAt: _syncedAt, blockers: _blockers, ...issue }) => ({
        ...issue,
        previousKeys: [],
        movedIn: false,
        createdAt: spans.get(issue.key)?.createdAt ?? new Date(0).toISOString(),
        statusSpans: spans.get(issue.key)?.statusSpans ?? [],
      }));
      for (let i = 0; i < backfill.length; i += CHUNK) {
        signal?.throwIfAborted();
        await client.issues.upsert(backfill.slice(i, i + CHUNK), opts);
      }
    }
    const blockings: IssueBlocking[] = [];
    after = null;
    do {
      signal?.throwIfAborted();
      const page: BlockingPage = await abortable(linear.listBlockings({ teams, after, ...inScope, signal }), signal);
      blockings.push(...page.blockings);
      after = page.next;
    } while (after);
    signal?.throwIfAborted();
    await client.issues.setBlockers(blockings, { team });
    // Only a sync with no error gets here, so the stored time tells a reader how old the copy is.
    signal?.throwIfAborted();
    // With no setting, the call carries no Linear team: the store reads null, the Linear team of the team key.
    await client.issues.synced({ team, ...(setting ? { linearTeam: setting } : {}), ...inScope });
    lastStart = started;
  }

  function resolve(from: Team, ref: string): Promise<string> {
    if (!linear.resolveProject) throw new Error("The sync has no resolveProject for the Linear project of the team.");
    return linear.resolveProject(from, ref);
  }

  // The spans of the issues of the keys of the Linear team, a batch of SPANS_BATCH keys on each Linear request.
  async function readSpans(from: Team, keys: string[], signal?: AbortSignal): Promise<Map<string, IssueSpans>> {
    const spans = new Map<string, IssueSpans>();
    for (let i = 0; i < keys.length; i += SPANS_BATCH) {
      signal?.throwIfAborted();
      const batch = keys.slice(i, i + SPANS_BATCH);
      for (const found of await abortable(linear.listStatusSpans({ team: from, keys: batch, signal }), signal)) spans.set(found.key, found);
    }
    return spans;
  }

  return { sync };
}

const time = (at: string) => new Date(at).getTime();
