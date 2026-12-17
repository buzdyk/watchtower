import { useEffect } from "react";
import { IssueKey, Team as TeamSchema, type Team } from "@watchtower/contract";
import { matchPath, matchRoutes, Navigate, Outlet, type RouteObject, useLocation, useParams } from "react-router";
import { useClient } from "./client.tsx";
import { errorText } from "./errorText.ts";
import { Layout } from "./components/Layout.tsx";
import { OpenAsksProvider } from "./openAsks.tsx";
import { OpenChatsProvider } from "./openChats.tsx";
import { OpenQuestionsProvider } from "./openQuestions.tsx";
import { OpenSightingsProvider } from "./openSightings.tsx";
import { OpenWatchesProvider } from "./openWatches.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { MAIN_TEAM, useRunners, useTeams, useTeamsFailed, useTeamsPending } from "./runners.tsx";
import { isItemPath, TeamContext, teamPath, useLastTeam, useTeam, writeLastTeam } from "./team.tsx";
import { UnfiledExtractionsProvider } from "./unfiledExtractions.tsx";
import { useLive } from "./useLive.ts";
import { LoadStrip } from "./components/LoadStrip.tsx";

// The team of the first segment of the path, the lowercase key: a team of GET /teams, or any team on the page of an
// item (a watch of a deleted team has no other page), else null. For a team that is not WT, unknown is true after a
// failed first load of GET /teams, and pending is true before the first load. Then
// team is that team too, so the nav and its counts are of the team of the path. The values apply only when the :team
// route has the path: the first segment of an old URL (/issues/-1, /watches/w1) is not a team.
function useTeamOfPath(): { team: Team | null; known: boolean; unknown: boolean; pending: boolean } {
  const { pathname } = useLocation();
  const teams = useTeams();
  const failed = useTeamsFailed();
  const teamsPending = useTeamsPending();
  const segment = matchPath("/:team/*", pathname)?.params.team ?? "";
  const team = segment.toUpperCase();
  const lower = segment === segment.toLowerCase() && TeamSchema.safeParse(team).success;
  const known = lower && teams.includes(team);
  const item = lower && isItemPath(pathname);
  const unknown = lower && !known && !item && failed;
  const pending = lower && !known && !item && teamsPending;
  return { team: known || item || unknown || pending ? team : null, known, unknown, pending };
}

// The shell of each page: the team of the path, else the last team, and the nav of that team. The old URLs with no
// team go to a URL with a team in the same shell. routes are the routes in the shell: the shell uses the team of the
// path only when the :team route has the path. An old URL shows the nav of the last team. The shared loads of the nav
// counts are of the team of the shell.
export function TeamShell({ routes }: { routes: RouteObject[] }) {
  const { pathname } = useLocation();
  const { team } = useTeamOfPath();
  const last = useLastTeam();
  const page = matchRoutes(routes, pathname)?.[0]?.route.path === ":team" ? team : null;
  return (
    <TeamContext value={page ?? last ?? MAIN_TEAM}>
      <OpenQuestionsProvider>
        <OpenSightingsProvider>
          <UnfiledExtractionsProvider>
            <OpenAsksProvider>
              <OpenWatchesProvider>
                <OpenChatsProvider>
                  <Layout />
                </OpenChatsProvider>
              </OpenWatchesProvider>
            </OpenAsksProvider>
          </UnfiledExtractionsProvider>
        </OpenSightingsProvider>
      </OpenQuestionsProvider>
    </TeamContext>
  );
}

// The routes under /:team. A team that is not in the teams after the load of GET /teams shows the not found page, but
// the page of an item shows under each valid lowercase key.
// Before the load, the web app knows only WT, so the page of another team waits for the load. After a failed first
// load, the page of another team shows the error, and shows the page after a later load that has the team. Each page
// of a team of GET /teams writes the team to the last team of the browser after a load of the teams, not before it
// and not after a failed first load.
export function TeamRoute() {
  const { team, known, unknown, pending } = useTeamOfPath();
  const { teams: rows } = useRunners();
  const teams = useTeams();
  const teamsPending = useTeamsPending();
  const { pathname, search, hash } = useLocation();
  const loaded = rows.data !== undefined;
  const asked = new URLSearchParams(search).get("team");
  useEffect(() => {
    if (asked === null && known && loaded && team) writeLastTeam(team);
  }, [asked, known, loaded, team]);
  // An old URL of a team picker (/wt/ops?team=NS): the same path and query under the team of the query, with no team in
  // the query. A team that is not in the teams after the load, or after a failed first load, drops the query only.
  if (asked !== null) {
    const to = asked.toUpperCase();
    if (!teams.includes(to) && teamsPending) return <Loading />;
    const params = new URLSearchParams(search);
    params.delete("team");
    const query = params.toString();
    const path = teams.includes(to) ? teamPath(to, pathname.replace(/^\/[^/]+/, "") || "/") : pathname;
    return <Navigate to={`${path}${query ? `?${query}` : ""}${hash}`} replace />;
  }
  if (unknown)
    return (
      <section className="page">
        <h1>{team}</h1>
        <p className="state state-error" role="alert">
          Could not load the teams: {errorText(rows.error)}
        </p>
      </section>
    );
  if (pending) return <Loading />;
  // A new team mounts the page again: its loads, its filters and its pages of rows are of the new team.
  if (team) return <Outlet key={team} />;
  return <NotFoundPage />;
}

