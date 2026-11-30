import { Hono } from "hono";
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { PUBLISH_TEAM_DELETED, Team, TEAM_DELETED, TeamCreate, type TeamDeleted, type TeamRow } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import {
  chats,
  checkoutReport,
  diskReport,
  extractions,
  fields,
  issueBlockers,
  issues,
  issueStatusSpans,
  issueSync,
  issueSyncStatus,
  runnerLeaseLog,
  runnerReport,
  runs,
  sightings,
  stacksReport,
  supervisorReport,
  teamBundles,
  teamSettingsVersions,
  teams,
  teamTokens,
  watches,
} from "../db/schema.ts";
import { conflict, forbidden, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { active, stopRun } from "../store/runs.ts";
import { closeAfterExtraction } from "../store/watches.ts";
import { closeChat } from "./chats.ts";
import { endWatches } from "./issues.ts";
import { writerOf } from "../writer.ts";

// Throws 400 on path when the team has no row in the teams table: a person makes the team first (POST /teams).
export async function requireTeamRow(store: Reader, team: Team, path = "team") {
  if (await first(store.select({ team: teams.team }).from(teams).where(eq(teams.team, team)).limit(1))) return;
  const error = `no team ${team}`;
  throw new HttpError(400, { error, issues: [{ path, message: error }] });
}

// The tables with one row or more for each team, each with its team column. The delete removes their rows of the team.
const teamTables: [PgTable, PgColumn][] = [
  [issueSync, issueSync.team],
  [issueSyncStatus, issueSyncStatus.team],
  [teamBundles, teamBundles.team],
  [runnerReport, runnerReport.team],
  [runnerLeaseLog, runnerLeaseLog.team],
  [checkoutReport, checkoutReport.team],
  [diskReport, diskReport.team],
  [stacksReport, stacksReport.team],
  [supervisorReport, supervisorReport.team],
];

const exists = async (tx: Store, table: PgTable, where: SQL | undefined) => Boolean(await first(tx.select({ one: sql`1` }).from(table).where(where).limit(1)));

// True when the store has a row of the team: its row in the teams table, a token that is not revoked, an issue row, a sighting, a settings version,
// or a row of one of the team tables. The revoked tokens stay after a delete, so they do not count.
async function hasTeam(tx: Store, team: Team): Promise<boolean> {
  const checks: [PgTable, SQL | undefined][] = [
    [teams, eq(teams.team, team)],
    [teamTokens, and(eq(teamTokens.team, team), isNull(teamTokens.revokedAt))],
    [issues, eq(issues.team, team)],
    [sightings, eq(sightings.team, team)],
    [teamSettingsVersions, eq(teamSettingsVersions.team, team)],
    ...teamTables.map(([table, column]): [PgTable, SQL] => [table, eq(column, team)]),
  ];
  for (const [table, where] of checks) if (await exists(tx, table, where)) return true;
  return false;
}

// Ends the live work of the team, so a delete never waits for it. The open watches end (endWatches) and the
// remaining active runs of its watches and chats stop with TEAM_DELETED, the open chats close, and each unfiled
// extraction into the team is dropped. The lease of its runner goes with its runner report: a runner of a team token
// gets 401 after the revoke. All by Watch Tower, in the transaction of the delete.
async function endLiveWork(tx: Store, team: Team) {
  const by = { actor: "watchtower", via: null } as const;
  const open = await tx.select({ id: watches.id, prUrl: watches.prUrl }).from(watches).where(and(eq(watches.team, team), isNull(watches.doneAt)));
  await endWatches(tx, open, { runError: TEAM_DELETED, publishError: PUBLISH_TEAM_DELETED });
  const ofTeam = or(
    inArray(runs.watchId, tx.select({ id: watches.id }).from(watches).where(eq(watches.team, team))),
    inArray(runs.chatId, tx.select({ id: chats.id }).from(chats).where(eq(chats.team, team))),
  );
  const busy = await tx.select(fields(runs)).from(runs).where(and(inArray(runs.status, active), ofTeam));
  for (const run of busy) await stopRun(tx, run, TEAM_DELETED, by);
  const openChats = await tx.select({ id: chats.id }).from(chats).where(and(eq(chats.team, team), isNull(chats.closedAt)));
  for (const chat of openChats) await closeChat(tx, chat.id, by);
  const dropped = await tx
    .update(extractions)
    .set({ status: "dropped", error: null, decidedBy: "watchtower", decidedVia: null, decidedAt: now() })
    .where(and(eq(extractions.team, team), eq(extractions.status, "unfiled")))
    .returning({ watchId: extractions.watchId });
  for (const { watchId } of dropped) await closeAfterExtraction(tx, watchId);
}

// Ends the live work of the team (endLiveWork), revokes its tokens and removes its rows, its row of the teams table
// too, in one write. The watches, the runs, the chats and their rows stay as history: the runs of the team lose only
// their settings version (ADR 0036).
async function deleteTeam(tx: Store, team: Team): Promise<TeamDeleted> {
  if (!(await hasTeam(tx, team))) throw notFound(`team ${team}`);
  await endLiveWork(tx, team);
  const revoked = await tx
    .update(teamTokens)
    .set({ revokedAt: now() })
    .where(and(eq(teamTokens.team, team), isNull(teamTokens.revokedAt)))
    .returning({ id: teamTokens.id });
  // The issue rows of the team by issues.team: a key of another prefix under the team goes too (WT-1075).
  const keys = (await tx.select({ key: issues.key }).from(issues).where(eq(issues.team, team))).map((row) => row.key);
  // The sightings of those issues, and the sightings of the team on an issue with no row, for example a decided
  // sighting whose issue row went. The hints of a sighting go with it (on delete cascade).
  const ofTeam = eq(sightings.team, team);
  const removedSightings = (
    await tx.delete(sightings).where(keys.length > 0 ? or(inArray(sightings.issue, keys), ofTeam) : ofTeam).returning({ id: sightings.id })
  ).length;
  if (keys.length > 0) {
    await tx.delete(issueBlockers).where(inArray(issueBlockers.issue, keys));
    await tx.delete(issueStatusSpans).where(inArray(issueStatusSpans.issue, keys));
    await tx.delete(issues).where(inArray(issues.key, keys));
  }
  for (const [table, column] of teamTables) await tx.delete(table).where(eq(column, team));
  const versions = tx.select({ id: teamSettingsVersions.id }).from(teamSettingsVersions).where(eq(teamSettingsVersions.team, team));
  await tx.update(runs).set({ settingsVersionId: null }).where(inArray(runs.settingsVersionId, versions));
  await tx.delete(teams).where(eq(teams.team, team));
  const removedVersions = await tx.delete(teamSettingsVersions).where(eq(teamSettingsVersions.team, team)).returning({ id: teamSettingsVersions.id });
  return { team, revokedTokens: revoked.length, issues: keys.length, sightings: removedSightings, settingsVersions: removedVersions.length };
}

// GET /teams, POST /teams and DELETE /teams/:team (ADR 0033). Only the global token with no headers of the overseer
// makes or deletes a team, as the make and the revoke of a token (ADR 0040). The routes of /teams share one mount, so
// the checks are in the handlers and not in a middleware.
export function teamsRoutes(db: Api) {
  return (
    new Hono()
      // In the order of team. A team token gets only the row of its team.
      .get("/", async (c) => {
        const token = c.get("tokenTeam");
        const rows = await db
          .select({ team: teams.team, createdAt: teams.createdAt })
          .from(teams)
          .where(token ? eq(teams.team, token.team) : undefined)
          .orderBy(asc(teams.team));
        return c.json(rows satisfies TeamRow[]);
      })
      .post("/", async (c) => {
        if (c.get("tokenTeam")) throw forbidden("only the global token makes a team");
        if (writerOf(c).marked) throw forbidden("only a person makes a team");
        const { team } = await readBody(c, TeamCreate);
        const row = await db.write(async (tx) => {
          if (await first(tx.select({ team: teams.team }).from(teams).where(eq(teams.team, team)).limit(1))) throw conflict(`team ${team} exists`);
          const [made] = await tx.insert(teams).values({ team, createdAt: now() }).returning({ team: teams.team, createdAt: teams.createdAt });
          return made!;
        });
        return c.json(row satisfies TeamRow, 201);
      })
      .delete("/:team", async (c) => {
        if (c.get("tokenTeam")) throw forbidden("only the global token deletes a team");
        if (writerOf(c).marked) throw forbidden("only a person deletes a team");
        const team = validate(Team, c.req.param("team"));
        if (team === "WT") throw new HttpError(400, { error: "the WT team cannot be deleted" });
        return c.json((await db.write((tx) => deleteTeam(tx, team))) satisfies TeamDeleted);
      })
  );
}
