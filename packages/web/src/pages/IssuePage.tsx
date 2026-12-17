import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiRequestError, isCanceled, IssueKey, type Question, type Run, type Team, type Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { Count } from "../components/Count.tsx";
import { IssueHeader, useIssueRow, type IssueRow } from "../components/IssueHeader.tsx";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { issueUrl } from "../components/IssueLink.tsx";
import { Time } from "../components/Time.tsx";
import { liveKey, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { Decision, newestFirst } from "./Decision.tsx";
import { NotFoundPage } from "./NotFoundPage.tsx";
import { watchPath } from "../owner.ts";
import { useTeam } from "../team.tsx";
import { ToTeamOfItem } from "../teamRoutes.tsx";
import { LoadStrip } from "../components/LoadStrip.tsx";

// The key resets the page state, so a move to another issue does not show the data of the last one.
export function IssueRoute() {
  const { key = "" } = useParams();
  if (!IssueKey.safeParse(key).success) return <NotFoundPage />;
  return <IssueOfTeam key={key} issue={key} />;
}

// The page of an issue whose row is of another team is under that team. The team is of the row, not the prefix of the
// key: team NS can sync DEV-n issues. The route loads the row, not the titles: the titles are empty until their load
// succeeds, and empty does not tell that the issue has no row. With no row (404), or when the load fails, the page stays
// under the team of the path. Before the first answer, the page is pending: it shows only its header, with the key, and
// with the title when the issue titles have it. The page gets the row for its header, so the issue loads once. The topics of the row
// are the ones of the header: a change of the issues can move the row to another team, and a change of the blockers
// loads the row again for the blockers of the header. A load keeps the last row, so a load does not unmount the page.
function IssueOfTeam({ issue }: { issue: string }) {
  const team = useTeam();
  const row = useIssueRow(issue);
  const { data, error } = row;
  if (data && data.team !== team) return <ToTeamOfItem team={data.team} path={`/issues/${encodeURIComponent(issue)}`} />;
  return <IssuePage issue={issue} row={row} pending={data === undefined && !error} />;
}

// runs: newest first. The page shows no run list: the runs give the status of each watch. watchOf maps
// the run of each question to the watch of the run.
type IssueData = { open: Question[]; answered: Question[]; runs: Run[]; watches: Watch[]; watchOf: Map<string, string> };

type Tab = "watches" | "questions" | "answers";

// The open questions that wait (Question.waits).
const waitingOf = (data: IssueData) => data.open.filter((q) => q.waits).length;
// The tab that the data selects: Questions when a question of the issue waits.
const tabOf = (data: IssueData): Tab => (waitingOf(data) > 0 ? "questions" : "watches");

// The issue, its current watch and Start dev run in the header. The watches, the open questions and
// the answered questions in tabs. The user answers a question on the page of its watch. row: the load of the issue for
// the header. pending: the route waits for the row, which can be of another team. The page then shows the heading and
// starts no load. The key of the load starts it when the wait ends. The heading is the same element before and after.
export function IssuePage({ issue, row, pending = false }: { issue: string; row: IssueRow; pending?: boolean }) {
  const client = useClient();
  const id = useId();
  // The tab of the first load of this mount that ends. A later load does not change it.
  const [first, setFirst] = useState<Tab | null>(null);
  // The tab that the user selected. A focus in the tab list selects the tab that shows then, so a load does not move
  // the tab from under the focus.
  const [picked, setPicked] = useState<Tab | null>(null);
  const state = useLive(async (): Promise<IssueData> => {
    if (pending) return new Promise<never>(() => {});
    const [open, answered, runs, watches] = await Promise.all([
      client.questions.list({ status: "open", issue }),
      client.questions.list({ status: "answered", issue }),
      client.runs.list({ issue }),
      client.watches.list({ issue }),
    ]);
    // A question, its run and its watch keep the key of the issue, also when the issue moves to a new key
    // (WT-796). So the runs of the issue have the run of each question, except in rows from before WT-796.
    // A run of an issue is a run of a watch: a chat has no issue.
    const watchOf = new Map(runs.flatMap((r) => (r.watchId === null ? [] : [[r.id, r.watchId] as const])));
    const loaded = { open, answered: newestFirst(answered), runs, watches, watchOf };
    setFirst((was) => was ?? tabOf(loaded));
    return loaded;
  }, topicsOf("questions", "runs", "watches"), pending ? "pending" : liveKey("issuePage", issue));
  const { data, error, loading } = state;
  // The open questions that wait (Question.waits): the count of the Questions tab. The tab lists each open question.
  const waiting = data ? waitingOf(data) : 0;
  // The first load selects the tab, until the user selects one. Before the first load ends, the saved data of an
  // earlier mount (useLive) shows, and selects the tab.
  const tab = picked ?? first ?? (data ? tabOf(data) : null);

  // The watch list gives the newest watch first.
  const current = data?.watches.find((w) => !w.doneAt) ?? null;
  const tabs: { key: Tab; label: ReactNode }[] = [
    { key: "watches", label: "Watches" },
    {
      key: "questions",
      label: (
        <>
          Questions
          <Count value={waiting} word={waiting === 1 ? "that waits" : "that wait"} />
        </>
      ),
    },
    { key: "answers", label: "Answers" },
  ];
  const selectTab = (next: Tab) => {
    setPicked(next);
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
      <IssueHeader issue={issue} row={row}>
        {!pending && (
          <>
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
          </>
        )}
      </IssueHeader>
      {loading && <LoadStrip />}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data && tab && (
        <>
          <div className="tabs" role="tablist" aria-label="Issue" onKeyDown={onKeyDown} onFocus={() => setPicked((was) => was ?? tab)}>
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
                onClick={() => setPicked(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <Panel id={id} tab="watches" selected={tab} items={openFirst(data.watches)} empty="No watches on this issue.">
            {(w) => (
              <div className="row">
                <p>
                  <WatchItem watch={w} run={latestRun(data.runs, w)} />
                </p>
              </div>
            )}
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
                  // The new ADR shows now, before the next load.
                  state.update((d) => ({ ...d, answered: d.answered.map((a) => (a.id === updated.id ? updated : a)) }))
                }
                links={(() => {
                  const watchId = watchOf(data, q);
                  return watchId && <WatchIconLink to={watchPath(watchId, q.team)} label="Open the watch" size={14} />;
                })()}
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

// Undefined for a question whose run is on another key: a row that the api wrote before WT-796 can have it.
function watchOf(data: IssueData, question: Question): string | undefined {
  return data.watchOf.get(question.runId);
}

function WatchLink({ watchId, team, children }: { watchId: string; team: Team; children: ReactNode }) {
  return <Link to={watchPath(watchId, team)}>{children}</Link>;
}

// The user answers a question that waits on the page of its watch. The page shows no answer form. An open question
// that does not wait links to its watch with no call to answer.
function OpenQuestion({ question, watchId }: { question: Question; watchId: string | undefined }) {
  return (
    <article className="row" aria-label={question.question}>
      <h2 className="card-title">{question.question}</h2>
      {watchId && (
        <p className="run-links">
          <WatchLink watchId={watchId} team={question.team}>{question.waits ? "Answer in the watch" : "Open the watch"}</WatchLink>
        </p>
      )}
    </article>
  );
}

// Starts a dev run in the newest watch of the issue that is not done. When every watch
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
      // No team: a dev start needs the row of the issue (409 without it), and the watch takes the team of the row.
      const newWatch = async () => (await client.watches.create({ issue, kind: "dev" })).watch;
      let started: Pick<Watch, "id" | "team">;
      try {
        if (watch) await client.runs.create({ watchId: watch.id, kind: "dev" });
        started = watch ?? (await newWatch());
      } catch (err) {
        // Another tab marked the watch done after the list loaded.
        if (!(err instanceof ApiRequestError && err.status === 409 && err.body?.error === "the watch is done")) throw err;
        started = await newWatch();
      }
      navigate(watchPath(started.id, started.team));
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
// The run badge shows "run" before the status, so a done run and a done watch do not show the same badge. A canceled
// run shows as canceled, not failed, as on its run card.
// run: the latest run of the watch. Every watch has a run, but the page reads the runs and the watches
// at the same time, so the runs can be from before a new watch. Then run is null, and the next load
// shows the run.
// The caller gives the paragraph: the action line of the header, or a row in the Watches tab.
function WatchItem({ watch, run }: { watch: Watch; run: Run | null }) {
  const id = useId();
  const runBadge = `${id}-run`;
  const doneBadge = `${id}-done`;
  const describedBy = [run && runBadge, watch.doneAt && doneBadge].filter(Boolean).join(" ") || undefined;
  const status = run && (isCanceled(run) ? "canceled" : run.status);
  return (
    <>
      <Link to={watchPath(watch.id, watch.team)} aria-describedby={describedBy}>
        Watch started <Time at={watch.createdAt} />
      </Link>
      {run && (
        <>
          {" "}
          <span id={runBadge} className={`badge badge-${status}`}>
            <span className="visually-hidden">Latest </span>
            run {status}
          </span>
        </>
      )}
      {watch.doneAt && (
        <>
          {" "}
          <span id={doneBadge} className="badge badge-watch-done">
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
