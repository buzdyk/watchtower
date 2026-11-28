import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  CreateSightingHint,
  DecideSighting,
  hintAnswer,
  PendingHint,
  Sighting,
  SIGHTING_DEV_STATUSES,
  SightingHint,
  SightingListQuery,
  type Team,
  TeamFilter,
  WAITING_STATUSES,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, issues, sightingHints, sightings, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { blockersOf } from "./blockers.ts";
import { startWatch } from "./watches.ts";

// The precision of toISOString(), as issues.updated_at has, so that a hint matches its issue.
const iso = (at: string) => new Date(at).toISOString();

const { id: _hintId, ...hintColumns } = fields(sightingHints);

// The columns of the contract Sighting: the team of a sighting is a filter of the store, not a field of the contract.
const { team: _team, ...sightingColumns } = fields(sightings);

// The columns of a sighting, with the title, the description, the status and the blockers of its issue from the
// synced issues, and the hint for the current updatedAt of the issue.
const withIssue = {
  ...sightingColumns,
  issueTitle: issues.title,
  issueDescription: issues.description,
  issueStatus: issues.status,
  issueBlockers: blockersOf(sightings.issue),
  hint: hintColumns,
};

// The hint that Jev gave for the current updatedAt of the issue.
const currentHint = and(eq(sightingHints.sightingId, sightings.id), eq(sightingHints.forUpdatedAt, issues.updatedAt));

function selectSightings(store: Reader) {
  return store
    .select(withIssue)
    .from(sightings)
    .leftJoin(issues, eq(issues.key, sightings.issue))
    .leftJoin(sightingHints, currentHint);
}

async function requireSighting(store: Store, id: string): Promise<Sighting> {
  const row = await first(selectSightings(store).where(eq(sightings.id, id)).limit(1));
  if (!row) throw notFound("sighting");
  return row;
}

// Opens a sighting of the team of the issue for an issue that came after the first sync and waits for work, when the
// issue has no sighting and no watch of its team. An issue that does not wait for work leaves the inbox: its open
// sighting goes. A decided sighting stays.
export async function sight(store: Store, issue: { key: string; team: Team; status: string; sightable: boolean }) {
  if (!WAITING_STATUSES.includes(issue.status)) {
    await store.delete(sightings).where(and(eq(sightings.issue, issue.key), eq(sightings.status, "open")));
    return;
  }
  if (!issue.sightable) return;
  if (await first(store.select({ id: sightings.id }).from(sightings).where(eq(sightings.issue, issue.key)).limit(1))) return;
  const watched = await first(
    store
      .select({ id: watches.id })
      .from(watches)
      .where(and(eq(watches.issue, issue.key), eq(watches.team, issue.team)))
      .limit(1),
  );
  if (watched) return;
  await store.insert(sightings).values({
    id: randomUUID(),
    issue: issue.key,
    team: issue.team,
    status: "open",
    message: null,
    watchId: null,
    createdAt: now(),
    decidedAt: null,
  });
}

export function sightingRoutes(db: Api) {
  return new Hono()
    .get("/", async (c) => {
      const { status, team } = validate(SightingListQuery, teamQuery(c));
      const rows = await selectSightings(db)
        .where(and(status ? eq(sightings.status, status) : undefined, team ? eq(sightings.team, team) : undefined))
        .orderBy(desc(sightings.createdAt), desc(sightings.seq));
      return c.json(rows satisfies Sighting[]);
    })
    // The open sightings that wait for a hint, oldest first. A sighting without a row for its issue has
    // no text to read. A team token gets only the sightings of its team.
    .get("/hints/pending", async (c) => {
      const { team } = validate(TeamFilter, teamQuery(c));
      const rows = await db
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
        .where(and(eq(sightings.status, "open"), isNull(sightingHints.id), team ? eq(sightings.team, team) : undefined))
        .orderBy(asc(sightings.createdAt), asc(sightings.seq));
      return c.json(rows satisfies PendingHint[]);
    })
    // Only an open sighting gets a hint. The answer follows from pDev.
    .post("/:id/hints", async (c) => {
      const input = await readBody(c, CreateSightingHint);
      const id = c.req.param("id");
      const row = await db.write(async (tx) => {
        const sighting = await requireSighting(tx, id);
        if (sighting.status !== "open") throw conflict(`the sighting is ${sighting.status}`);
        const forUpdatedAt = iso(input.forUpdatedAt);
        const hint = { sightingId: id, forUpdatedAt, model: input.model, pDev: input.pDev, answer: hintAnswer(input.pDev), createdAt: now() };
        // The unique index stops a second hint for the updatedAt. Thus the 409 for a second hint does not depend on the write lock.
        const inserted = await tx
          .insert(sightingHints)
          .values({ id: randomUUID(), ...hint })
          .onConflictDoNothing({ target: [sightingHints.sightingId, sightingHints.forUpdatedAt] })
          .returning({ id: sightingHints.id });
        if (inserted.length === 0) throw conflict("the sighting has a hint for this updatedAt");
        return hint;
      });
      return c.json(row satisfies SightingHint, 201);
    })
    // A dismiss changes only the sighting, not Linear. Scope starts a watch on the issue with a scoping run,
    // and dev with a dev run, with the message as its prompt. A dev run needs the issue in SIGHTING_DEV_STATUSES.
    .post("/:id/decision", async (c) => {
      const input = await readBody(c, DecideSighting);
      const id = c.req.param("id");
      const row = await db.write(async (tx) => {
        const sighting = await requireSighting(tx, id);
        if (sighting.status !== "open") throw conflict(`the sighting is already ${sighting.status}`);
        if (input.action === "dismiss") {
          await tx
            .update(sightings)
            .set({ status: "dismissed", message: input.message, decidedAt: now() })
            .where(eq(sightings.id, id));
        } else {
          if (input.action === "dev" && !SIGHTING_DEV_STATUSES.includes(sighting.issueStatus ?? "")) {
            throw conflict(
              `issue ${sighting.issue} is ${sighting.issueStatus ?? "not synced"}: a dev run needs ${SIGHTING_DEV_STATUSES.join(" or ")}`,
            );
          }
          const kind = input.action === "dev" ? "dev" : "scoping";
          const { team } = (await first(tx.select({ team: sightings.team }).from(sightings).where(eq(sightings.id, id)).limit(1)))!;
          await startWatch(tx, {
            issue: sighting.issue,
            team,
            kind,
            prompt: input.message ?? "",
            fromSighting: kind === "dev",
            startedBy: "watchtower",
          });
        }
        return requireSighting(tx, id);
      });
      return c.json(row satisfies Sighting);
    });
}
