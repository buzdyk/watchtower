import { createContext, useContext, type ReactNode } from "react";
import type { OpenPrs, RunnerReport, RunnerState } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { leaseOver } from "./runnerWarnings.ts";
import { useLive, useNow, type Live } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// The team of the watchtower devcontainer (ADR 0033). It has the api, the releases and the ops actions other than
// runner. The web app always lists it, also before its first runner report.
export const MAIN_TEAM = "WT";

type Health = { ok: true; contract?: string };

export type Runners = {
  // The runner of each team that has a runner report, in the order of GET /runners.
  live: Live<RunnerState[]>;
  // The contract version of the api. Undefined before the load, after a failed load, and from an api that does not
  // send it.
  contract: string | undefined;
};

// One shared load of the runners and of the contract of the api.
const RunnersContext = createContext<Runners | null>(null);

export function RunnersProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const live = useLive(() => client.runners.list(), topicsOf("runner"));
  // No table holds the contract: it changes when the api starts again, and the stream is then ready again.
  const health = useLive<Health>(() => client.health(), []);
  return <RunnersContext value={{ live, contract: health.data?.contract }}>{children}</RunnersContext>;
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

// The teams of the web app: the teams of GET /runners, in its order. WT is always one of them: first when the list
// does not have it.
export const teamsOf = (list: RunnerState[] | undefined): string[] => {
  const teams = (list ?? []).map((r) => r.team);
  return teams.includes(MAIN_TEAM) ? teams : [MAIN_TEAM, ...teams];
};

// The teams with WT first, for a picker that picks WT by default.
export const pickerTeams = (teams: string[]): string[] => [MAIN_TEAM, ...teams.filter((t) => t !== MAIN_TEAM)];

export function useTeams(): string[] {
  return teamsOf(useRunners().live.data);
}

// True after a failed first load of GET /runners: then the web app knows only WT, and a list of the teams tells why.
export function useTeamsFailed(): boolean {
  const { live } = useRunners();
  return !live.data && live.error !== undefined;
}

// The team of an issue: the prefix of its key.
export const teamOfIssue = (issue: string) => issue.slice(0, issue.lastIndexOf("-"));
