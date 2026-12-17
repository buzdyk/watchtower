import { createContext, useContext, type ReactNode } from "react";
import type { Question } from "@watchtower/contract";
import { useClient } from "./client.tsx";
import { useTeam } from "./team.tsx";
import { liveKey, useLive, type Live } from "./useLive.ts";
import { topicsOf } from "./topics.ts";

// One shared load of the questions of the team of the context that wait (Question.waits): the open question of a stopped run or a done watch
// does not count.
const OpenQuestionsContext = createContext<Live<Question[]> | null>(null);

export function OpenQuestionsProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const team = useTeam();
  const live = useLive(() => client.questions.list({ waits: true, team }), topicsOf("questions"), liveKey("openQuestions", team));
  return <OpenQuestionsContext value={live}>{children}</OpenQuestionsContext>;
}

export function useOpenQuestions(): Live<Question[]> {
  const live = useContext(OpenQuestionsContext);
  if (!live) throw new Error("useOpenQuestions needs an OpenQuestionsProvider");
  return live;
}
