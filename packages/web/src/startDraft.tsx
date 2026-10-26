import { createContext, useContext, useState, type ReactNode } from "react";

type Draft = {
  prompt: string;
  setPrompt: (prompt: string) => void;
  sending: boolean;
  setSending: (sending: boolean) => void;
};

// The prompt of the Start watch popup. It stays when the popup or the mobile menu closes, until the page closes.
// "sending" is true while the API starts the watch, so that a popup that opens again cannot send the prompt again.
const StartDraftContext = createContext<Draft | null>(null);

export function StartDraftProvider({ children }: { children: ReactNode }) {
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  return <StartDraftContext value={{ prompt, setPrompt, sending, setSending }}>{children}</StartDraftContext>;
}

export function useStartDraft(): Draft {
  const draft = useContext(StartDraftContext);
  if (!draft) throw new Error("useStartDraft needs a StartDraftProvider");
  return draft;
}
