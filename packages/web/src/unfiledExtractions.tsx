import { createContext, useContext, type ReactNode } from "react";
import type { Extraction } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { topicsOf } from "./topics.ts";
import { useLive, type Live } from "./useLive.ts";

// One shared load of the unfiled extractions of all the watches, for the count in the nav.
const UnfiledExtractionsContext = createContext<Live<Extraction[]> | null>(null);

export function UnfiledExtractionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  // No limit: the api gives all the unfiled rows in one page.
  const live = useLive(async () => (await client.extractions.list({ status: ["unfiled"] })).items, topicsOf("allExtractions"));
  return <UnfiledExtractionsContext value={live}>{children}</UnfiledExtractionsContext>;
}

export function useUnfiledExtractions(): Live<Extraction[]> {
  const live = useContext(UnfiledExtractionsContext);
  if (!live) throw new Error("useUnfiledExtractions needs an UnfiledExtractionsProvider");
  return live;
}

// The unfiled list after a change of one extraction. A filed, dropped or fixing extraction leaves it. An
// extraction back to unfiled goes in again. Newest first, as in the api.
export function withChange(list: Extraction[], changed: Extraction): Extraction[] {
  const rest = list.filter((e) => e.id !== changed.id);
  if (changed.status !== "unfiled") return rest;
  return [...rest, changed].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}
