import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { IssueTitle, Team } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { issuePath } from "./team.tsx";
import { liveKey, useLive } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// One shared load of the titles and the teams of the synced issues, so each card can show the title next to the issue
// key, and each link to an issue goes under the team of its row.
const IssueTitlesContext = createContext<ReadonlyMap<string, IssueTitle> | null>(null);

export function IssueTitlesProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const { data } = useLive(() => client.issues.titles(), topicsOf("issueTitles"), liveKey("issueTitles"));
  const titles = useMemo(() => new Map((data ?? []).map((i) => [i.key, i])), [data]);
  return <IssueTitlesContext value={titles}>{children}</IssueTitlesContext>;
}

// The title of the issue. Undefined until a load of the list succeeds, or when the store has no row
// for the key.
export function useIssueTitle(key: string): string | undefined {
  const titles = useContext(IssueTitlesContext);
  if (!titles) throw new Error("useIssueTitle needs an IssueTitlesProvider");
  return titles.get(key)?.title;
}

// The title of the issue, as useIssueTitle gives it. Out of an IssueTitlesProvider, undefined.
export function useListedIssueTitle(key: string): string | undefined {
  return useContext(IssueTitlesContext)?.get(key)?.title;
}

// The team of the row of the issue: not the prefix of the key, as an issue can move to another team with its key.
// Undefined until a load of the list succeeds, or when the store has no row for the key. Out of an IssueTitlesProvider
// too: a link then takes the path with no team, whose route loads the issue.
export function useIssueTeam(key: string): Team | undefined {
  return useContext(IssueTitlesContext)?.get(key)?.team;
}

// The page of the issue under the team of its row: team when the caller has the row, else the team of the titles. With
// no row, the path with no team: its route loads the issue.
export function useIssuePath(key: string, team?: Team): string {
  const titled = useIssueTeam(key);
  return issuePath(key, team ?? titled);
}
