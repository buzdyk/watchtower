import { asc, desc, eq, inArray, max, sql } from "drizzle-orm";
import { Hono } from "hono";
import { Issue, IssueCursor, UpsertIssues } from "@watchtower/contract";
import type { Db } from "../db/index.ts";
import { issues } from "../db/schema.ts";
import { now, readBody, validate } from "../http.ts";

const ListQuery = Issue.pick({ status: true }).partial();

// One format for every stored timestamp, so that SQLite compares them as text in time order.
const iso = (at: string) => new Date(at).toISOString();

export function issueRoutes(db: Db) {
  return new Hono()
    // Writes an issue only when it is new or its updatedAt is newer than the stored one.
    // An issue that moved to another team gets a new key. The rows of its previous keys go, and
    // their children point to the new key.
    .put("/", async (c) => {
      const input = await readBody(c, UpsertIssues);
      const at = now();
      const written = db.transaction((tx) =>
        input.flatMap(({ previousKeys, ...issue }) => {
          // An issue that moved back has its key in previousKeys too.
          const gone = previousKeys.filter((k) => k !== issue.key);
          if (gone.length) {
            tx.delete(issues).where(inArray(issues.key, gone)).run();
            tx.update(issues).set({ parent: issue.key }).where(inArray(issues.parent, gone)).run();
          }
          const row = {
            ...issue,
            closedAt: issue.closedAt && iso(issue.closedAt),
            updatedAt: iso(issue.updatedAt),
            syncedAt: at,
          };
          const { key: _key, ...changes } = row;
          return tx
            .insert(issues)
            .values(row)
            .onConflictDoUpdate({
              target: issues.key,
              set: changes,
              setWhere: sql`excluded.updated_at > ${issues.updatedAt}`,
            })
            .returning()
            .all();
        }),
      );
      return c.json(written satisfies Issue[]);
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
    .get("/", (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(issues)
        .where(status ? eq(issues.status, status) : undefined)
        .orderBy(desc(issues.updatedAt), desc(issues.key))
        .all();
      return c.json(rows satisfies Issue[]);
    });
}
