import { createContext, useContext, type ReactNode } from "react";
import type { Sighting } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { REFRESH_MS, usePolling, type Polled } from "./usePolling.ts";

// One shared poll of the open sightings, so a decision takes the sighting out of the list and its count at once.
const OpenSightingsContext = createContext<Polled<Sighting[]> | null>(null);

export function OpenSightingsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const polled = usePolling(() => client.sightings.list({ status: "open" }), REFRESH_MS);
  return <OpenSightingsContext value={polled}>{children}</OpenSightingsContext>;
}

export function useOpenSightings(): Polled<Sighting[]> {
  const polled = useContext(OpenSightingsContext);
  if (!polled) throw new Error("useOpenSightings needs an OpenSightingsProvider");
  return polled;
}
