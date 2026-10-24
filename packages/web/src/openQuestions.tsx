import { createContext, useContext, type ReactNode } from "react";
import type { Question } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { REFRESH_MS, usePolling, type Polled } from "./usePolling.ts";

// The nav count reads one shared poll of the open questions. An answer removes its question from the poll.
const OpenQuestionsContext = createContext<Polled<Question[]> | null>(null);

export function OpenQuestionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const polled = usePolling(() => client.questions.list({ status: "open" }), REFRESH_MS);
  return <OpenQuestionsContext value={polled}>{children}</OpenQuestionsContext>;
}

export function useOpenQuestions(): Polled<Question[]> {
  const polled = useContext(OpenQuestionsContext);
  if (!polled) throw new Error("useOpenQuestions needs an OpenQuestionsProvider");
  return polled;
}
