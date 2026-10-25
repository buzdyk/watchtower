import { useId, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiRequestError, IssueKey, type Question, type Run, type Session, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { issueUrl } from "../components/IssueLink.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { Agent } from "./Agent.tsx";
import { Decision, newestFirst } from "./Decision.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunCard.tsx";

// The key resets the page state, so a move to another issue does not show the data of the last one.
export function IssueRoute() {
  const { key = "" } = useParams();
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <IssuePage key={key} issue={key} />;
}

type IssueData = { open: Question[]; answered: Question[]; sessions: Session[]; runs: Run[]; watches: Watch[] };

export function IssuePage({ issue }: { issue: string }) {
  const client = useClient();
  const inbox = useOpenQuestions();
  const state = usePolling(async (): Promise<IssueData> => {
    const [open, answered, sessions, runs, watches] = await Promise.all([
      client.questions.list({ status: "open", issue }),
      client.questions.list({ status: "answered", issue }),
      client.sessions.list({ issue }),
      client.runs.list({ issue }),
      client.watches.list({ issue }),
    ]);
    return { open, answered: newestFirst(answered), sessions, runs, watches };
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
      <StartDevRun issue={issue} />
      {loading && <p className="state" role="status">Loading…</p>}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data && (
        <>
          <Part title="Watches" items={data.watches} empty="No watches on this issue.">
            {(w) => <WatchItem watch={w} />}
          </Part>
          <Part title="Open questions" items={data.open} empty="No open questions on this issue.">
            {(q) => <QuestionCard question={q} onAnswered={move} headingLevel={3} />}
          </Part>
          <Part title="Answered questions" items={data.answered} empty="No answered questions on this issue.">
            {(q) => <Decision question={q} headingLevel={3} />}
          </Part>
          <Part title="Runs" items={toRunItems(data)} empty="No runs on this issue.">
            {(item) =>
              item.kind === "run" ? <RunCard run={item.run} session={item.session} /> : <Agent session={item.session} />
            }
          </Part>
        </>
      )}
    </section>
  );
}

// A run with its session, or a session that no run of the issue has, for example a review session.
type RunItem = { id: string; kind: "run"; run: Run; session: Session | null } | { id: string; kind: "session"; session: Session };

// The runs, newest first, and then the sessions without a run.
function toRunItems({ runs, sessions }: IssueData): RunItem[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const ofRuns = new Set(runs.flatMap((r) => (r.sessionId ? [r.sessionId] : [])));
  return [
    ...runs.map((run) => ({ id: run.id, kind: "run" as const, run, session: (run.sessionId && byId.get(run.sessionId)) || null })),
    ...sessions.filter((s) => !ofRuns.has(s.id)).map((session) => ({ id: session.id, kind: "session" as const, session })),
  ];
}

// Starts an implementation run in the newest watch of the issue that is not done. When every watch
// of the issue is done, or the issue has no watch, a new watch starts. A done watch gets no run, so a
// watch that another tab marked done after the list also gets a new watch.
function StartDevRun({ issue }: { issue: string }) {
  const client = useClient();
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setSending(true);
    setError(null);
    try {
      const watch = (await client.watches.list({ issue })).find((w) => !w.doneAt);
      const newWatch = async () => (await client.watches.create({ issue, kind: "implementation" })).watch.id;
      let watchId: string;
      try {
        watchId = watch
          ? (await client.runs.create({ watchId: watch.id, kind: "implementation" })).watchId
          : await newWatch();
      } catch (err) {
        // Another tab marked the watch done after the list loaded.
        if (!(err instanceof ApiRequestError && err.status === 409 && err.body?.error === "the watch is done")) throw err;
        watchId = await newWatch();
      }
      navigate(`/watches/${encodeURIComponent(watchId)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };

  return (
    <div className="issue-actions">
      <button type="button" className="primary" onClick={start} disabled={sending}>
        {sending ? "Starting…" : "Start dev run"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not start the dev run: {error}
        </p>
      )}
    </div>
  );
}

// The done badge is outside the link, so the underline of the link ends at the date. The badge describes
// the link, so a screen reader that moves from link to link still hears "done".
function WatchItem({ watch }: { watch: Watch }) {
  const badge = useId();
  return (
    <>
      <Link to={`/watches/${encodeURIComponent(watch.id)}`} aria-describedby={watch.doneAt ? badge : undefined}>
        Watch started <time dateTime={watch.createdAt}>{formatDate(watch.createdAt)}</time>
      </Link>
      {watch.doneAt && (
        <>
          {" "}
          <span id={badge} className="badge badge-done">
            done
          </span>
        </>
      )}
    </>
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
