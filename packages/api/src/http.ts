import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type ApiError, Team, TeamQuery } from "@watchtower/contract";

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: ApiError,
  ) {
    super(body.error);
  }
}

export const notFound = (what: string) => new HttpError(404, { error: `${what} not found` });
export const forbidden = (error: string) => new HttpError(403, { error });
export const conflict = (error: string) => new HttpError(409, { error });
// The 409s of a second active run: from the checks, and from the indexes on the active runs.
export const issueHasActiveRun = (issue: string) =>
  conflict(`issue ${issue} already has a queued, running, waiting or interrupted run`);
export const watchHasActiveRun = () => conflict("the watch already has a queued, running, waiting or interrupted run");

// The unique indexes that back a check of the routes, with the 409 of the check. The write lock runs the check
// and the write one at a time, so a route does not break them. A write that still breaks one gets 409, as the check gives.
const uniqueConflicts: Record<string, (detail: unknown) => HttpError> = {
  runs_active_issue_unique: (detail) =>
    issueHasActiveRun(
      (typeof detail === "string" ? /^Key \(issue\)=\((.*)\) already exists\.$/.exec(detail)?.[1] : undefined) ?? "of the run",
    ),
  runs_active_watch_unique: () => watchHasActiveRun(),
  watches_open_issue_unique: () => conflict("the issue already has a watch that is not done"),
  bundles_pkey: (detail) => {
    const name = keyOf(detail, "name");
    return conflict(name ? `bundle ${name} exists` : "the bundle exists");
  },
  bundle_versions_bundle_number_unique: (detail) => {
    const [bundle, number] = (keyOf(detail, "bundle, number") ?? "").split(", ");
    return conflict(bundle && number ? `another write made version ${number} of bundle ${bundle}` : "another write made a version of the bundle");
  },
  teams_pkey: (detail) => {
    const team = keyOf(detail, "team");
    return conflict(team ? `team ${team} exists` : "the team exists");
  },
  team_settings_versions_team_number_unique: (detail) => {
    const [team, number] = (keyOf(detail, "team, number") ?? "").split(", ");
    return conflict(team && number ? `another write made version ${number} of the settings of team ${team}` : "another write made a version of the settings");
  },
};

// The value of the key in the detail of a unique violation, for example wt in "Key (name)=(wt) already exists.".
function keyOf(detail: unknown, columns: string): string | undefined {
  if (typeof detail !== "string") return undefined;
  const prefix = `Key (${columns})=(`;
  const suffix = ") already exists.";
  return detail.startsWith(prefix) && detail.endsWith(suffix) ? detail.slice(prefix.length, -suffix.length) : undefined;
}

// The 409 for a unique violation (SQLSTATE 23505) of one of these indexes, or undefined. drizzle puts the
// error of the driver in `cause`.
export function uniqueConflict(err: unknown): HttpError | undefined {
  for (let e = err; e instanceof Error; e = e.cause) {
    const { code, constraint, detail } = e as { code?: unknown; constraint?: unknown; detail?: unknown };
    if (code === "23505" && typeof constraint === "string" && Object.hasOwn(uniqueConflicts, constraint)) {
      return uniqueConflicts[constraint]!(detail);
    }
  }
  return undefined;
}

// The part of a zod schema the API uses. zod itself is a dependency of the contract only.
type Schema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

export function validate<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new HttpError(400, {
    error: "validation failed",
    issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}

// Postgres does not store the character U+0000 in text or in jsonb, and jsonb refuses a lone UTF-16 surrogate.
// The parse removes U+0000 and puts U+FFFD in place of a lone surrogate, in each string value. A text column
// also stores U+FFFD for a lone surrogate. The keys stay as they are: the schemas drop a key that they do not name.
const NUL = /\u0000/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const storable = (_key: string, value: unknown) =>
  typeof value === "string" ? value.replace(NUL, "").replace(LONE_SURROGATE, "\uFFFD") : value;

// The JSON of a request body. Each route that reads a body reads it through this function or readExactBody.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, storable);
  } catch {
    throw new HttpError(400, { error: "invalid JSON" });
  }
}

export async function readBody<T>(c: Context, schema: Schema<T>): Promise<T> {
  return validate(schema, parseJson(await c.req.text()));
}

// The body as it is: no change to a string value, and 400 for a body that is not valid UTF-8 or not JSON. For a
// route that stores the text exactly: its schema refuses U+0000 and a lone surrogate (BundleText), so that the
// store does not get a changed text.
export async function readExactBody<T>(c: Context, schema: Schema<T>): Promise<T> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer());
  } catch {
    throw new HttpError(400, { error: "the body is not valid UTF-8" });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HttpError(400, { error: "invalid JSON" });
  }
  return validate(schema, json);
}

export const now = () => new Date().toISOString();

// The team of a route that takes a team, against the team token of the request. With a team token: 403 for
// another team, and the team of the token for no team. With the global token: the team as it is.
export function tokenTeamOf<T extends string | undefined>(c: Context, team: T): T | Team {
  const token = c.get("tokenTeam");
  if (!token) return team;
  if (team !== undefined && team !== token.team) throw forbidden(`the token is for team ${token.team}`);
  return token.team;
}

// The query of a route that takes ?team=, with the team that tokenTeamOf gives.
export function teamQuery(c: Context): Record<string, string> {
  const query = c.req.query();
  const team = tokenTeamOf(c, query.team);
  return team === undefined ? query : { ...query, team };
}

// The team of the query of a route that keeps one state for each team (ADR 0033). 400 for a query with no team, or
// with a team that is not a team key: a runner of a second team must not act as WT. A team token gives its team.
export const teamOf = (c: Context) => validate(TeamQuery, teamQuery(c)).team;

// The team in the path of a route of /teams/:team/..., against the team token of the request: 400 for a team that is
// not a team key, and 403 for another team than the team of the token.
export const pathTeamOf = (c: Context): Team => tokenTeamOf(c, validate(Team, c.req.param("team")));