// A path under the team of the page, with the query and the hash of the URL.
export function TeamNavigate({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${teamPath(useTeam(), to)}${search}${hash}`} replace />;
}

// An old URL of a list: the same path under the last team. / goes to the Dashboard of the last team.
export function ToLastTeam() {
  const { pathname, search, hash } = useLocation();
  const last = useLastTeam();
  if (!last) return <Loading />;
  return <Navigate to={`${teamPath(last, pathname === "/" ? "/dashboard" : pathname)}${search}${hash}`} replace />;
}

// An old URL of the settings of a team: /settings/:team and /settings/:team/versions/:number.
export function OldSettings() {
  const { team = "", number } = useParams();
  const path = number === undefined ? "/settings" : `/settings/versions/${encodeURIComponent(number)}`;
  return <Navigate to={teamPath(team.toUpperCase(), path)} replace />;
}

// An old URL of the bundles (/bundles/wt, as in the ADRs): the same page under the settings of the last team.
export function OldBundles() {
  const { pathname, search, hash } = useLocation();
  const last = useLastTeam();
  if (!last) return <Loading />;
  return <Navigate to={`${teamPath(last, `/settings${pathname}`)}${search}${hash}`} replace />;
}

// An old URL of a watch or a chat, or a link to an item from a row with no team: it loads the item and goes to its page
// under its team. When the load fails, the page under the last team shows the error. A watch ID that no watch has can
// be the ID of a chat: the watch page goes on to the chat.
export function ToItemTeam({ kind }: { kind: "watches" | "chats" }) {
  const id = useParams().id ?? "";
  return <ToItemTeamOf key={`${kind}/${id}`} kind={kind} id={id} />;
}

function ToItemTeamOf({ kind, id }: { kind: "watches" | "chats" | "issues"; id: string }) {
  const client = useClient();
  const last = useLastTeam();
  const { search, hash } = useLocation();
  const { data, error } = useLive<{ team: Team }>(() =>
    kind === "watches" ? client.watches.get(id) : kind === "chats" ? client.chats.get(id) : client.issues.get(id),
  );
  const path = `/${kind}/${encodeURIComponent(id)}${search}${hash}`;
  if (data) return <Navigate to={teamPath(data.team, path)} replace />;
  if (error && last) return <Navigate to={teamPath(last, path)} replace />;
  // The title that the URL gives, until the load ends.
  return <Loading title={kind === "watches" ? "Watch" : kind === "chats" ? "Chat" : id} />;
}

// An old URL of an issue, or a link to an issue with no row in the titles: it loads the issue and goes to its page
// under the team of its row, not the team of the prefix of its key. With no row (404) or an error, the page under the
// last team.
export function ToIssueTeam() {
  const key = useParams().key ?? "";
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <ToItemTeamOf key={`issues/${key}`} kind="issues" id={key} />;
}

// On the page of an item of another team: the same page under the team of the item.
export function ToTeamOfItem({ team, path }: { team: Team; path: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${teamPath(team, path)}${search}${hash}`} replace />;
}

// title: the title of the page of an item, from its URL. A redirect that does not know its page has no title. The
// title is in the header of the page of an item, so the heading keeps its size when the page follows.
function Loading({ title }: { title?: string }) {
  return (
    <section className="page" aria-labelledby={title === undefined ? undefined : "page-title"}>
      {title !== undefined && (
        <header className="watch-header">
          <div className="title-line">
            <h1 id="page-title">{title}</h1>
          </div>
        </header>
      )}
      <LoadStrip />
    </section>
  );
}
