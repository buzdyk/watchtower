import type { ReactNode } from "react";
import { useParams } from "react-router";
import { IssueKey, type Question, type Run, type Session } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { issueUrl } from "../components/IssueLink.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { Agent } from "./AgentsPage.tsx";
import { Decision, newestFirst } from "./DecisionsPage.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunsPage.tsx";

// The key resets the page state, so a move to another issue does not show the data of the last one.
export function IssueRoute() {
  const { key = "" } = useParams();
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <IssuePage key={key} issue={key} />;
}

type IssueData = { open: Question[]; answered: Question[]; sessions: Session[]; runs: Run[] };

export function IssuePage({ issue }: { issue: string }) {
  const client = useClient();
  const inbox = useOpenQuestions();
  const state = usePolling(async (): Promise<IssueData> => {
    const [open, answered, sessions, runs] = await Promise.all([
      client.questions.list({ status: "open", issue }),
      client.questions.list({ status: "answered", issue }),
      client.sessions.list({ issue }),
      client.runs.list({ issue }),
    ]);
    return { open, answered: newestFirst(answered), sessions, runs };
  }, REFRESH_MS);
  const { data, error, loading } = state;

  // The answered question moves to the answered list now, before the next poll.
  const move = (answered: Question) => {
    state.update((d) => ({
      ...d,
      open: d.open.filter((q) => q.id !== answered.id),
      answered: newestFirst([answered, ...d.answered.filter((q) => q.id !== answered.id)]),
    }));
    inbox.update((list) => list.filter((q) => q.id !== answered.id));
  };

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">{issue}</h1>
      <p className="page-links">
        <a href={issueUrl(issue)} target="_blank" rel="noreferrer">
          Open in Linear
        </a>
      </p>
      {loading && <p className="state" role="status">Loading…</p>}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data && (
        <>
          <Part title="Open questions" items={data.open} empty="No open questions on this issue.">
            {(q) => <QuestionCard question={q} onAnswered={move} headingLevel={3} />}
          </Part>
          <Part title="Answered questions" items={data.answered} empty="No answered questions on this issue.">
            {(q) => <Decision question={q} headingLevel={3} />}
          </Part>
          <Part title="Sessions" items={data.sessions} empty="No sessions on this issue.">
            {(s) => <Agent session={s} />}
          </Part>
          <Part title="Runs" items={data.runs} empty="No runs on this issue.">
            {(r) => <RunCard run={r} />}
          </Part>
        </>
      )}
    </section>
  );
}

type PartProps<T extends { id: string }> = {
  title: string;
  items: T[];
  empty: string;
  children: (item: T) => ReactNode;
};

function Part<T extends { id: string }>({ title, items, empty, children }: PartProps<T>) {
  return (
    <section className="page-part" aria-label={title}>
      <h2>{title}</h2>
      {items.length === 0 ? (
        <p className="state">{empty}</p>
      ) : (
        <ul className="stack">
          {items.map((item) => (
            <li key={item.id}>{children(item)}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
