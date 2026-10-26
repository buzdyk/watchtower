import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useClient } from "./client.tsx";
import { REFRESH_MS, usePolling } from "./usePolling.ts";

// One shared poll of the synced issues, so each card can show the title next to the issue key.
const IssueTitlesContext = createContext<ReadonlyMap<string, string> | null>(null);

export function IssueTitlesProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const { data } = usePolling(() => client.issues.list(), REFRESH_MS);
  const titles = useMemo(() => new Map((data ?? []).map((i) => [i.key, i.title])), [data]);
  return <IssueTitlesContext value={titles}>{children}</IssueTitlesContext>;
}

// The title of the issue. Undefined until a load of the list succeeds, or when the store has no row
// for the key.
export function useIssueTitle(key: string): string | undefined {
  const titles = useContext(IssueTitlesContext);
  if (!titles) throw new Error("useIssueTitle needs an IssueTitlesProvider");
  return titles.get(key);
}
