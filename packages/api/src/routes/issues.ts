import { and, asc, desc, eq, inArray, isNotNull, isNull, max, ne, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  Issue,
  type IssueBlocking,
  IssueCursor,
  IssueKey,
  ISSUE_NO_SPANS_MAX,
  IssueListQuery,
  IssueSyncStatus,
  ISSUE_LEFT_TEAM,
  PUBLISH_ISSUE_LEFT_TEAM,
  type IssueTitle,
  RemoveIssues,
  SetIssueBlockers,
  SyncIssues,
  type Team,
  TeamFilter,
  UpsertIssues,
  UpsertIssuesQuery,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, issueBlockers, issues, issueStatusSpans, issueSync, issueSyncStatus, questions, runs, sightings, suggestions, watches } from "../db/schema.ts";
import { notFound, now, parseJson, readBody, teamOf, teamQuery, tokenTeamOf, validate } from "../http.ts";
import { blockersOf, byKey } from "./blockers.ts";
import { failPublishesOf } from "./drafts.ts";
import { dropChecks } from "./checks.ts";
import { active, stopRun } from "../store/runs.ts";
import { sight } from "./sightings.ts";
import { closeWaits } from "../store/watches.ts";

// The millisecond precision of toISOString(), so a time that a route reads back is equal to the stored time.
const iso = (at: string) => new Date(at).toISOString();

// The most rows in one statement on issue_blockers and issue_status_spans. A row has a maximum of 5 parameters, and
// Postgres accepts a maximum of 65535 parameters in one statement.
const BLOCKERS_PER_STATEMENT = 1000;

// The rows in slices of a maximum of BLOCKERS_PER_STATEMENT rows.
const chunks = <T>(rows: T[]) =>
  Array.from({ length: Math.ceil(rows.length / BLOCKERS_PER_STATEMENT) }, (_, i) =>
    rows.slice(i * BLOCKERS_PER_STATEMENT, (i + 1) * BLOCKERS_PER_STATEMENT),
  );

// The key of a "blocks" relation in a Map.
const relation = (issue: string, blocker: string) => `${issue} ${blocker}`;

// The columns of the contract Issue.
const { sightable: _sightable, previousKeys: _previousKeys, spansReadAt: _spansReadAt, ...stored } = fields(issues);
const issueColumns = { ...stored, blockers: blockersOf(issues.key) };

// The order of GET /issues and GET /issues/titles: the newest update first, and the key breaks a tie.
const listOrder = [desc(issues.updatedAt), desc(issues.key)] as const;

// When the first sync of the team started. The first call for the team sets it to the earlier of fetchStartedAt
// and at. The runner sends its team (ADR 0033), and sends fetchStartedAt when the cursor of its team is null.
async function firstSync(store: Store, team: Team, at: string, fetchStartedAt: string | undefined): Promise<string> {
  const row = await first(store.select().from(issueSync).where(eq(issueSync.team, team)).limit(1));
  if (row) return row.firstSyncAt;
  const start = fetchStartedAt && iso(fetchStartedAt) < at ? iso(fetchStartedAt) : at;
  await store.insert(issueSync).values({ team, firstSyncAt: start });
  return start;
}

// On a key whose open watch ends (endWatchesOf), the watched sighting goes: of that watch, or of an earlier watch
// that is done. The new key then gets an open sighting when it waits for work (sight): the new team sees the issue as
// a new issue. The PUT of the new key and POST /remove of the old key call it before endWatchesOf, so the two orders
// of the two calls give the same rows. team: only the watches of the team.
async function deleteWatchedSightingsOf(tx: Store, keys: string[], team?: Team) {
  if (!keys.length) return;
  const ending = tx
    .select({ issue: watches.issue })
    .from(watches)
    .where(and(inArray(watches.issue, keys), isNull(watches.doneAt), team ? eq(watches.team, team) : undefined));
  await tx.delete(sightings).where(and(inArray(sightings.issue, ending), eq(sightings.status, "watched"), isNotNull(sightings.watchId)));
}

