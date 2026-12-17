import { createContext, useContext, type ReactNode } from "react";
import type { Ask } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useTeam } from "./team.tsx";
import { topicsOf } from "./topics.ts";
import { liveKey, useLive, type Live } from "./useLive.ts";

// One shared load of the open asks of the team of the context.
const OpenAsksContext = createContext<Live<Ask[]> | null>(null);

export function OpenAsksProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const team = useTeam();
  const live = useLive(() => client.asks.list({ status: "open", team }), topicsOf("asks"), liveKey("openAsks", team));
  return <OpenAsksContext value={live}>{children}</OpenAsksContext>;
}

export function useOpenAsks(): Live<Ask[]> {
  const live = useContext(OpenAsksContext);
  if (!live) throw new Error("useOpenAsks needs an OpenAsksProvider");
  return live;
}

// The open list after a change of one ask: a done or dismissed ask leaves it.
export function withAskChange(list: Ask[], changed: Ask): Ask[] {
  return changed.status === "open" ? list.map((a) => (a.id === changed.id ? changed : a)) : list.filter((a) => a.id !== changed.id);
}

export const openCount = (list: Ask[]) => list.filter((a) => a.status === "open").length;
