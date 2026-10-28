import { createContext, useContext, type ReactNode } from "react";
import type { Question } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useLive, type Live } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// One shared load of the open questions.
const OpenQuestionsContext = createContext<Live<Question[]> | null>(null);

export function OpenQuestionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const live = useLive(() => client.questions.list({ status: "open" }), topicsOf("questions"));
  return <OpenQuestionsContext value={live}>{children}</OpenQuestionsContext>;
}

export function useOpenQuestions(): Live<Question[]> {
  const live = useContext(OpenQuestionsContext);
  if (!live) throw new Error("useOpenQuestions needs an OpenQuestionsProvider");
  return live;
}
