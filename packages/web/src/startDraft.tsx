import { createContext, useContext, useState, type ReactNode } from "react";

type Draft = {
  prompt: string;
  setPrompt: (prompt: string) => void;
  sending: boolean;
  setSending: (sending: boolean) => void;
  error: string | null;
  setError: (error: string | null) => void;
};

// The prompt of the Start watch popup. It stays when the popup closes or the user goes to another page, until the
// browser page closes.
// "sending" is true while the API starts the watch, so that a popup that opens again cannot send the prompt again.
// "error" is the error of the API when a start fails. A popup that opens again shows it, also when the start failed after a close.
const StartDraftContext = createContext<Draft | null>(null);

export function StartDraftProvider({ children }: { children: ReactNode }) {
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <StartDraftContext value={{ prompt, setPrompt, sending, setSending, error, setError }}>
      {children}
    </StartDraftContext>
  );
}

export function useStartDraft(): Draft {
  const draft = useContext(StartDraftContext);
  if (!draft) throw new Error("useStartDraft needs a StartDraftProvider");
  return draft;
}
