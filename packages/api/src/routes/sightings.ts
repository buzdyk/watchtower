import { randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { Hono } from "hono";
import { DecideSighting, Sighting } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { issues, sightings, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { startWatch } from "./watches.ts";

// The Linear statuses of an issue that waits for work.
const WAITING = ["Backlog", "Scoping", "Todo"];

const ListQuery = Sighting.pick({ status: true }).partial();

// The columns of a sighting, with the title and the status of its issue from the synced issues.
const withIssue = { ...getTableColumns(sightings), issueTitle: issues.title, issueStatus: issues.status };

function selectSightings(store: Store) {
  return store.select(withIssue).from(sightings).leftJoin(issues, eq(issues.key, sightings.issue));
}

function requireSighting(store: Store, id: string): Sighting {
  const row = selectSightings(store).where(eq(sightings.id, id)).get();
  if (!row) throw notFound("sighting");
  return row;
}

// Opens a sighting for an issue that came after the first sync and waits for work, when the issue
// has no sighting and no watch. An issue that does not wait for work leaves the inbox: its open
// sighting goes. A decided sighting stays.
export function sight(store: Store, issue: { key: string; status: string; sightable: boolean }) {
  if (!WAITING.includes(issue.status)) {
    store.delete(sightings).where(and(eq(sightings.issue, issue.key), eq(sightings.status, "open"))).run();
    return;
  }
  if (!issue.sightable) return;
  if (store.select({ id: sightings.id }).from(sightings).where(eq(sightings.issue, issue.key)).get()) return;
  if (store.select({ id: watches.id }).from(watches).where(eq(watches.issue, issue.key)).get()) return;
  store
    .insert(sightings)
    .values({ id: randomUUID(), issue: issue.key, status: "open", message: null, watchId: null, createdAt: now(), decidedAt: null })
    .run();
}

export function sightingRoutes(db: Db) {
  return new Hono()
    .get("/", (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = selectSightings(db)
        .where(status ? eq(sightings.status, status) : undefined)
        // Both tables of the join have a rowid.
        .orderBy(desc(sightings.createdAt), desc(sql`"sightings"."rowid"`))
        .all();
      return c.json(rows satisfies Sighting[]);
    })
    // A dismiss changes only the sighting, not Linear. The other actions start a watch on the issue,
    // with the message as the prompt of its first run.
    .post("/:id/decision", async (c) => {
      const input = await readBody(c, DecideSighting);
      const id = c.req.param("id");
      const row = db.transaction((tx) => {
        const sighting = requireSighting(tx, id);
        if (sighting.status !== "open") throw conflict(`the sighting is already ${sighting.status}`);
        if (input.action === "dismiss") {
          tx.update(sightings)
            .set({ status: "dismissed", message: input.message, decidedAt: now() })
            .where(eq(sightings.id, id))
            .run();
        } else {
          startWatch(tx, { issue: sighting.issue, kind: input.action, prompt: input.message ?? "" });
        }
        return requireSighting(tx, id);
      });
      return c.json(row satisfies Sighting);
    });
}
