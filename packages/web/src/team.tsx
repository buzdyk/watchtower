import { createContext, useContext } from "react";
import { Team as TeamSchema, type Team } from "@watchtower/contract";
import { matchPath } from "react-router";
import { MAIN_TEAM, useRunners, useTeams, useTeamsPending } from "./runners.tsx";

// The team of the pages: the first segment of the path, the lowercase key of the Watch Tower team (/wt/inbox/questions).
// It is not the Linear key: team NS can sync the issues of Linear team DEV.
// See docs/web-urls.md.
export const TeamContext = createContext<Team | null>(null);

// The team of the context, uppercase ("WT").
export function useTeam(): Team {
  const team = useContext(TeamContext);
  if (!team) throw new Error("useTeam needs a team route");
  return team;
}

// The path under the team: teamPath("WT", "/ops") is "/wt/ops", and teamPath("WT", "/") is "/wt".
export const teamPath = (team: Team, path: string): string =>
  `/${encodeURIComponent(team.toLowerCase())}${path === "/" ? "" : path}`;

// The path of an item under the team of the item. With no team, the path with no team: its route loads the item and
// goes to the path under the team of the item.
export const itemPath = (team: Team | null | undefined, path: string): string => (team ? teamPath(team, path) : path);

// The page of an issue under the team of its row. With no team, the path with no team: its route loads the issue
// (ToIssueTeam). A component reads the team of the row with useIssuePath.
export const issuePath = (issue: string, team?: Team | null): string => itemPath(team, `/issues/${encodeURIComponent(issue)}`);

// The last team of the URL in this browser. The store can throw (blocked), then the browser keeps no team.
export const LAST_TEAM_KEY = "watchtower.team";

export function readLastTeam(): Team | null {
  try {
    const value = localStorage.getItem(LAST_TEAM_KEY);
    return value !== null && TeamSchema.safeParse(value).success ? value : null;
  } catch {
    return null;
  }
}

export function writeLastTeam(team: Team) {
  try {
    localStorage.setItem(LAST_TEAM_KEY, team);
  } catch {
    // The URL holds the team.
  }
}

// The pages of one item. The other pages are lists: each team has the same lists.
const ITEM_PATTERNS = ["/:team/watches/:id", "/:team/chats/:id", "/:team/runs/:id", "/:team/issues/:key"];
const WATCH_LISTS = new Set(["scoping", "dev", "handoff", "done", "chats"]);

export function isItemPath(pathname: string): boolean {
  const item = ITEM_PATTERNS.map((p) => matchPath(p, pathname)).find((m) => m !== null);
  return item !== undefined && !(item.pattern.path === ITEM_PATTERNS[0] && WATCH_LISTS.has(item.params.id ?? ""));
}

// The path of the page under another team: the same path for a list, the Dashboard for an item. A version of the
// settings is a version of one team, so it also gives the Dashboard.
export function switchPath(pathname: string, to: Team): string {
  if (isItemPath(pathname) || matchPath("/:team/settings/versions/:number", pathname)) return teamPath(to, "/dashboard");
  return teamPath(to, pathname.replace(/^\/[^/]+/, "") || "/");
}

// The last team of the browser, or WT when there is none. A last team that is not in the teams of GET /teams after
// its load gives WT. Null while the load runs and the teams do not have the last team yet. After a failed first load,
// the teams are not known, so the last team stays.
export function useLastTeam(): Team | null {
  const { teams: rows } = useRunners();
  const teams = useTeams();
  const pending = useTeamsPending();
  const last = readLastTeam();
  if (!last || teams.includes(last)) return last ?? MAIN_TEAM;
  if (rows.data) return MAIN_TEAM;
  return pending ? null : last;
}
