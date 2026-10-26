import { createContext, useContext, useState, type ReactNode } from "react";

type Draft = { prompt: string; setPrompt: (prompt: string) => void };

// The prompt of the Start watch popup. It stays when the popup or the mobile menu closes, until the page closes.
// The side menu and the mobile menu share it.
const StartDraftContext = createContext<Draft | null>(null);

export function StartDraftProvider({ children }: { children: ReactNode }) {
  const [prompt, setPrompt] = useState("");
  return <StartDraftContext value={{ prompt, setPrompt }}>{children}</StartDraftContext>;
}

export function useStartDraft(): Draft {
  const draft = useContext(StartDraftContext);
  if (!draft) throw new Error("useStartDraft needs a StartDraftProvider");
  return draft;
}
