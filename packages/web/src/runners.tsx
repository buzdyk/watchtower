import { createContext, useContext, type ReactNode } from "react";
import type { OpenPrs, RunnerReport, RunnerState, TeamRow } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { leaseOver } from "./runnerWarnings.ts";
import { liveKey, useLive, useNow, type Live } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// The team of the watchtower devcontainer (ADR 0033). It has the api, the releases and the ops actions other than
// runner. The web app always lists it, also before its first runner report.
export const MAIN_TEAM = "WT";

type Health = { ok: true; contract?: string };

export type Runners = {
  // The runner of each team that has a runner report, in the order of GET /runners.
  live: Live<RunnerState[]>;
  // The rows of GET /teams: the teams of the web app (ADR 0033), also a team with no runner report.
  teams: Live<TeamRow[]>;
  // The contract version of the api. Undefined before the load, after a failed load, and from an api that does not
  // send it.
  contract: string | undefined;
};

// One shared load of the runners, of the teams and of the contract of the api.
const RunnersContext = createContext<Runners | null>(null);

export function RunnersProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  // No key: the pages judge the lease and the usage limit of a runner by the time now, and a saved list can be old
  // before the load ends.
  const live = useLive(() => client.runners.list(), topicsOf("runner"));
  const teams = useLive(() => client.teams.list(), topicsOf("teams"), liveKey("teams"));
  // No table holds the contract: it changes when the api starts again, and the stream is then ready again.
  const health = useLive<Health>(() => client.health(), [], liveKey("health"));
  return <RunnersContext value={{ live, teams, contract: health.data?.contract }}>{children}</RunnersContext>;
}

export function useRunners(): Runners {
  const runners = useContext(RunnersContext);
  if (!runners) throw new Error("useRunners needs a RunnersProvider");
  return runners;
}

// The report of each runner that holds the lease, from a load with no error: a released lease keeps the last report,
// and a failed load keeps an old list. Empty before the load, and outside a RunnersProvider.
export function useLiveReports(): { team: string; report: RunnerReport }[] {
  const live = useContext(RunnersContext)?.live;
  const now = useNow();
  if (!live?.data || live.error !== undefined) return [];
  return live.data.flatMap((r) => (r.report && !leaseOver(r, now) ? [{ team: r.team, report: r.report }] : []));
}

// The open PRs and the limit of each team, from the live report of its runner (max_open_prs). See useLiveReports.
export function useOpenPrs(): { team: string; open: OpenPrs }[] {
  return useLiveReports().flatMap(({ team, report }) => (report.openPrs ? [{ team, open: report.openPrs }] : []));
}

// The teams of a list, in its order: the rows of GET /teams, or the runners of GET /runners. WT is always one of them:
// first when the list does not have it.
export const teamsOf = (list: { team: string }[] | undefined): string[] => {
  const teams = (list ?? []).map((r) => r.team);
  return teams.includes(MAIN_TEAM) ? teams : [MAIN_TEAM, ...teams];
};

// The teams with WT first, for a picker that picks WT by default.
export const pickerTeams = (teams: string[]): string[] => [MAIN_TEAM, ...teams.filter((t) => t !== MAIN_TEAM)];

// The teams of the web app: the rows of GET /teams.
export function useTeams(): string[] {
  return teamsOf(useRunners().teams.data);
}

// True before the first load of GET /teams ends: then the web app knows only WT, and a page of another team waits.
export function useTeamsPending(): boolean {
  const { teams } = useRunners();
  return !teams.data && teams.error === undefined;
}

// True after a failed first load of GET /teams: then the web app knows only WT, and a list of the teams tells why.
export function useTeamsFailed(): boolean {
  const { teams } = useRunners();
  return !teams.data && teams.error !== undefined;
}

// The teams with a runner report, from GET /runners: the teams that a file of an extraction takes (requireRunnerTeam).
export function useRunnerTeams(): string[] {
  return teamsOf(useRunners().live.data);
}

// True after a failed first load of GET /runners.
export function useRunnerTeamsFailed(): boolean {
  const { live } = useRunners();
  return !live.data && live.error !== undefined;
}
