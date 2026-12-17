import { createContext, useContext, type ReactNode } from "react";
import type { ChatListItem } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useTeam } from "./team.tsx";
import { topicsOf } from "./topics.ts";
import { liveKey, useLive, type Live } from "./useLive.ts";

// One shared load of the open chats of the team of the context.
const OpenChatsContext = createContext<Live<ChatListItem[]> | null>(null);

export function OpenChatsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const team = useTeam();
  const live = useLive(() => client.chats.list({ closed: false, team }), topicsOf("chats"), liveKey("openChats", team));
  return <OpenChatsContext value={live}>{children}</OpenChatsContext>;
}

export function useOpenChats(): Live<ChatListItem[]> {
  const live = useContext(OpenChatsContext);
  if (!live) throw new Error("useOpenChats needs an OpenChatsProvider");
  return live;
}
