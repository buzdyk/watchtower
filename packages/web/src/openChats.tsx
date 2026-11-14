import { createContext, useContext, type ReactNode } from "react";
import type { ChatListItem } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { topicsOf } from "./topics.ts";
import { useLive, type Live } from "./useLive.ts";

// One shared load of the open chats (ADR 0038), for the count of Chats in the nav.
const OpenChatsContext = createContext<Live<ChatListItem[]> | null>(null);

export function OpenChatsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const live = useLive(() => client.chats.list({ closed: false }), topicsOf("chats"));
  return <OpenChatsContext value={live}>{children}</OpenChatsContext>;
}

export function useOpenChats(): Live<ChatListItem[]> {
  const live = useContext(OpenChatsContext);
  if (!live) throw new Error("useOpenChats needs an OpenChatsProvider");
  return live;
}
