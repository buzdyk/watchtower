import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { Question, Run } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { QuestionCard } from "./QuestionCard.tsx";

// One thing that happened in a run. The inbox builds them from the runs and the questions.
type Event = {
  key: string;
  at: string;
  issue: string;
  text: string;
  // Open questions need the user. They go first.
  open: boolean;
  runId: string | null;
  prUrl: string | null;
  // An open question without a run has no chat. The user answers it here.
  question: Question | null;
};

type Feed = { runs: Run[]; questions: Question[] };

export function InboxPage() {
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const state = usePolling(async (): Promise<Feed> => {
    const [runs, questions] = await Promise.all([client.runs.list(), client.questions.list()]);
    return { runs, questions };
  }, REFRESH_MS);
  // The event of the question that the user answered last. Its card gets the focus.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const answered = (q: Question) => {
    state.update((feed) => ({ ...feed, questions: feed.questions.map((o) => (o.id === q.id ? q : o)) }));
    openQuestions.update((list) => list.filter((o) => o.id !== q.id));
    setFocusKey(`${q.id}-asked`);
  };
  const events = { ...state, data: state.data && toEvents(state.data.runs, state.data.questions), update: () => {} };
  return (
    <PageBody title="Inbox" state={events} empty="Nothing happened yet.">
      {(list) => (
        <ul className="stack">
          {list.map((e) => (
            <li key={e.key}>
              <EventCard event={e} focus={e.key === focusKey} onAnswered={answered} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

type EventProps = { event: Event; focus: boolean; onAnswered: (answered: Question) => void };

function EventCard({ event, focus, onAnswered }: EventProps) {
  const ref = useRef<HTMLElement>(null);
  // The form goes away with the answer. The focus goes to the card, not to the body.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <article ref={ref} className="card event" aria-label={`${event.issue} ${event.text}`} tabIndex={-1}>
      <p className="card-meta">
        {/* The question card shows the issue of an inline question. */}
        {!event.question && <IssueLink issue={event.issue} />}
        <time dateTime={event.at}>{formatDate(event.at)}</time>
        {event.open && <span className="badge badge-waiting">needs answer</span>}
      </p>
      {event.question ? (
        // The question card shows the question. The summary does not show it a second time.
        <QuestionCard question={event.question} onAnswered={onAnswered} />
      ) : (
        <p className="summary">{event.text}</p>
      )}
      {(event.runId || event.prUrl) && (
        <p className="run-links">
          {event.runId && (
            <Link to={`/runs/${encodeURIComponent(event.runId)}`}>{event.open ? "Answer in the chat" : "Chat"}</Link>
          )}
          {event.prUrl && (
            <a href={event.prUrl} target="_blank" rel="noreferrer">
              Pull request
            </a>
          )}
        </p>
      )}
    </article>
  );
}

export function toEvents(runs: Run[], questions: Question[]): Event[] {
  const runFor = new Map(runs.flatMap((r) => (r.sessionId ? [[r.sessionId, r.id] as const] : [])));
  const events: Event[] = [];
  for (const r of runs) {
    const base = { issue: r.issue, open: false, runId: r.id, prUrl: null, question: null };
    if (r.claimedAt) events.push({ ...base, key: `${r.id}-started`, at: r.claimedAt, text: "Run started." });
    if (r.status === "done") {
      events.push({ ...base, key: `${r.id}-done`, at: r.updatedAt, text: "Run done.", prUrl: r.prUrl });
    } else if (r.status === "failed") {
      const text = r.error ? `Run failed: ${r.error}` : "Run failed.";
      events.push({ ...base, key: `${r.id}-failed`, at: r.updatedAt, text, prUrl: r.prUrl });
    } else if (r.prUrl) {
      events.push({ ...base, key: `${r.id}-pr`, at: r.updatedAt, text: "Pull request opened.", prUrl: r.prUrl });
    }
  }
  for (const q of questions) {
    const base = { issue: q.issue, runId: (q.sessionId && runFor.get(q.sessionId)) || null, prUrl: null, question: null };
    if (q.answer?.answeredBy === "agent") {
      events.push({ ...base, key: `${q.id}-decided`, at: q.answer.answeredAt, open: false, text: `Agent decided: ${q.question}` });
      continue;
    }
    const open = q.status === "open";
    const question = open && !base.runId ? q : null;
    events.push({ ...base, key: `${q.id}-asked`, at: q.createdAt, open, question, text: `Agent asks: ${q.question}` });
    if (q.answer) {
      events.push({ ...base, key: `${q.id}-answered`, at: q.answer.answeredAt, open: false, text: `Answered: ${q.question}` });
    }
  }
  return events.toSorted((a, b) => Number(b.open) - Number(a.open) || b.at.localeCompare(a.at));
}
