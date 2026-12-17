import { createContext, useContext, type ReactNode } from "react";
import type { InProgressWatch } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useTeam } from "./team.tsx";
import { topicsOf } from "./topics.ts";
import { liveKey, useLive, type Live } from "./useLive.ts";

// One shared load of the watches of the team of the context that are not done, so a bulk action changes a stage page and the counts at once.
const OpenWatchesContext = createContext<Live<InProgressWatch[]> | null>(null);

export function OpenWatchesProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const team = useTeam();
  const live = useLive(() => client.inProgress.list({ team }), topicsOf("inProgress"), liveKey("openWatches", team));
  return <OpenWatchesContext value={live}>{children}</OpenWatchesContext>;
}

export function useOpenWatches(): Live<InProgressWatch[]> {
  const live = useContext(OpenWatchesContext);
  if (!live) throw new Error("useOpenWatches needs an OpenWatchesProvider");
  return live;
}
