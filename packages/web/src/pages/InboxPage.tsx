import { Link } from "react-router";
import type { Question, Run } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";

// One thing that happened in a run. The inbox builds them from the runs and the questions.
type Event = {
  key: string;
  at: string;
  issue: string | null;
  text: string;
  // Open questions need the user. They go first.
  open: boolean;
  // The watch of the run. The chat of the run is on the watch page.
  watchId: string | null;
  prUrl: string | null;
};

type Feed = { runs: Run[]; questions: Question[] };

export function InboxPage() {
  const client = useClient();
  const state = usePolling(async (): Promise<Feed> => {
    const [runs, questions] = await Promise.all([client.runs.list(), client.questions.list()]);
    return { runs, questions };
  }, REFRESH_MS);
  const events = { ...state, data: state.data && toEvents(state.data.runs, state.data.questions), update: () => {} };
  return (
    <PageBody title="Inbox" state={events} empty="Nothing happened yet.">
      {(list) => (
        <ul className="stack">
          {list.map((e) => (
            <li key={e.key}>
              <EventCard event={e} />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

function EventCard({ event }: { event: Event }) {
  return (
    <article className="card event" aria-label={`${event.issue ?? "No issue"} ${event.text}`}>
      <p className="card-meta">
        <IssueLink issue={event.issue} />
        <time dateTime={event.at}>{formatDate(event.at)}</time>
        {event.open && <span className="badge badge-waiting">needs answer</span>}
      </p>
      <p className="summary">{event.text}</p>
      <p className="run-links">
        {/* A question without a run has no chat. The user answers it on the issue page. */}
        {event.watchId ? (
          <Link to={`/watches/${encodeURIComponent(event.watchId)}`}>
            {event.open ? "Answer in the chat" : "Open chat"}
          </Link>
        ) : (
          event.issue && (
            <Link to={`/issues/${encodeURIComponent(event.issue)}`}>
              {event.open ? "Answer on the issue page" : "Open issue page"}
            </Link>
          )
        )}
        {event.prUrl && (
          <a href={event.prUrl} target="_blank" rel="noreferrer">
            Pull request
          </a>
        )}
      </p>
    </article>
  );
}

export function toEvents(runs: Run[], questions: Question[]): Event[] {
  const watchFor = new Map(runs.flatMap((r) => (r.sessionId ? [[r.sessionId, r.watchId] as const] : [])));
  const events: Event[] = [];
  for (const r of runs) {
    const base = { issue: r.issue, open: false, watchId: r.watchId, prUrl: null };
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
    const base = { issue: q.issue, watchId: (q.sessionId && watchFor.get(q.sessionId)) || null, prUrl: null };
    if (q.answer?.answeredBy === "agent") {
      events.push({ ...base, key: `${q.id}-decided`, at: q.answer.answeredAt, open: false, text: `Agent decided: ${q.question}` });
      continue;
    }
    const open = q.status === "open";
    events.push({ ...base, key: `${q.id}-asked`, at: q.createdAt, open, text: `Agent asks: ${q.question}` });
    if (q.answer) {
      events.push({ ...base, key: `${q.id}-answered`, at: q.answer.answeredAt, open: false, text: `Answered: ${q.question}` });
    }
  }
  return events.toSorted((a, b) => Number(b.open) - Number(a.open) || b.at.localeCompare(a.at));
}
