import { useOpenQuestions } from "../openQuestions.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { QuestionCard } from "./QuestionCard.tsx";

export function InboxPage() {
  const state = useOpenQuestions();
  const remove = (id: string) => state.update((list) => list.filter((q) => q.id !== id));
  return (
    <PageBody title="Inbox" state={state} empty="No open questions. Agents are not waiting on you.">
      {(questions) => (
        <ul className="stack">
          {questions.map((q) => (
            <li key={q.id}>
              <QuestionCard question={q} onAnswered={() => remove(q.id)} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}