// The issue of each key left its team (ADR 0033). Its open watch ends: doneAt, doneBy watchtower, doneReason left-team.
// Its active runs stop with ISSUE_LEFT_TEAM and the writer watchtower (stopRun), after each publish that waits for the
// runner fails with PUBLISH_ISSUE_LEFT_TEAM (failPublishesOf). The watch keeps the key: a move back does not open it
// again, and reopen gives 409 while the issue has another key. As in Mark done, the waits close and a watch with no PR
// drops its waiting checks. The caller deletes the watched sighting of the watch first (deleteWatchedSightingsOf).
// team: only the watches of the team.
async function endWatchesOf(tx: Store, keys: string[], team?: Team) {
  if (!keys.length) return;
  const open = await tx
    .select({ id: watches.id, prUrl: watches.prUrl })
    .from(watches)
    .where(and(inArray(watches.issue, keys), isNull(watches.doneAt), team ? eq(watches.team, team) : undefined));
  await endWatches(tx, open, { runError: ISSUE_LEFT_TEAM, publishError: PUBLISH_ISSUE_LEFT_TEAM });
}

// Ends each open watch as Watch Tower: its publishes that wait for the runner fail with publishError, its active runs
// stop with runError, its waits close, and a watch with no PR drops its waiting checks. doneReason left-team: the
// issue left its team (endWatchesOf), or the team went (the delete of a team, ADR 0033).
export async function endWatches(tx: Store, open: { id: string; prUrl: string | null }[], { runError, publishError }: { runError: string; publishError: string }) {
  for (const watch of open) {
    // A done or failed scoping run can have a publish that waits too: each run of the watch, not only the active ones.
    const all = await tx.select({ id: runs.id }).from(runs).where(eq(runs.watchId, watch.id));
    for (const run of all) await failPublishesOf(tx, run.id, publishError);
    const busy = await tx.select(fields(runs)).from(runs).where(and(eq(runs.watchId, watch.id), inArray(runs.status, active)));
    for (const run of busy) await stopRun(tx, run, runError, { actor: "watchtower", via: null });
    await closeWaits(tx, watch.id);
    await dropChecks(tx, watch);
    await tx
      .update(watches)
      .set({ doneAt: now(), doneBy: "watchtower", doneVia: null, doneReason: "left-team" })
      .where(eq(watches.id, watch.id));
  }
}

