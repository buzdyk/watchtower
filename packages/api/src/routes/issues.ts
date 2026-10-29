import { and, asc, desc, eq, inArray, isNotNull, isNull, max, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  Issue,
  type IssueBlocking,
  IssueCursor,
  IssueKey,
  IssueListQuery,
  IssueSyncStatus,
  type IssueTitle,
  RemoveIssues,
  SetIssueBlockers,
  UpsertIssues,
  UpsertIssuesQuery,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, issueBlockers, issues, issueSync, issueSyncStatus, questions, runs, sightings, suggestions, watches } from "../db/schema.ts";
import { notFound, now, readBody, validate } from "../http.ts";
import { blockersOf, byKey } from "./blockers.ts";
import { active } from "./runs.ts";
import { sight } from "./sightings.ts";

// The millisecond precision of toISOString(), so a time that a route reads back is equal to the stored time.
const iso = (at: string) => new Date(at).toISOString();

// The most rows in one statement on issue_blockers. A row has a maximum of 4 parameters, and Postgres accepts a
// maximum of 65535 parameters in one statement.
const BLOCKERS_PER_STATEMENT = 1000;

// The rows in slices of a maximum of BLOCKERS_PER_STATEMENT rows.
const chunks = <T>(rows: T[]) =>
  Array.from({ length: Math.ceil(rows.length / BLOCKERS_PER_STATEMENT) }, (_, i) =>
    rows.slice(i * BLOCKERS_PER_STATEMENT, (i + 1) * BLOCKERS_PER_STATEMENT),
  );

// The key of a "blocks" relation in a Map.
const relation = (issue: string, blocker: string) => `${issue} ${blocker}`;

// The columns of the contract Issue.
const { sightable: _sightable, ...stored } = fields(issues);
const issueColumns = { ...stored, blockers: blockersOf(issues.key) };

// The order of GET /issues and GET /issues/titles: the newest update first, and the key breaks a tie.
const listOrder = [desc(issues.updatedAt), desc(issues.key)] as const;

// When the first sync started. The first call sets it to the earlier of fetchStartedAt and at.
async function firstSync(store: Store, at: string, fetchStartedAt: string | undefined): Promise<string> {
  const row = await first(store.select().from(issueSync).limit(1));
  if (row) return row.firstSyncAt;
  const start = fetchStartedAt && iso(fetchStartedAt) < at ? iso(fetchStartedAt) : at;
  await store.insert(issueSync).values({ id: 1, firstSyncAt: start });
  return start;
}

