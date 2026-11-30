import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { INT4_MAX, missingHoldPaths, NO_SETTINGS_VERSION_ERROR, type SettingsVersion, storedTeamSettings, type Team, type TeamSettings, WriteSettingsVersion } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { teamSettingsVersions } from "../db/schema.ts";
import { conflict, forbidden, HttpError, notFound, now, pathTeamOf, readBody, validate } from "../http.ts";
import { writerOf } from "../writer.ts";
import { requireTeamRow } from "./teams.ts";

// The runner settings of each team (ADR 0036). The runner client has only the reads.

const columns = {
  id: teamSettingsVersions.id,
  team: teamSettingsVersions.team,
  number: teamSettingsVersions.number,
  note: teamSettingsVersions.note,
  createdAt: teamSettingsVersions.createdAt,
  settings: teamSettingsVersions.settings,
};

type Row = Omit<SettingsVersion, "settings"> & { settings: unknown };

// A stored version as the api gives it (ADR 0036, Read): a missing key has the value of defaultTeamSettings of the team
// of the version, and a key that the schema does not name is dropped.
const readVersion = (row: Row): SettingsVersion => ({ ...row, settings: storedTeamSettings(row.team, row.settings) });

// The newest version of the settings of the team, or undefined for a team with no version.
async function currentVersion(store: Reader, team: Team): Promise<SettingsVersion | undefined> {
  const row = await first(
    store
      .select(columns)
      .from(teamSettingsVersions)
      .where(eq(teamSettingsVersions.team, team))
      .orderBy(desc(teamSettingsVersions.number))
      .limit(1),
  );
  return row && readVersion(row);
}

// The value as JSON with the keys of each object in sorted order: jsonb does not keep the order of the keys of
// runModels. The order of the items of a list stays.
const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );

// True when the two settings have the same value for each key. The order of the hold paths counts, and the order of
// the kinds of runModels does not.
function sameSettings(a: TeamSettings, b: TeamSettings): boolean {
  return (Object.keys(a) as (keyof TeamSettings)[]).every((key) => sortedJson(a[key]) === sortedJson(b[key]));
}

// 400 for a WT save with autoMerge "rules" whose hold paths drop a default hold path: the runner would merge a change
// to that file with no person. Other teams have other target repos, so the check does not apply to them.
function checkHoldPaths(team: Team, settings: TeamSettings) {
  if (team !== "WT" || settings.autoMerge !== "rules") return;
  const missing = missingHoldPaths(settings.mergeHoldPaths);
  if (missing.length === 0) return;
  throw new HttpError(400, {
    error: "validation failed",
    issues: [{ path: "settings.mergeHoldPaths", message: `With auto merge rules, the list keeps the default hold paths of WT. Add: ${missing.join(", ")}.` }],
  });
}

// A new version with the given settings. 409 when base is not the number of the current version, or the settings
// are equal to the settings of the current version. The write lock (ADR 0014) runs two writes one after the other,
// so the second gets 409 on its base. The unique index on team and number is a second protection.
export async function writeSettingsVersion(tx: Store, team: Team, input: WriteSettingsVersion): Promise<SettingsVersion> {
  checkHoldPaths(team, input.settings);
  const current = await currentVersion(tx, team);
  const base = input.base ?? null;
  if (base !== (current?.number ?? null)) {
    throw conflict(current ? `the current version of the settings of team ${team} is ${current.number}` : `team ${team} has no settings version`);
  }
  if (current && sameSettings(input.settings, current.settings)) {
    throw conflict(`the settings are equal to the settings of version ${current.number} of team ${team}`);
  }
  const version: SettingsVersion = {
    id: randomUUID(),
    team,
    number: (current?.number ?? 0) + 1,
    note: input.note,
    createdAt: now(),
    settings: input.settings,
  };
  await tx.insert(teamSettingsVersions).values(version);
  return version;
}

// The version of the settings of the team with this number. 404 when it does not exist, also for a number above
// INT4_MAX: the column is an integer.
async function requireVersion(store: Reader, team: Team, param: string): Promise<SettingsVersion> {
  const number = /^[1-9]\d{0,9}$/.test(param) ? Number(param) : NaN;
  const row =
    Number.isSafeInteger(number) && number <= INT4_MAX
      ? await first(
          store
            .select(columns)
            .from(teamSettingsVersions)
            .where(and(eq(teamSettingsVersions.team, team), eq(teamSettingsVersions.number, number)))
            .limit(1),
        )
      : undefined;
  if (!row) throw notFound("settings version");
  return readVersion(row);
}

export function settingsRoutes(db: Api) {
  return (
    new Hono()
      // The current version. 404 when the team has no settings version.
      .get("/:team/settings", async (c) => {
        const current = await currentVersion(db, pathTeamOf(c));
        if (!current) throw new HttpError(404, { error: NO_SETTINGS_VERSION_ERROR });
        return c.json(current satisfies SettingsVersion);
      })
      // Newest first.
      .get("/:team/settings/versions", async (c) => {
        const team = pathTeamOf(c);
        const rows = await db
          .select(columns)
          .from(teamSettingsVersions)
          .where(eq(teamSettingsVersions.team, team))
          .orderBy(desc(teamSettingsVersions.number));
        return c.json(rows.map(readVersion) satisfies SettingsVersion[]);
      })
      .get("/:team/settings/versions/:number", async (c) =>
        c.json((await requireVersion(db, pathTeamOf(c), c.req.param("number"))) satisfies SettingsVersion),
      )
      // Only a person writes the settings (ADR 0036, Edit): a request with the headers of the overseer gets 403, also
      // on behalf of the user (ADR 0040).
      .post("/:team/settings/versions", async (c) => {
        if (writerOf(c).marked) throw forbidden("only a person writes the settings");
        const team = pathTeamOf(c);
        const input = await readBody(c, WriteSettingsVersion);
        const version = await db.write(async (tx) => {
          await requireTeamRow(tx, team);
          return writeSettingsVersion(tx, team, input);
        });
        return c.json(version satisfies SettingsVersion, 201);
      })
  );
}