export function issueRoutes(db: Api) {
  return new Hono()
    // Writes an issue only when it is new or its updatedAt is newer than the stored one.
    // An issue that moved to another team gets a new key. The rows of its previous keys go, and their children,
    // sightings and the items of the issue lists point to the new key. The open watch of a previous key ends
    // (endWatchesOf), and its watched sighting goes. The watches, runs and questions keep the previous key.
    // The team of a key is the team of its row (WT-1076). A key whose row is of another team moves to the team of the
    // input (a takeover): two teams can share a Linear team, each with its own Linear project. An open watch of the
    // key of another team is a takeover too, also when the key has no row. On a takeover, the open watch of the key
    // ends, and its open and watched sightings go, as for a moved key. Each PUT of a key gives the sightings of the
    // key the team of the input, so its decided sighting moves to the new team.
    // A team token writes only the issues of its team: 403 for an issue whose team is of another team, before any
    // write. The key prefix is not checked. A previous key can be of another team: the issue moved in.
    // statusSpans replace the stored spans of the issue, also when the row does not change, and set spansReadAt. No
    // statusSpans: the spans and spansReadAt stay.
    .put("/", async (c) => {
      const { fetchStartedAt, rescope } = validate(UpsertIssuesQuery, c.req.query());
      const input = await readBody(c, UpsertIssues);
      for (const issue of input) tokenTeamOf(c, issue.team);
      const at = now();
      const written = await db.write(async (tx) => {
        // The first sync of each team of the input. The sightable rule of an issue reads the first sync of its team.
        const firstSyncs = new Map<Team, string>();
        const written: Issue[] = [];
        for (const { previousKeys, createdAt, movedIn, statusSpans, ...issue } of input) {
          let firstSyncAt = firstSyncs.get(issue.team);
          if (firstSyncAt === undefined) {
            firstSyncAt = await firstSync(tx, issue.team, at, fetchStartedAt);
            firstSyncs.set(issue.team, firstSyncAt);
          }
          // An issue that moved back has its key in previousKeys too.
          const gone = previousKeys.filter((k) => k !== issue.key);
          const goneRows = gone.length
            ? await tx.select({ sightable: issues.sightable, status: issues.status }).from(issues).where(inArray(issues.key, gone))
            : [];
          if (gone.length) {
            await tx.delete(issues).where(inArray(issues.key, gone));
            await tx.update(issues).set({ parent: issue.key }).where(inArray(issues.parent, gone));
            await deleteWatchedSightingsOf(tx, gone);
            // The sighting goes with the issue, so a decided issue does not come back with its new key.
            // The issue keeps one sighting: a decided one before an open one. The open sightings of the
            // previous keys that do not move go, with their hints.
            const sighted = await first(
              tx.select({ id: sightings.id, status: sightings.status }).from(sightings).where(eq(sightings.issue, issue.key)).limit(1),
            );
            const goneSightings = await tx
              .select({ id: sightings.id, status: sightings.status })
              .from(sightings)
              .where(inArray(sightings.issue, gone))
              // The latest decision moves when more than one previous key has a decided sighting.
              .orderBy(sql`${sightings.decidedAt} desc nulls last`);
            const moved = goneSightings.find((s) => s.status !== "open") ?? goneSightings[0];
            if (moved && (!sighted || (sighted.status === "open" && moved.status !== "open"))) {
              if (sighted) await tx.delete(sightings).where(eq(sightings.id, sighted.id));
              await tx.update(sightings).set({ issue: issue.key, team: issue.team }).where(eq(sightings.id, moved.id));
            }
            await tx.delete(sightings).where(and(inArray(sightings.issue, gone), eq(sightings.status, "open")));
            await endWatchesOf(tx, gone);
            const listed = await tx
              .select({ id: suggestions.id, items: suggestions.items })
              .from(suggestions)
              .where(sql`exists (select 1 from jsonb_array_elements(${suggestions.items}) item where item ->> 'issue' in ${gone})`);
            for (const { id, items } of listed) {
              const moved = items.map((item) => (gone.includes(item.issue) ? { ...item, issue: issue.key } : item));
              await tx.update(suggestions).set({ items: moved }).where(eq(suggestions.id, id));
            }
          }
          const held = await first(tx.select({ team: issues.team }).from(issues).where(eq(issues.key, issue.key)).limit(1));
          // An open watch of another team is a takeover too, with or without a row: the watch started on a key with
          // no row, from the page of another team (the team of the request).
          const otherWatch = await first(
            tx
              .select({ id: watches.id })
              .from(watches)
              .where(and(eq(watches.issue, issue.key), isNull(watches.doneAt), ne(watches.team, issue.team)))
              .limit(1),
          );
          if ((held && held.team !== issue.team) || otherWatch) {
            await deleteWatchedSightingsOf(tx, [issue.key]);
            await tx.delete(sightings).where(and(eq(sightings.issue, issue.key), eq(sightings.status, "open")));
            await endWatchesOf(tx, [issue.key]);
          }
          // The sightings of the key take the team of the row, also with no takeover: the remove of the old team
          // before this PUT leaves no row of the old team, and its decided sighting stays.
          await tx
            .update(sightings)
            .set({ team: issue.team })
            .where(and(eq(sightings.issue, issue.key), ne(sightings.team, issue.team)));
          const row = {
            ...issue,
            previousKeys,
            closedAt: issue.closedAt && iso(issue.closedAt),
            updatedAt: iso(issue.updatedAt),
            syncedAt: at,
          };
          const { key: _key, ...changes } = row;
          // A new issue is sightable when Linear created it after the first sync of its team started. An issue that
          // moved in from a team outside the sync of the runner (movedIn) keeps its old createdAt, so it is sightable
          // when Linear changed it after the first sync of its new team started. The rule is the same when the store
          // still has the row of the previous key: the runner of the old team can remove that row before or after
          // this PUT, and the two orders must give the same flag. A stored or moved issue becomes sightable when a
          // change after the first sync of its team gives it another status, and never stops being sightable. A moved
          // issue keeps the flag of its previous rows. On a rescope, a new issue with no stored row of a previous key is
          // not sightable: the team starts to see it now (ADR 0002). A later change of its status still counts. Thus on a
          // rescope the two orders can give different flags: before the remove, the flag of the previous row stays.
          const sightable =
            rescope && !goneRows.length
              ? false
              : movedIn
                ? goneRows.some((r) => r.sightable) || row.updatedAt > firstSyncAt
                : goneRows.length
                  ? goneRows.some((r) => r.sightable) ||
                    (row.updatedAt > firstSyncAt && goneRows.every((r) => r.status !== row.status))
                  : iso(createdAt) > firstSyncAt;
          const rows = await tx
            .insert(issues)
            .values({ ...row, sightable })
            .onConflictDoUpdate({
              target: issues.key,
              set: {
                ...changes,
                sightable: sql`${issues.sightable} or (excluded.updated_at > ${firstSyncAt}::timestamptz and excluded.status <> ${issues.status})`,
              },
              // A takeover writes the row also when it is not newer.
              setWhere: sql`excluded.updated_at > ${issues.updatedAt} or excluded.team <> ${issues.team}`,
            })
            .returning();
          if (statusSpans) {
            await tx.delete(issueStatusSpans).where(eq(issueStatusSpans.issue, issue.key));
            const spans = statusSpans.map((span, n) => ({
              issue: issue.key,
              n,
              status: span.status,
              startedAt: iso(span.startedAt),
              endedAt: span.endedAt && iso(span.endedAt),
            }));
            for (const chunk of chunks(spans)) await tx.insert(issueStatusSpans).values(chunk);
            // A statement of its own: the setWhere of the upsert keeps a row that is not newer, and its spans are read.
            await tx.update(issues).set({ spansReadAt: at }).where(eq(issues.key, issue.key));
          }
          // The response leaves out previousKeys and spansReadAt, as GET /issues does.
          for (const { sightable, previousKeys: _previousKeys, spansReadAt: _spansReadAt, ...rest } of rows) {
            await sight(tx, { ...rest, sightable });
            const { blockers } = (await first(
              tx.select({ blockers: blockersOf(issues.key) }).from(issues).where(eq(issues.key, rest.key)).limit(1),
            )) ?? { blockers: [] };
            written.push({ ...rest, blockers });
          }
        }
        return written;
      });
      return c.json(written satisfies Issue[]);
    })
    // Replaces the stored "blocks" relations, so a relation that is not in the input goes. The runner sends its team
    // (ADR 0033): the call replaces only the relations whose blocked issue has a row of the team. A relation of the
    // input to an issue of another team is written too. Only the difference with the stored rows is written: a set
    // with no change writes no row, so GET /events sends no change of issue_blockers. A team token sets only the
    // relations whose blocked issue has no row or a row of its team: 403 for a blocked issue whose row is of another
    // team, before any write.
    .put("/blockers", async (c) => {
      const team = teamOf(c);
      const input = await readBody(c, SetIssueBlockers);
      if (c.get("tokenTeam") && input.length) {
        const blocked = [...new Set(input.map((r) => r.issue))];
        const rows = await db.select({ team: issues.team }).from(issues).where(inArray(issues.key, blocked));
        for (const row of rows) tokenTeamOf(c, row.team);
      }
      // A relation that comes twice is stored once, with its first value.
      const wanted = new Map<string, typeof issueBlockers.$inferInsert>();
      for (const { issue, blocker } of input) {
        const key = relation(issue, blocker.key);
        if (wanted.has(key)) continue;
        wanted.set(key, { issue, blocker: blocker.key, status: blocker.status, closedAt: blocker.closedAt && iso(blocker.closedAt) });
      }
      await db.write(async (tx) => {
        // The write lock serializes the sets, so no other set writes between the select and the writes.
        const gone: { issue: string; blocker: string }[] = [];
        const changed: (typeof issueBlockers.$inferInsert)[] = [];
        const relations = await tx
          .select({ ...fields(issueBlockers), team: issues.team })
          .from(issueBlockers)
          .leftJoin(issues, eq(issues.key, issueBlockers.issue));
        for (const row of relations) {
          const key = relation(row.issue, row.blocker);
          const next = wanted.get(key);
          if (!next && row.team === team) gone.push(row);
          else if (next && (next.status !== row.status || (next.closedAt ?? null) !== row.closedAt)) changed.push(next);
          wanted.delete(key);
        }
        const added = [...wanted.values()];
        // Postgres has a limit on the parameters of one statement, so each statement has a maximum of
        // BLOCKERS_PER_STATEMENT rows.
        for (const chunk of chunks(gone)) {
          const pairs = sql.join(
            chunk.map((r) => sql`(${r.issue}, ${r.blocker})`),
            sql`, `,
          );
          await tx.delete(issueBlockers).where(sql`(${issueBlockers.issue}, ${issueBlockers.blocker}) in (${pairs})`);
        }
        for (const chunk of chunks(added)) await tx.insert(issueBlockers).values(chunk).onConflictDoNothing();
        for (const chunk of chunks(changed)) {
          const values = sql.join(
            chunk.map((r) => sql`(${r.issue}, ${r.blocker}, ${r.status}, ${r.closedAt ?? null}::timestamptz)`),
            sql`, `,
          );
          await tx.execute(sql`
            update ${issueBlockers} set status = v.status, closed_at = v.closed_at
            from (values ${values}) as v(issue, blocker, status, closed_at)
            where ${issueBlockers.issue} = v.issue and ${issueBlockers.blocker} = v.blocker`);
        }
      });
      const all = await db
        .select()
        .from(issueBlockers)
        .orderBy(...byKey(issueBlockers.issue), ...byKey(issueBlockers.blocker));
      return c.json(
        all.map(({ issue, blocker, status, closedAt }) => ({ issue, blocker: { key: blocker, status, closedAt } })) satisfies IssueBlocking[],
      );
    })
    // Deletes the rows of the team (the runner sends its team, ADR 0033) of the issues that Linear deleted or moved
    // out of the scope of the team. A key whose row is of another team stays, with no 403: the other team took it
    // over (WT-1076). The open watch of each deleted key ends (endWatchesOf), and its watched sighting goes, as in the
    // PUT (deleteWatchedSightingsOf). A key with no row ends only the open watch of the team. The open sightings and
    // the "blocks" relations of the deleted keys go, the sightings with their hints. The other decided sightings, the
    // watches, runs and questions stay. The children keep the parent: on a move, the PUT of the new key, before or
    // after this call, changes it to the new key. The PUT also gives the decided sightings of the key the new team.
    // The runner of the new team sends that PUT, so the two orders give the same rows. Returns the keys of the rows it deleted. A team token gets 403 for another team.
    .post("/remove", async (c) => {
      const team = teamOf(c);
      const keys = await readBody(c, RemoveIssues);
      if (!keys.length) return c.json([] satisfies string[]);
      const removed = await db.write(async (tx) => {
        const rows = await tx.select({ key: issues.key, team: issues.team }).from(issues).where(inArray(issues.key, keys));
        const ours = rows.filter((r) => r.team === team).map((r) => r.key);
        const unknown = keys.filter((key) => !rows.some((r) => r.key === key));
        await deleteWatchedSightingsOf(tx, ours);
        await deleteWatchedSightingsOf(tx, unknown, team);
        await endWatchesOf(tx, ours);
        await endWatchesOf(tx, unknown, team);
        if (!ours.length) return ours;
        await tx.delete(issues).where(inArray(issues.key, ours));
        await tx.delete(sightings).where(and(inArray(sightings.issue, ours), eq(sightings.status, "open")));
        await tx.delete(issueBlockers).where(inArray(issueBlockers.issue, ours));
        return ours;
      });
      return c.json(removed.sort() satisfies string[]);
    })
    // The cursor of the issues of the team. The runner sends its team (ADR 0033). noSpans: the newest updates first.
    // No index: the store has some thousand issues of a team, and the cursor is one request of each sync.
    .get("/cursor", async (c) => {
      const ofTeam = eq(issues.team, teamOf(c));
      const at = (await first(db.select({ at: max(issues.updatedAt) }).from(issues).where(ofTeam)))?.at ?? null;
      const keys = at
        ? (
            await db
              .select({ key: issues.key })
              .from(issues)
              .where(and(ofTeam, eq(issues.updatedAt, at)))
              .orderBy(asc(issues.key))
          ).map((r) => r.key)
        : [];
      const noSpans = (
        await db
          .select({ key: issues.key })
          .from(issues)
          .where(and(ofTeam, isNull(issues.spansReadAt)))
          .orderBy(...listOrder)
          .limit(ISSUE_NO_SPANS_MAX)
      ).map((r) => r.key);
      const status = await first(
        db
          .select({ project: issueSyncStatus.project, rescoping: issueSyncStatus.rescoping, linearTeam: issueSyncStatus.linearTeam })
          .from(issueSyncStatus)
          .where(eq(issueSyncStatus.team, teamOf(c)))
          .limit(1),
      );
      return c.json({
        at,
        keys,
        noSpans,
        project: status?.project ?? null,
        rescoping: status?.rescoping ?? false,
        linearTeam: status?.linearTeam ?? null,
      } satisfies IssueCursor);
    })
    // The API stamps the time with its own clock, as it does for syncedAt.
    // One sync status for each team. The body gives the key of the Linear team and the Linear project of the sync. No
    // body: the whole team, and no Linear team.
    .post("/sync", async (c) => {
      const team = teamOf(c);
      const text = await c.req.text();
      const { linearTeam, project } = validate(SyncIssues, text ? parseJson(text) : {});
      const lastSyncAt = now();
      await db.write((tx) =>
        tx
          .insert(issueSyncStatus)
          .values({ team, lastSyncAt, project, rescoping: false, linearTeam })
          .onConflictDoUpdate({ target: issueSyncStatus.team, set: { lastSyncAt, project, rescoping: false, linearTeam } }),
      );
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    // Marks the start of the writes of a sync of a new scope, until the next POST /issues/sync. The time and the project
    // of the last sync with no error stay. With no row, the row gets no time and the whole team.
    .post("/rescope", async (c) => {
      const team = teamOf(c);
      await db.write((tx) =>
        tx
          .insert(issueSyncStatus)
          .values({ team, lastSyncAt: null, project: null, rescoping: true })
          .onConflictDoUpdate({ target: issueSyncStatus.team, set: { rescoping: true } }),
      );
      return c.body(null, 204);
    })
    .get("/sync", async (c) => {
      const team = teamOf(c);
      const lastSyncAt =
        (await first(db.select().from(issueSyncStatus).where(eq(issueSyncStatus.team, team)).limit(1)))?.lastSyncAt ?? null;
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    // Only the key and the title of each synced issue, in the order of GET /issues. Before "/:key", so that
    // "titles" is not read as a key.
    .get("/titles", async (c) => {
      const { team } = validate(TeamFilter, teamQuery(c));
      const rows = await db
        .select({ key: issues.key, title: issues.title, team: issues.team })
        .from(issues)
        .where(team ? eq(issues.team, team) : undefined)
        .orderBy(...listOrder);
      return c.json(rows satisfies IssueTitle[]);
    })
    // One synced issue. 404 when the store has no row for the key. A team token gets 403 for a row of another team.
    .get("/:key", async (c) => {
      const key = validate(IssueKey, c.req.param("key"));
      const row = await first(db.select(issueColumns).from(issues).where(eq(issues.key, key)).limit(1));
      if (!row) throw notFound("issue");
      tokenTeamOf(c, row.team);
      return c.json(row satisfies Issue);
    })
    .get("/", async (c) => {
      const { status, keys, team } = validate(IssueListQuery, teamQuery(c));
      const rows = await db
        .select(issueColumns)
        .from(issues)
        .where(
          and(
            status ? eq(issues.status, status) : undefined,
            keys ? inArray(issues.key, keys) : undefined,
            team ? eq(issues.team, team) : undefined,
          ),
        )
        .orderBy(...listOrder);
      return c.json(rows satisfies Issue[]);
    });
}
