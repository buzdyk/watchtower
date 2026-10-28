import { createContext, useContext, type ReactNode } from "react";
import type { Extraction } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { REFRESH_MS, usePolling, type Polled } from "./usePolling.ts";

// One shared poll of the unfiled extractions of all the watches, for the count in the nav.
const UnfiledExtractionsContext = createContext<Polled<Extraction[]> | null>(null);

export function UnfiledExtractionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const polled = usePolling(() => client.extractions.list({ status: "unfiled" }), REFRESH_MS);
  return <UnfiledExtractionsContext value={polled}>{children}</UnfiledExtractionsContext>;
}

export function useUnfiledExtractions(): Polled<Extraction[]> {
  const polled = useContext(UnfiledExtractionsContext);
  if (!polled) throw new Error("useUnfiledExtractions needs an UnfiledExtractionsProvider");
  return polled;
}

// The unfiled list after a change of one extraction. A filed, dropped or fixing extraction leaves it. An
// extraction back to unfiled goes in again. Newest first, as in the api.
export function withChange(list: Extraction[], changed: Extraction): Extraction[] {
  const rest = list.filter((e) => e.id !== changed.id);
  if (changed.status !== "unfiled") return rest;
  return [...rest, changed].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}
