import type { Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { usePolling } from "../usePolling.ts";

export function DecisionsPage() {
  const client = useClient();
  const state = usePolling(async () => newestFirst(await client.questions.list({ status: "answered" })));
  return (
    <PageBody title="Decisions" state={state} empty="No decisions yet.">
      {(questions) => (
        <ul className="stack">
          {questions.map((q) => (
            <li key={q.id}>
              <Decision question={q} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

export function Decision({ question }: { question: Question }) {
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  return (
    <article className="card" aria-label={question.question}>
      <p className="card-meta">
        <IssueLink issue={question.issue} />
        {answer && (
          <time dateTime={answer.answeredAt}>{formatDate(answer.answeredAt)}</time>
        )}
        {answer?.answeredBy === "agent" && <span>Decided by the agent</span>}
      </p>
      <h2 className="card-title">{question.question}</h2>
      <dl className="facts">
        <dt>Decision</dt>
        <dd>{option?.label ?? answer?.text ?? "No answer recorded"}</dd>
        {option && answer?.text && (
          <>
            <dt>Note</dt>
            <dd>{answer.text}</dd>
          </>
        )}
        {question.adr && (
          <>
            <dt>ADR</dt>
            <dd>{question.adr}</dd>
          </>
        )}
      </dl>
    </article>
  );
}

export function newestFirst(questions: Question[]): Question[] {
  const at = (q: Question) => q.answer?.answeredAt ?? q.createdAt;
  return questions.toSorted((a, b) => at(b).localeCompare(at(a)));
}
