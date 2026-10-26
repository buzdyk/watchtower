import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiRequestError, IssueKey, type Question, type Run, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { Count } from "../components/Count.tsx";
import { IssueHeader } from "../components/IssueHeader.tsx";
import { issueUrl } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { Decision, newestFirst } from "./Decision.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";

// The key resets the page state, so a move to another issue does not show the data of the last one.
export function IssueRoute() {
  const { key = "" } = useParams();
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <IssuePage key={key} issue={key} />;
}

// runs: newest first. The page shows no run list: the runs give the status of each watch. watchOf maps
// the run of each question to the watch of the run. It also holds the runs that are not in runs.
type IssueData = { open: Question[]; answered: Question[]; runs: Run[]; watches: Watch[]; watchOf: Map<string, string> };

type Tab = "watches" | "questions" | "answers";

// The issue, its current watch and Start dev run in the header. The watches, the open questions and
// the answered questions in tabs. The user answers a question in the chat of its watch.
export function IssuePage({ issue }: { issue: string }) {
  const client = useClient();
  const id = useId();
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
  // The first load selects the tab: Questions when the issue has an open question. A later poll does
  // not change the tab.
  const [tab, setTab] = useState<Tab | null>(null);
  if (tab === null && data) setTab(data.open.length > 0 ? "questions" : "watches");

  // The watch list gives the newest watch first.
  const current = data?.watches.find((w) => !w.doneAt) ?? null;
  const tabs: { key: Tab; label: ReactNode }[] = [
    { key: "watches", label: "Watches" },
    {
      key: "questions",
      label: (
        <>
          Questions
          <Count value={data?.open.length ?? 0} />
        </>
      ),
    },
    { key: "answers", label: "Answers" },
  ];
  const selectTab = (next: Tab) => {
    setTab(next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = tabs.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    selectTab(tabs[(at + step + tabs.length) % tabs.length]!.key);
  };

  return (
    <section className="page" aria-labelledby="page-title">
      <IssueHeader issue={issue}>
        <p className="card-meta">
          <a href={issueUrl(issue)} target="_blank" rel="noreferrer">
            Open in Linear
          </a>
        </p>
        <div className="issue-actions">
          {current && data && (
            <p className="card-meta">
              <WatchItem watch={current} run={latestRun(data.runs, current)} />
            </p>
          )}
          <StartDevRun issue={issue} />
        </div>
      </IssueHeader>
      {loading && <p className="state" role="status">Loading…</p>}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data && tab && (
        <>
          <div className="tabs" role="tablist" aria-label="Issue" onKeyDown={onKeyDown}>
            {tabs.map((t) => (
              <button
                key={t.key}
                id={`${id}-${t.key}-tab`}
                type="button"
                role="tab"
                className="tab"
                aria-selected={tab === t.key}
                aria-controls={`${id}-${t.key}`}
                tabIndex={tab === t.key ? 0 : -1}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <Panel id={id} tab="watches" selected={tab} items={openFirst(data.watches)} empty="No watches on this issue.">
            {(w) => <WatchItem watch={w} run={latestRun(data.runs, w)} />}
          </Panel>
          <Panel id={id} tab="questions" selected={tab} items={data.open} empty="No open questions on this issue.">
            {(q) => <OpenQuestion question={q} watchId={watchOf(data, q)} />}
          </Panel>
          <Panel
            id={id}
            tab="answers"
            selected={tab}
            items={data.answered}
            empty="No answered questions on this issue."
          >
            {(q) => (
              <Decision
                question={q}
                onUpdated={(updated) =>
                  // The new ADR shows now, before the next poll.
                  state.update((d) => ({ ...d, answered: d.answered.map((a) => (a.id === updated.id ? updated : a)) }))
                }
                links={watchOf(data, q) && <ChatLink watchId={watchOf(data, q)}>Open chat</ChatLink>}
              />
            )}
          </Panel>
        </>
      )}
    </section>
  );
}

// The open watches first, then the done ones. Each part keeps the order of the list: newest first.
function openFirst(watches: Watch[]): Watch[] {
  return [...watches.filter((w) => !w.doneAt), ...watches.filter((w) => w.doneAt)];
}

// The run list gives the newest run first.
function latestRun(runs: Run[], watch: Watch): Run | null {
  return runs.find((r) => r.watchId === watch.id) ?? null;
}

// Null when the question has no run, or its run is not found.
function watchOf(data: IssueData, question: Question): string | null {
  return (question.runId && data.watchOf.get(question.runId)) || null;
}

// A question without a watch has no chat, so it gets no chat link.
function ChatLink({ watchId, children }: { watchId: string | null; children: ReactNode }) {
  if (!watchId) return null;
  return <Link to={`/watches/${encodeURIComponent(watchId)}`}>{children}</Link>;
}

// The user answers the question in the chat of its watch. A question without a watch has no chat, so
// it links to the inbox, which answers every open question. The page shows no answer form.
function OpenQuestion({ question, watchId }: { question: Question; watchId: string | null }) {
  return (
    <article className="card" aria-label={question.question}>
      <h2 className="card-title">{question.question}</h2>
      <p className="run-links">
        {watchId ? (
          <ChatLink watchId={watchId}>Answer in the chat</ChatLink>
        ) : (
          <Link to="/inbox/questions">Answer in the inbox</Link>
        )}
      </p>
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
    <>
      <button type="button" className="primary" onClick={start} disabled={sending}>
        {sending ? "Starting…" : "Start dev run"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not start the dev run: {error}
        </p>
      )}
    </>
  );
}

// The badges are outside the link, so the underline of the link ends at the date. The badges describe
// the link, so a screen reader that moves from link to link still hears the run status and "done".
// The run badge shows "run" before the status, so a done run and a done watch do not show the same badge.
// run: the latest run of the watch. Every watch has a run, but the page reads the runs and the watches
// at the same time, so the runs can be from before a new watch. Then run is null, and the next poll
// shows the run.
function WatchItem({ watch, run }: { watch: Watch; run: Run | null }) {
  const id = useId();
  const runBadge = `${id}-run`;
  const doneBadge = `${id}-done`;
  const describedBy = [run && runBadge, watch.doneAt && doneBadge].filter(Boolean).join(" ") || undefined;
  return (
    <>
      <Link to={`/watches/${encodeURIComponent(watch.id)}`} aria-describedby={describedBy}>
        Watch started <time dateTime={watch.createdAt}>{formatDate(watch.createdAt)}</time>
      </Link>
      {run && (
        <>
          {" "}
          <span id={runBadge} className={`badge badge-${run.status}`}>
            <span className="visually-hidden">Latest </span>
            run {run.status}
          </span>
        </>
      )}
      {watch.doneAt && (
        <>
          {" "}
          <span id={doneBadge} className="badge badge-done">
            done
          </span>
        </>
      )}
    </>
  );
}

type PanelProps<T extends { id: string }> = {
  id: string;
  tab: Tab;
  selected: Tab;
  items: T[];
  empty: string;
  children: (item: T) => ReactNode;
};

function Panel<T extends { id: string }>({ id, tab, selected, items, empty, children }: PanelProps<T>) {
  return (
    <div id={`${id}-${tab}`} role="tabpanel" aria-labelledby={`${id}-${tab}-tab`} hidden={tab !== selected}>
      {items.length === 0 ? (
        <p className="state">{empty}</p>
      ) : (
        <ul className="stack">
          {items.map((item) => (
            <li key={item.id}>{children(item)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