export function issueRoutes(db: Api) {
  return new Hono()
    // Writes an issue only when it is new or its updatedAt is newer than the stored one.
    // An issue that moved to another team gets a new key. The rows of its previous keys go, and
    // their children, watches, runs, questions and the items of the issue lists point to the new key.
    .put("/", async (c) => {
      const { fetchStartedAt } = validate(UpsertIssuesQuery, c.req.query());
      const input = await readBody(c, UpsertIssues);
      const at = now();
      const written = await db.write(async (tx) => {
        const firstSyncAt = await firstSync(tx, at, fetchStartedAt);
        const written: Issue[] = [];
        for (const { previousKeys, createdAt, movedIn, ...issue } of input) {
          // An issue that moved back has its key in previousKeys too.
          const gone = previousKeys.filter((k) => k !== issue.key);
          const goneRows = gone.length
            ? await tx.select({ sightable: issues.sightable, status: issues.status }).from(issues).where(inArray(issues.key, gone))
            : [];
          if (gone.length) {
            await tx.delete(issues).where(inArray(issues.key, gone));
            await tx.update(issues).set({ parent: issue.key }).where(inArray(issues.parent, gone));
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
              await tx.update(sightings).set({ issue: issue.key }).where(eq(sightings.id, moved.id));
            }
            await tx.delete(sightings).where(and(inArray(sightings.issue, gone), eq(sightings.status, "open")));
            await tx.update(questions).set({ issue: issue.key }).where(inArray(questions.issue, gone));
            // An issue has one watch that is not done at most, so only one such watch moves to the new key.
            await tx.update(watches).set({ issue: issue.key }).where(and(inArray(watches.issue, gone), isNotNull(watches.doneAt)));
            const open = await first(
              tx.select({ id: watches.id }).from(watches).where(and(eq(watches.issue, issue.key), isNull(watches.doneAt))).limit(1),
            );
            const opened = await first(
              tx.select({ id: watches.id }).from(watches).where(and(inArray(watches.issue, gone), isNull(watches.doneAt))).limit(1),
            );
            if (!open && opened) await tx.update(watches).set({ issue: issue.key }).where(eq(watches.id, opened.id));
            const listed = await tx
              .select({ id: suggestions.id, items: suggestions.items })
              .from(suggestions)
              .where(sql`exists (select 1 from jsonb_array_elements(${suggestions.items}) item where item ->> 'issue' in ${gone})`);
            for (const { id, items } of listed) {
              const moved = items.map((item) => (gone.includes(item.issue) ? { ...item, issue: issue.key } : item));
              await tx.update(suggestions).set({ items: moved }).where(eq(suggestions.id, id));
            }
            // An issue has one active run at most, so only one such run moves to the new key.
            await tx.update(runs).set({ issue: issue.key }).where(and(inArray(runs.issue, gone), notInArray(runs.status, active)));
            const busy = await first(
              tx.select({ id: runs.id }).from(runs).where(and(eq(runs.issue, issue.key), inArray(runs.status, active))).limit(1),
            );
            const running = await first(
              tx.select({ id: runs.id }).from(runs).where(and(inArray(runs.issue, gone), inArray(runs.status, active))).limit(1),
            );
            if (!busy && running) await tx.update(runs).set({ issue: issue.key }).where(eq(runs.id, running.id));
          }
          const row = {
            ...issue,
            closedAt: issue.closedAt && iso(issue.closedAt),
            updatedAt: iso(issue.updatedAt),
            syncedAt: at,
          };
          const { key: _key, ...changes } = row;
          // A new issue is sightable when Linear created it after the first sync started. An issue that moved in
          // from a team that Watch Tower does not store keeps its old createdAt, so it is sightable when Linear
          // changed it after the first sync started. A stored or moved issue becomes sightable when a change after
          // the first sync gives it another status, and never stops being sightable. A moved issue keeps the flag
          // of its previous rows.
          const sightable = goneRows.length
            ? goneRows.some((r) => r.sightable) ||
              (row.updatedAt > firstSyncAt && goneRows.every((r) => r.status !== row.status))
            : movedIn
              ? row.updatedAt > firstSyncAt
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
              setWhere: sql`excluded.updated_at > ${issues.updatedAt}`,
            })
            .returning();
          for (const { sightable, ...rest } of rows) {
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
    // Replaces all the stored "blocks" relations, so a relation that is not in the input goes. Only the
    // difference with the stored rows is written: a set with no change writes no row, so GET /events sends no
    // change of issue_blockers.
    .put("/blockers", async (c) => {
      const input = await readBody(c, SetIssueBlockers);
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
        for (const row of await tx.select().from(issueBlockers)) {
          const key = relation(row.issue, row.blocker);
          const next = wanted.get(key);
          if (!next) gone.push(row);
          else if (next.status !== row.status || (next.closedAt ?? null) !== row.closedAt) changed.push(next);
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
    // Deletes the rows of the issues that Linear deleted or moved out of the teams. Their children lose the
    // parent, and their open sightings go with their hints. Their decided sightings, watches, runs and
    // questions stay. Returns the keys of the rows it deleted.
    .post("/remove", async (c) => {
      const keys = await readBody(c, RemoveIssues);
      if (!keys.length) return c.json([] satisfies string[]);
      const removed = await db.write(async (tx) => {
        const removed = (await tx.delete(issues).where(inArray(issues.key, keys)).returning({ key: issues.key })).map((r) => r.key);
        if (!removed.length) return removed;
        await tx.update(issues).set({ parent: null }).where(inArray(issues.parent, removed));
        await tx.delete(sightings).where(and(inArray(sightings.issue, removed), eq(sightings.status, "open")));
        return removed;
      });
      return c.json(removed.sort() satisfies string[]);
    })
    .get("/cursor", async (c) => {
      const at = (await first(db.select({ at: max(issues.updatedAt) }).from(issues)))?.at ?? null;
      const keys = at
        ? (await db.select({ key: issues.key }).from(issues).where(eq(issues.updatedAt, at)).orderBy(asc(issues.key))).map((r) => r.key)
        : [];
      return c.json({ at, keys } satisfies IssueCursor);
    })
    // The API stamps the time with its own clock, as it does for syncedAt.
    .post("/sync", async (c) => {
      const lastSyncAt = now();
      await db.write((tx) =>
        tx
          .insert(issueSyncStatus)
          .values({ id: 1, lastSyncAt })
          .onConflictDoUpdate({ target: issueSyncStatus.id, set: { lastSyncAt } }),
      );
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    .get("/sync", async (c) => {
      const lastSyncAt = (await first(db.select().from(issueSyncStatus).limit(1)))?.lastSyncAt ?? null;
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    // Only the key and the title of each synced issue, in the order of GET /issues. Before "/:key", so that
    // "titles" is not read as a key.
    .get("/titles", async (c) => {
      const rows = await db
        .select({ key: issues.key, title: issues.title })
        .from(issues)
        .orderBy(...listOrder);
      return c.json(rows satisfies IssueTitle[]);
    })
    // One synced issue. 404 when the store has no row for the key.
    .get("/:key", async (c) => {
      const key = validate(IssueKey, c.req.param("key"));
      const row = await first(db.select(issueColumns).from(issues).where(eq(issues.key, key)).limit(1));
      if (!row) throw notFound("issue");
      return c.json(row satisfies Issue);
    })
    .get("/", async (c) => {
      const { status, keys } = validate(IssueListQuery, c.req.query());
      const rows = await db
        .select(issueColumns)
        .from(issues)
        .where(and(status ? eq(issues.status, status) : undefined, keys ? inArray(issues.key, keys) : undefined))
        .orderBy(...listOrder);
      return c.json(rows satisfies Issue[]);
    });
}
