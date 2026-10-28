import { createContext, useContext, type ReactNode } from "react";
import type { Sighting } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useLive, type Live } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// One shared load of the open sightings, so a decision takes the sighting out of the list and its count at once.
const OpenSightingsContext = createContext<Live<Sighting[]> | null>(null);

export function OpenSightingsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const live = useLive(() => client.sightings.list({ status: "open" }), topicsOf("sightings"));
  return <OpenSightingsContext value={live}>{children}</OpenSightingsContext>;
}

export function useOpenSightings(): Live<Sighting[]> {
  const live = useContext(OpenSightingsContext);
  if (!live) throw new Error("useOpenSightings needs an OpenSightingsProvider");
  return live;
}
