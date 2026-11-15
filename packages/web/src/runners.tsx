import { createContext, useContext, type ReactNode } from "react";
import type { RunnerState } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useLive, type Live } from "./useLive.ts";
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

// The runners of the last load. Empty before the load, and outside a RunnersProvider.
export function useRunnerStates(): RunnerState[] {
  return useContext(RunnersContext)?.live.data ?? [];
}

// The runner of the team, or undefined before the load, outside a RunnersProvider, or for a team with no runner report.
export function useRunnerOf(team: string): RunnerState | undefined {
  return useRunnerStates().find((r) => r.team === team);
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
