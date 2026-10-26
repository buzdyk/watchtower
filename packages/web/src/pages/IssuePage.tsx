import { useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiRequestError, IssueKey, type Question, type Run, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { issueUrl } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { Decision, newestFirst } from "./Decision.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";
import { RunCard } from "./RunCard.tsx";

// The key resets the page state, so a move to another issue does not show the data of the last one.
export function IssueRoute() {
  const { key = "" } = useParams();
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <IssuePage key={key} issue={key} />;
}

// watchOf maps the run of each question to the watch of the run. It also holds the runs that are not in runs.
type IssueData = { open: Question[]; answered: Question[]; runs: Run[]; watches: Watch[]; watchOf: Map<string, string> };

export function IssuePage({ issue }: { issue: string }) {
  const client = useClient();
  // The watch of a run does not change. So the page keeps the watch of each run that it got by ID,
  // and the IDs of the runs that are not found, and gets only the other runs on the next poll.
  // IssueRoute keys the page by the issue, so a new issue starts with no runs.
  const known = useRef({ watchOf: new Map<string, string>(), gone: new Set<string>() });
  const state = usePolling(async (): Promise<IssueData> => {
    const [open, answered, runs, watches] = await Promise.all([
      client.questions.list({ status: "open", issue }),
      client.questions.list({ status: "answered", issue }),
      client.runs.list({ issue }),
      client.watches.list({ issue }),
    ]);
    // When an issue moves to a new key, its questions move, but a busy run stays on the old key. The
    // page gets such a run by its ID, for the chat link. A run that is not found gets no link. Another
    // failure fails the load.
    const listed = new Set(runs.map((r) => r.id));
    const missing = [...new Set([...open, ...answered].map((q) => q.runId))].filter(
      (id): id is string => !!id && !listed.has(id) && !known.current.watchOf.has(id) && !known.current.gone.has(id),
    );
    await Promise.all(
      missing.map(async (id) => {
        try {
          known.current.watchOf.set(id, (await client.runs.get(id)).watchId);
        } catch (err) {
          if (!(err instanceof ApiRequestError && err.status === 404)) throw err;
          known.current.gone.add(id);
        }
      }),
    );
    const watchOf = new Map([...known.current.watchOf, ...runs.map((r) => [r.id, r.watchId] as const)]);
    return { open, answered: newestFirst(answered), runs, watches, watchOf };
  }, REFRESH_MS);
  const { data, error, loading } = state;
  // The chat of a question is on the watch page of its run. A question without a run has no chat,
  // so it gets no link.
  const chatLink = (q: Question, label: string) => {
    const watchId = q.runId && data?.watchOf.get(q.runId);
    return watchId ? <Link to={`/watches/${encodeURIComponent(watchId)}`}>{label}</Link> : null;
  };

  // The new ADR shows now, before the next poll.
  const replace = (updated: Question) => {
    state.update((d) => ({ ...d, answered: d.answered.map((q) => (q.id === updated.id ? updated : q)) }));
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
            {(q) => <OpenQuestion question={q} link={chatLink(q, "Answer in the chat")} />}
          </Part>
          <Part title="Answered questions" items={data.answered} empty="No answered questions on this issue.">
            {(q) => (
              <Decision
                question={q}
                headingLevel={3}
                onUpdated={replace}
                links={chatLink(q, "Open chat")}
              />
            )}
          </Part>
          <Part title="Runs" items={data.runs} empty="No runs on this issue.">
            {(r) => <RunCard run={r} />}
          </Part>
        </>
      )}
    </section>
  );
}

// The issue page links an open question to the chat of its watch. The user answers in the chat or in
// the inbox, so the issue page shows no form.
function OpenQuestion({ question, link }: { question: Question; link: ReactNode }) {
  return (
    <article className="card" aria-label={question.question}>
      <h3 className="card-title">{question.question}</h3>
      {link && <p className="run-links">{link}</p>}
    </article>
  );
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
