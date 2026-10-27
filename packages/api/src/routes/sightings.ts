import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateSightingHint,
  DecideSighting,
  hintAnswer,
  PendingHint,
  SCOPED_STATUS,
  Sighting,
  SightingHint,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { issues, sightingHints, sightings, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { blockersOf } from "./blockers.ts";
import { startWatch } from "./watches.ts";

// The Linear statuses of an issue that waits for work.
const WAITING = ["Backlog", "Scoping", "Todo"];

const ListQuery = Sighting.pick({ status: true }).partial();

// One format for every stored timestamp, so that SQLite compares them as text.
const iso = (at: string) => new Date(at).toISOString();

const { id: _hintId, ...hintColumns } = getTableColumns(sightingHints);

// The columns of a sighting, with the title, the description, the status and the blockers of its issue from the
// synced issues, and the hint for the current updatedAt of the issue.
const withIssue = {
  ...getTableColumns(sightings),
  issueTitle: issues.title,
  issueDescription: issues.description,
  issueStatus: issues.status,
  issueBlockers: blockersOf(sightings.issue),
  hint: hintColumns,
};

// The hint that Jev gave for the current updatedAt of the issue.
const currentHint = and(eq(sightingHints.sightingId, sightings.id), eq(sightingHints.forUpdatedAt, issues.updatedAt));

function selectSightings(store: Store) {
  return store
    .select(withIssue)
    .from(sightings)
    .leftJoin(issues, eq(issues.key, sightings.issue))
    .leftJoin(sightingHints, currentHint);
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
    // The open sightings that wait for a hint, oldest first. A sighting without a row for its issue has
    // no text to read.
    .get("/hints/pending", (c) => {
      const rows = db
        .select({
          sightingId: sightings.id,
          issue: sightings.issue,
          title: issues.title,
          description: issues.description,
          updatedAt: issues.updatedAt,
        })
        .from(sightings)
        .innerJoin(issues, eq(issues.key, sightings.issue))
        .leftJoin(sightingHints, currentHint)
        .where(and(eq(sightings.status, "open"), isNull(sightingHints.id)))
        .orderBy(asc(sightings.createdAt), asc(sql`"sightings"."rowid"`))
        .all();
      return c.json(rows satisfies PendingHint[]);
    })
    // Only an open sighting gets a hint. The answer follows from pDev.
    .post("/:id/hints", async (c) => {
      const input = await readBody(c, CreateSightingHint);
      const id = c.req.param("id");
      const row = db.transaction((tx) => {
        const sighting = requireSighting(tx, id);
        if (sighting.status !== "open") throw conflict(`the sighting is ${sighting.status}`);
        const forUpdatedAt = iso(input.forUpdatedAt);
        const found = tx
          .select({ id: sightingHints.id })
          .from(sightingHints)
          .where(and(eq(sightingHints.sightingId, id), eq(sightingHints.forUpdatedAt, forUpdatedAt)))
          .get();
        if (found) throw conflict("the sighting has a hint for this updatedAt");
        const hint = { sightingId: id, forUpdatedAt, model: input.model, pDev: input.pDev, answer: hintAnswer(input.pDev), createdAt: now() };
        tx.insert(sightingHints).values({ id: randomUUID(), ...hint }).run();
        return hint;
      });
      return c.json(row satisfies SightingHint, 201);
    })
    // A dismiss changes only the sighting, not Linear. Scope starts a watch on the issue with a scoping run,
    // and dev with a dev run, with the message as its prompt. A dev run needs the issue in SCOPED_STATUS.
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
          if (input.action === "dev" && sighting.issueStatus !== SCOPED_STATUS) {
            throw conflict(
              `issue ${sighting.issue} has not passed scoping: it is ${sighting.issueStatus ?? "not synced"}, not ${SCOPED_STATUS}`,
            );
          }
          const kind = input.action === "dev" ? "implementation" : "scoping";
          startWatch(tx, { issue: sighting.issue, kind, prompt: input.message ?? "" });
        }
        return requireSighting(tx, id);
      });
      return c.json(row satisfies Sighting);
    });
}
