import { createContext, useContext, type ReactNode } from "react";
import type { Extraction, Team } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useTeam } from "./team.tsx";
import { topicsOf } from "./topics.ts";
import { liveKey, useLive, type Live } from "./useLive.ts";

// One shared load of the unfiled extractions of the team of the context (Extraction.team), for the count in the nav.
const UnfiledExtractionsContext = createContext<Live<Extraction[]> | null>(null);

export function UnfiledExtractionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const team = useTeam();
  // No limit: the api gives all the unfiled rows in one page.
  const live = useLive(
    async () => (await client.extractions.list({ status: ["unfiled"], team })).items,
    topicsOf("allExtractions"),
    liveKey("unfiledExtractions", team),
  );
  return <UnfiledExtractionsContext value={live}>{children}</UnfiledExtractionsContext>;
}

export function useUnfiledExtractions(): Live<Extraction[]> {
  const live = useContext(UnfiledExtractionsContext);
  if (!live) throw new Error("useUnfiledExtractions needs an UnfiledExtractionsProvider");
  return live;
}

// The unfiled list of the team after a change of one extraction. A filed, dropped or fixing extraction leaves it, and
// so does an extraction of another team. An extraction of the team back to unfiled goes in again. Newest first, as in
// the api.
export function withChange(list: Extraction[], changed: Extraction, team: Team): Extraction[] {
  const rest = list.filter((e) => e.id !== changed.id);
  if (changed.status !== "unfiled" || changed.team !== team) return rest;
  return [...rest, changed].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}
