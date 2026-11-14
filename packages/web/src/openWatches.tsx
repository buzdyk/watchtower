import { createContext, useContext, type ReactNode } from "react";
import type { InProgressWatch } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { topicsOf } from "./topics.ts";
import { useLive, type Live } from "./useLive.ts";

// One shared load of the watches that are not done, for the counts of the stages in the nav.
const OpenWatchesContext = createContext<Live<InProgressWatch[]> | null>(null);

export function OpenWatchesProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const live = useLive(() => client.inProgress.list(), topicsOf("inProgress"));
  return <OpenWatchesContext value={live}>{children}</OpenWatchesContext>;
}

export function useOpenWatches(): Live<InProgressWatch[]> {
  const live = useContext(OpenWatchesContext);
  if (!live) throw new Error("useOpenWatches needs an OpenWatchesProvider");
  return live;
}
