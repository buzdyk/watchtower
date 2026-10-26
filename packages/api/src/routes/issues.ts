import { and, asc, desc, eq, getTableColumns, inArray, max, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  Issue,
  type IssueBlocking,
  IssueCursor,
  IssueKey,
  IssueSyncStatus,
  SetIssueBlockers,
  UpsertIssues,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { issueBlockers, issues, issueSync, issueSyncStatus, questions, runs, sightings, suggestions, watches } from "../db/schema.ts";
import { notFound, now, readBody, validate } from "../http.ts";
import { blockersOf, byKey } from "./blockers.ts";
import { active } from "./runs.ts";
import { sight } from "./sightings.ts";

const ListQuery = Issue.pick({ status: true }).partial();

// One format for every stored timestamp, so that SQLite compares them as text in time order.
const iso = (at: string) => new Date(at).toISOString();

// The most rows in one insert into issue_blockers. A row has 4 variables, and SQLite accepts a maximum of
// 32766 variables in one statement.
const BLOCKERS_PER_INSERT = 1000;

// The columns of the contract Issue.
const { sightable: _sightable, ...stored } = getTableColumns(issues);
const issueColumns = { ...stored, blockers: blockersOf(issues.key) };

// When the API stored the first issues. The first call sets it.
function firstSync(store: Store, at: string): string {
  const row = store.select().from(issueSync).get();
  if (row) return row.firstSyncAt;
  store.insert(issueSync).values({ id: 1, firstSyncAt: at }).run();
  return at;
}

export function issueRoutes(db: Db) {
  return new Hono()
    // Writes an issue only when it is new or its updatedAt is newer than the stored one.
    // An issue that moved to another team gets a new key. The rows of its previous keys go, and
    // their children, watches, runs, questions and the items of the issue lists point to the new key.
    .put("/", async (c) => {
      const input = await readBody(c, UpsertIssues);
      const at = now();
      const written = db.transaction((tx) => {
        const firstSyncAt = firstSync(tx, at);
        return input.flatMap(({ previousKeys, ...issue }) => {
          // An issue that moved back has its key in previousKeys too.
          const gone = previousKeys.filter((k) => k !== issue.key);
          const goneRows = gone.length
            ? tx.select({ sightable: issues.sightable }).from(issues).where(inArray(issues.key, gone)).all()
            : [];
          if (gone.length) {
            tx.delete(issues).where(inArray(issues.key, gone)).run();
            tx.update(issues).set({ parent: issue.key }).where(inArray(issues.parent, gone)).run();
            // The sighting goes with the issue, so a decided issue does not come back with its new key.
            const sighted = tx.select({ id: sightings.id }).from(sightings).where(eq(sightings.issue, issue.key)).get();
            const moved = tx.select({ id: sightings.id }).from(sightings).where(inArray(sightings.issue, gone)).get();
            if (!sighted && moved) tx.update(sightings).set({ issue: issue.key }).where(eq(sightings.id, moved.id)).run();
            for (const table of [watches, questions]) {
              tx.update(table).set({ issue: issue.key }).where(inArray(table.issue, gone)).run();
            }
            const listed = tx
              .select({ id: suggestions.id, items: suggestions.items })
              .from(suggestions)
              .where(sql`exists (select 1 from json_each(${suggestions.items}) where json_extract(value, '$.issue') in ${gone})`)
              .all();
            for (const { id, items } of listed) {
              const moved = items.map((item) => (gone.includes(item.issue) ? { ...item, issue: issue.key } : item));
              tx.update(suggestions).set({ items: moved }).where(eq(suggestions.id, id)).run();
            }
            // An issue has one active run at most, so only one such run moves to the new key.
            tx.update(runs).set({ issue: issue.key }).where(and(inArray(runs.issue, gone), notInArray(runs.status, active))).run();
            const busy = tx.select({ id: runs.id }).from(runs).where(and(eq(runs.issue, issue.key), inArray(runs.status, active))).get();
            const running = tx.select({ id: runs.id }).from(runs).where(and(inArray(runs.issue, gone), inArray(runs.status, active))).get();
            if (!busy && running) tx.update(runs).set({ issue: issue.key }).where(eq(runs.id, running.id)).run();
          }
          const row = {
            ...issue,
            closedAt: issue.closedAt && iso(issue.closedAt),
            updatedAt: iso(issue.updatedAt),
            syncedAt: at,
          };
          const { key: _key, ...changes } = row;
          // A moved issue keeps the flag of its previous rows. Any other issue is sightable when
          // Linear changed it after the first sync.
          const sightable = goneRows.length ? goneRows.some((r) => r.sightable) : row.updatedAt > firstSyncAt;
          const rows = tx
            .insert(issues)
            .values({ ...row, sightable })
            .onConflictDoUpdate({
              target: issues.key,
              set: changes,
              setWhere: sql`excluded.updated_at > ${issues.updatedAt}`,
            })
            .returning()
            .all();
          return rows.map(({ sightable, ...rest }) => {
            sight(tx, { ...rest, sightable });
            const { blockers } = tx.select({ blockers: blockersOf(issues.key) }).from(issues).where(eq(issues.key, rest.key)).get() ?? { blockers: [] };
            return { ...rest, blockers };
          });
        });
      });
      return c.json(written satisfies Issue[]);
    })
    // All the "blocks" relations, from a full read of Linear. A relation that is not in the input goes,
    // as Linear does not change the updatedAt of an issue for each relation change.
    .put("/blockers", async (c) => {
      const input = await readBody(c, SetIssueBlockers);
      const rows = input.map(({ issue, blocker }) => ({
        issue,
        blocker: blocker.key,
        status: blocker.status,
        closedAt: blocker.closedAt && iso(blocker.closedAt),
      }));
      db.transaction((tx) => {
        tx.delete(issueBlockers).run();
        // A relation that comes twice is stored once. SQLite has a limit on the variables of one
        // statement, so each insert has a maximum of BLOCKERS_PER_INSERT rows.
        for (let i = 0; i < rows.length; i += BLOCKERS_PER_INSERT) {
          tx.insert(issueBlockers).values(rows.slice(i, i + BLOCKERS_PER_INSERT)).onConflictDoNothing().run();
        }
      });
      const all = db
        .select()
        .from(issueBlockers)
        .orderBy(...byKey(issueBlockers.issue), ...byKey(issueBlockers.blocker))
        .all();
      return c.json(
        all.map(({ issue, blocker, status, closedAt }) => ({ issue, blocker: { key: blocker, status, closedAt } })) satisfies IssueBlocking[],
      );
    })
    // The stored updatedAt values have one format, so the text order is the time order.
    .get("/cursor", (c) => {
      const at = db.select({ at: max(issues.updatedAt) }).from(issues).get()?.at ?? null;
      const keys = at
        ? db
            .select({ key: issues.key })
            .from(issues)
            .where(eq(issues.updatedAt, at))
            .orderBy(asc(issues.key))
            .all()
            .map((r) => r.key)
        : [];
      return c.json({ at, keys } satisfies IssueCursor);
    })
    // The API stamps the time with its own clock, as it does for syncedAt.
    .post("/sync", (c) => {
      const lastSyncAt = now();
      db.insert(issueSyncStatus)
        .values({ id: 1, lastSyncAt })
        .onConflictDoUpdate({ target: issueSyncStatus.id, set: { lastSyncAt } })
        .run();
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    .get("/sync", (c) => {
      const lastSyncAt = db.select().from(issueSyncStatus).get()?.lastSyncAt ?? null;
      return c.json({ lastSyncAt } satisfies IssueSyncStatus);
    })
    // One synced issue. 404 when the store has no row for the key.
    .get("/:key", (c) => {
      const key = validate(IssueKey, c.req.param("key"));
      const row = db.select(issueColumns).from(issues).where(eq(issues.key, key)).get();
      if (!row) throw notFound("issue");
      return c.json(row satisfies Issue);
    })
    .get("/", (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = db
        .select(issueColumns)
        .from(issues)
        .where(status ? eq(issues.status, status) : undefined)
        .orderBy(desc(issues.updatedAt), desc(issues.key))
        .all();
      return c.json(rows satisfies Issue[]);
    });
}
