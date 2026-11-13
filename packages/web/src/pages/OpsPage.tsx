import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Link, useSearchParams } from "react-router";
import type { OpsAction, OpsState, Release, Run, Stacks } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { topicsOf } from "../topics.ts";
import { Time } from "../components/Time.tsx";
import { useLive, useNow } from "../useLive.ts";
import { STACK_REPORT_LIMIT_MS } from "./RunCard.tsx";

// The supervisor reports each minute (ADR 0017). A report older than this is not current: the supervisor stopped.
export const SUPERVISOR_STALE_MS = 2 * 60_000;

// The label of the button of each action.
export const OPS_ACTIONS: Record<OpsAction, string> = {
  runner: "Restart the runner",
  pull: "Pull main",
  up: "Docker up",
  release: "Release",
};

// The rows of the Commands tab. The row of release is in the Releases tab.
const COMMANDS: OpsAction[] = ["runner", "pull", "up"];

// The list shows this number of the newest releases, and Load more shows this number more.
export const RELEASES_PAGE = 5;

type Tab = "releases" | "commands" | "stacks";
const TABS: { key: Tab; label: string }[] = [
  { key: "releases", label: "Releases" },
  { key: "commands", label: "Commands" },
  { key: "stacks", label: "Stacks" },
];
// The tab is in the URL (?tab=commands), so that a link can open it. With no tab, or an unknown tab, the page opens
// the Releases tab.
const tabOf = (params: URLSearchParams): Tab => TABS.find((t) => t.key === params.get("tab"))?.key ?? "releases";

// The statuses of an op that is not over. While one op has one, no other op starts.
const ACTIVE: Run["status"][] = ["queued", "running", "waiting", "interrupted"];

const withRun = (state: OpsState, run: Run): OpsState =>
  run.opsAction ? { ...state, last: { ...state.last, [run.opsAction]: run } } : state;

// The follow-up of the last op of the action, until an op of the follow-up starts after that op.
const pendingFollowUp = (state: OpsState, run: Run | null): OpsAction | null => {
  const followUp = run?.opsFollowUp ?? null;
  if (!run || !followUp) return null;
  const later = state.last[followUp];
  return later && Date.parse(later.createdAt) > Date.parse(run.createdAt) ? null : followUp;
};

// The four fixed ops actions (ADR 0017, ADR 0023), and the list of the releases, in two tabs. Releases: the Release
// row and the releases. Commands: the rows of the other actions. Each button starts an ops run, which the
// supervisor runs. The buttons are disabled when the supervisor has no current report, and while an op is active.
export function OpsPage() {
  const id = useId();
  const client = useClient();
  const [params, setParams] = useSearchParams();
  const tab = tabOf(params);
  const selectTab = (next: Tab) => {
    setParams(
      (was) => {
        const to = new URLSearchParams(was);
        if (next === "releases") to.delete("tab");
        else to.set("tab", next);
        return to;
      },
      { replace: true },
    );
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = TABS.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    selectTab(TABS[(at + step + TABS.length) % TABS.length]!.key);
  };
  const state = useLive(() => client.ops.get(), topicsOf("ops"));
  const releases = useLive(() => client.releases.list(), topicsOf("releases"));
  const stacks = useLive(() => client.stacks.get(), topicsOf("stacks"));
  const now = useNow();
  const [sending, setSending] = useState(false);
  // The error of the last start that failed, with its action and the createdAt of the op that the row of the action
  // showed at the press (server time), or null when the row showed no op.
  const [failure, setFailure] = useState<{ action: OpsAction; base: string | null; message: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // The number of releases that the list shows. It is here, not in Releases, so that it stays when the tab changes.
  const [shown, setShown] = useState(RELEASES_PAGE);
  const { data } = state;

  const start = async (action: OpsAction) => {
    const base = data?.last[action]?.createdAt ?? null;
    setSending(true);
    setFailure(null);
    // A screen reader reads the status only when its text changes. The same text again must first go away.
    setAnnouncement("");
    try {
      // Only the action: the page sends no text to the supervisor.
      const result = await client.ops.start({ action });
      state.update((s) => withRun(s, result.run));
      const label = result.run.opsAction ? OPS_ACTIONS[result.run.opsAction] : "An op";
      setAnnouncement(result.started ? `${label} started.` : `${label} is active. Wait until it ends.`);
    } catch (err) {
      setFailure({ action, base, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(false);
    }
  };

  const report = data?.supervisor;
  const supervisorUp = report != null && now - Date.parse(report.reportedAt) <= SUPERVISOR_STALE_MS;
  const active = data ? Object.values(data.last).some((run) => run !== null && ACTIVE.includes(run.status)) : false;
  const disabled = !supervisorUp || active || sending;
  // A start can fail after the api made the op, for example when the response does not arrive. The error goes when a
  // load shows an op of that action that the api made after the op that the row showed at the press. The check
  // compares two server times: the browser clock can run behind or ahead of the server clock.
  const later = failure && data?.last[failure.action];
  const newer = later && (failure.base === null || Date.parse(later.createdAt) > Date.parse(failure.base));
  const error = failure && !newer ? failure.message : null;

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Ops
      </h1>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {state.loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {state.error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${state.error.message}`}
        </p>
      )}
      {data && !supervisorUp && (
        <p className="checkout-state checkout-warn ops-supervisor">
          {/* A report can be old because the api does not answer. Then the page does not blame the supervisor. */}
          <span role="status">
            {state.error ? (
              "The buttons stay off until the supervisor report refreshes."
            ) : (
              <>
                Supervisor not running: run <code>make supervisor</code>.
              </>
            )}
          </span>
          {report && (
            <>
              {" "}
              Last report{" "}
              <Time at={report.reportedAt} />
              .
            </>
          )}
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          Could not start the op: {error}
        </p>
      )}
      {/* The supervisor line and the error of a start are above the tabs: they apply to the buttons of the Releases
          and Commands tabs. The Stacks tab has no button. */}
      <div className="tabs" role="tablist" aria-label="Ops" onKeyDown={onKeyDown}>
        {TABS.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => tab !== t.key && selectTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {TABS.map((t) => (
        <div
          key={t.key}
          id={`${id}-${t.key}`}
          role="tabpanel"
          aria-labelledby={`${id}-${t.key}-tab`}
          hidden={tab !== t.key}
        >
          {tab === t.key && t.key === "releases" && (
            <>
              {data && (
                <OpsCard
                  action="release"
                  run={data.last.release ?? null}
                  followUp={pendingFollowUp(data, data.last.release ?? null)}
                  disabled={disabled}
                  onStart={start}
                />
              )}
              <Releases
                releases={releases.data}
                loading={releases.loading}
                error={releases.error}
                shown={shown}
                onMore={() => setShown((n) => n + RELEASES_PAGE)}
              />
            </>
          )}
          {tab === t.key && t.key === "commands" && data && (
            <ol className="stack" aria-label="Ops actions">
              {COMMANDS.map((action) => (
                <li key={action}>
                  <OpsCard
                    action={action}
                    run={data.last[action] ?? null}
                    followUp={pendingFollowUp(data, data.last[action] ?? null)}
                    disabled={disabled}
                    onStart={start}
                  />
                </li>
              ))}
            </ol>
          )}
          {tab === t.key && t.key === "stacks" && (
            <StacksPanel snapshot={stacks.data} loading={stacks.loading} error={stacks.error} />
          )}
        </div>
      ))}
    </section>
  );
}

type StackRow = Stacks["stacks"][number];
type StackService = NonNullable<StackRow["services"]>[number];

// True when the snapshot is too old to show the state of its stacks: the state is unknown (ADR 0010, and ADR 0032).
export const stacksAreOld = (reportedAt: string, now: number) => now - Date.parse(reportedAt) > STACK_REPORT_LIMIT_MS;

const running = (service: StackService) => service.state === "running";
const serviceStandsOut = (service: StackService) =>
  !running(service) || (service.health !== null && service.health !== "healthy");
// A stack is down when no service runs, or when the runner could not read it.
const stackIsDown = (stack: StackRow) => stack.services === null || !stack.services.some(running);
// A stack of a done watch with a running service: the sweep of ADR 0022 did not stop it.
export const doneStillUp = (stack: StackRow) =>
  stack.run?.watchDone === true && (stack.services ?? []).some(running);

// The name of the worktree: the name after the last /.worktrees/ of the path. The path is the directory of the first
// compose file of the stack, which can be a subdirectory of the worktree. A path with no /.worktrees/ gives its last
// name.
const worktreeName = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  const marker = "/.worktrees/";
  const at = trimmed.lastIndexOf(marker);
  const name = at === -1 ? trimmed.split("/").pop() : trimmed.slice(at + marker.length).split("/")[0];
  return name || path;
};

// The last snapshot of the worktree stacks of the host (ADR 0032), in the order of the api: by
// project. The tab only reads: the user stops a stack in a terminal. It is not a live region: a screen reader does not
// announce a change of a stack that the user did not cause.
function StacksPanel({ snapshot, loading, error }: { snapshot?: Stacks; loading: boolean; error?: Error }) {
  const id = useId();
  const now = useNow();
  const old = snapshot?.reportedAt != null && stacksAreOld(snapshot.reportedAt, now);
  return (
    <section className="ops-stacks" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Stacks
      </h2>
      {loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          {snapshot ? "Could not refresh the stacks. Showing the last data." : `Could not load the stacks: ${error.message}`}
        </p>
      )}
      {snapshot && snapshot.reportedAt === null && <p className="state">No stack report yet.</p>}
      {snapshot?.reportedAt && (
        <>
          <p className="last-sync">
            Last report <Time at={snapshot.reportedAt} />
          </p>
          {old && (
            <p className="checkout-state checkout-warn stacks-old">
              The report is old: the state of each stack is unknown.
            </p>
          )}
          {snapshot.error !== null && (
            // The time of the report is on the Last report line above.
            <p className="run-error">Could not list the stacks: {snapshot.error}</p>
          )}
          {!old && snapshot.error === null && snapshot.stacks.length === 0 && (
            <p className="state">No worktree stack is up.</p>
          )}
          {snapshot.stacks.length > 0 && (
            <ul className="stack" aria-label="Worktree stacks">
              {snapshot.stacks.map((stack) => (
                <li key={stack.project}>
                  <StackCard stack={stack} old={old} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

// One worktree stack: its worktree, project, run and services. When the snapshot is old, the card shows the state as
// unknown: no service state, and no mark of a stack that is down or still up.
function StackCard({ stack, old }: { stack: StackRow; old: boolean }) {
  const id = useId();
  const down = !old && stackIsDown(stack);
  const stillUp = !old && doneStillUp(stack);
  const { run } = stack;
  return (
    <article
      className={`row stack-card${down ? " stack-down" : ""}${stillUp ? " stack-still-up" : ""}`}
      aria-labelledby={`${id}-title`}
    >
      <p className="card-meta">
        <span id={`${id}-title`} className="card-title" title={stack.worktree}>
          {worktreeName(stack.worktree)}
        </span>
        <code>{stack.project}</code>
        {run ? (
          <>
            <Link to={`/watches/${encodeURIComponent(run.watchId)}`}>{run.issue ?? "No issue"}</Link>
            <span>{run.kind ?? "from status"}</span>
            <span className={`badge badge-${run.status}`}>{run.status}</span>
            {stillUp ? (
              <span className="badge badge-stack-still-up">Done watch, still up</span>
            ) : (
              <span>{run.watchDone ? "Done watch" : "Open watch"}</span>
            )}
          </>
        ) : (
          <span>No run</span>
        )}
        {down && <span className="badge badge-stack-down">Down</span>}
      </p>
      {old ? (
        <p className="state">State unknown.</p>
      ) : stack.services === null ? (
        <p className="run-error">Could not read the stack: {stack.error ?? "no error given"}</p>
      ) : stack.services.length === 0 ? (
        <p className="state">No service.</p>
      ) : (
        <ul className="stack-services" aria-label="Services">
          {/* compose ps gives one row for each container, so a name can repeat: a replica or a one-off compose run. */}
          {stack.services.map((service, i) => {
            const out = serviceStandsOut(service);
            return (
              <li key={`${service.name}-${i}`} className={out ? "stack-service-out" : undefined}>
                <span className="stack-service-name">{service.name}</span> <span>{service.state}</span>
                {service.health !== null && <span>, {service.health}</span>}
                {/* The class shows the mark. A screen reader reads this text. */}
                {out && <span className="visually-hidden">, needs attention</span>}
              </li>
            );
          })}
        </ul>
      )}
    </article>
  );
}

// The releases, newest first (ADR 0023), with the SHA and the PRs of each. The api gives all the releases.
function Releases({
  releases,
  loading,
  error,
  shown,
  onMore,
}: {
  releases?: Release[];
  loading: boolean;
  error?: Error;
  shown: number;
  onMore: () => void;
}) {
  const id = useId();
  const list = useRef<HTMLOListElement>(null);
  // The index of the first release that Load more shows. The last Load more removes its button, so the focus goes to
  // that release and not to the body.
  const focusAt = useRef<number | null>(null);
  useEffect(() => {
    const at = focusAt.current;
    focusAt.current = null;
    if (at !== null) (list.current?.children[at] as HTMLElement | undefined)?.focus();
  }, [shown]);
  return (
    <section className="ops-releases" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Releases
      </h2>
      {loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          {releases ? "Could not refresh the releases. Showing the last data." : `Could not load the releases: ${error.message}`}
        </p>
      )}
      {releases && releases.length === 0 && <p className="state">No release yet.</p>}
      {releases && releases.length > 0 && (
        <ol ref={list} className="stack" aria-label="Releases">
          {releases.slice(0, shown).map((release) => (
            <li key={release.id} tabIndex={-1}>
              {compact(release) ? <ReleaseLine release={release} /> : <ReleaseRow release={release} />}
            </li>
          ))}
        </ol>
      )}
      {releases && releases.length > shown && (
        <p className="ops-more">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              focusAt.current = shown;
              onMore();
            }}
          >
            Load more
          </button>
        </p>
      )}
    </section>
  );
}

// A release with no data is one line: a done release with a PR list and no PRs or commits, and a failed release with
// no PRs or commits. A release with PRs or commits keeps its full row, so that they show. A release with an error of
// the PR list or of the publish keeps its full row, so that the error shows. A done release with no SHA or no
// previous SHA keeps its full row, which says why it has no PR list.
const compact = (release: Release) =>
  release.prsError === null &&
  release.publishError === null &&
  release.prs.length === 0 &&
  release.commits.length === 0 &&
  (release.status === "failed" ||
    (release.status === "done" && release.sha !== null && release.prevSha !== null));

// A release line is named without its links and its copy button, so that a screen reader does not read "Open the
// watch", "Copy SHA" or "Copied" in the name of each line.
function ReleaseLine({ release }: { release: Release }) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-status ${id}-sha ${id}-date`}>
      <p className="card-meta">
        <span id={`${id}-status`} className={`badge badge-${release.status}`}>
          {release.status}
        </span>
        {release.sha ? (
          <span className="copy-value">
            <code id={`${id}-sha`} title={release.sha}>
              {release.sha.slice(0, 7)}
            </code>
            <CopyButton text={release.sha} label="Copy SHA" size={14} />
          </span>
        ) : (
          <span id={`${id}-sha`}>No SHA</span>
        )}
        {release.status === "done" && <PublishMeta release={release} date={false} />}
        <Time id={`${id}-date`} at={release.startedAt} />
        {release.status === "done" ? (
          <span>No PRs</span>
        ) : (
          <span className="run-error">
            {release.failedStep ? `Failed step: ${release.failedStep}` : "No step recorded"}
          </span>
        )}
        <WatchIconLink to={`/runs/${encodeURIComponent(release.runId)}`} label="Open the watch" size={14} />
      </p>
    </article>
  );
}

function ReleaseRow({ release }: { release: Release }) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      {/* The copy button is outside the title, so the name of the row does not hold its label or its status. */}
      <p className="card-meta">
        <span id={`${id}-title`} className="release-title">
          <span className={`badge badge-${release.status}`}>{release.status}</span>
          {release.sha ? (
            <code title={release.sha}>{release.sha.slice(0, 7)}</code>
          ) : (
            <span>{release.status === "running" ? "No SHA yet" : "No SHA"}</span>
          )}
          <span>
            Started <Time at={release.startedAt} />
          </span>
          {release.finishedAt && (
            <span>
              Ended <Time at={release.finishedAt} />
            </span>
          )}
        </span>
        {release.sha && <CopyButton text={release.sha} label="Copy SHA" size={14} />}
        {/* The run of a release is an ops run: /runs/:id opens its watch. */}
        <WatchIconLink to={`/runs/${encodeURIComponent(release.runId)}`} label="Open the watch" size={14} />
      </p>
      {release.status === "done" && <ReleasePublish release={release} />}
      {release.failedStep && <p className="run-error">Failed step: {release.failedStep}</p>}
      {/* The failed step is null when op_execute did not run, or when a restart lost its result (ADR 0023). */}
      {release.status === "failed" && !release.failedStep && (
        <p className="run-error">No failed step recorded. Open the watch for the cause.</p>
      )}
      {/* prsError: the supervisor could not read the PR list. A release with no sha ended with no report of the
          supervisor. A first release has no previous SHA, so it has no PR list (ADR 0023). A release with commits and no
          PRs shows only its commits, so that it does not look empty. */}
      {release.prs.length === 0 &&
        release.commits.length === 0 &&
        release.status !== "running" &&
        (release.prsError !== null ? (
          <p className="run-error">{release.prsError}</p>
        ) : (
          <p className="state">
            {release.sha === null
              ? "No report from the supervisor: no PR list."
              : release.prevSha === null
                ? "First release: no PR list."
                : "No PRs."}
          </p>
        ))}
      {release.prs.length > 0 && (
        <ul className="release-prs" aria-label="PRs">
          {release.prs.map((pr) => (
            <li key={pr.url}>
              <a href={pr.url} target="_blank" rel="noreferrer">
                #{pr.number}
              </a>{" "}
              {pr.title} <IssueLink issue={pr.issue} />
            </li>
          ))}
        </ul>
      )}
      {/* The commits on the main line that no PR brought (ADR 0023). The visible label separates them from the PRs. */}
      {release.commits.length > 0 && (
        <>
          <p id={`${id}-commits`} className="release-list-label">
            Commits with no PR
          </p>
          <ul className="release-prs" aria-labelledby={`${id}-commits`}>
            {release.commits.map((commit) => (
              <li key={commit.sha}>
                <a href={commit.url} target="_blank" rel="noreferrer">
                  <code>{commit.sha.slice(0, 12)}</code>
                </a>{" "}
                {commit.subject}
              </li>
            ))}
          </ul>
        </>
      )}
    </article>
  );
}

// The publish check tries a failed publish again by itself, so the row has no button to publish again.
function ReleasePublish({ release }: { release: Release }) {
  return (
    <>
      <p className="card-meta">
        <PublishMeta release={release} />
      </p>
      {!release.publishedAt && release.publishError && <p className="run-error">{release.publishError}</p>}
    </>
  );
}

// The tag, its link and the publish state of a done release, as items of a card-meta line. With date false, the
// line has no publish date: a release line shows one date. A release that the migration numbered has a publishedAt but
// no tag: it was not published (ADR 0026). A publishing or failed row shows the tag that the publish will give.
function PublishMeta({ release, date = true }: { release: Release; date?: boolean }) {
  if (release.publishedAt && !release.tag) return <span className="badge badge-not-published">not published</span>;
  const tag = release.tag ?? (release.number !== null ? `release-${release.number}` : null);
  const state = release.publishedAt ? "published" : release.publishError ? "publish failed" : "publishing";
  return (
    <>
      {tag &&
        (release.githubUrl ? (
          <a href={release.githubUrl} target="_blank" rel="noreferrer">
            {tag}
          </a>
        ) : (
          <span>{tag}</span>
        ))}
      <span className={`badge badge-${state.replace(" ", "-")}`}>{state}</span>
      {date && release.publishedAt && (
        <span>
          Published <Time at={release.publishedAt} />
        </span>
      )}
    </>
  );
}

type CardProps = {
  action: OpsAction;
  // The last op of the action, or null when the action has no op.
  run: Run | null;
  // The follow-up that the row names, or null when it has none or an op of the follow-up started after the run.
  followUp: OpsAction | null;
  disabled: boolean;
  onStart: (action: OpsAction) => void;
};

function OpsCard({ action, run, followUp, disabled, onStart }: CardProps) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="card-title">
        {OPS_ACTIONS[action]}
      </h2>
      {run ? (
        <>
          <p className="card-meta">
            <span>Last op</span>
            <span className={`badge badge-${run.status}`}>{run.status}</span>
            <Time at={run.createdAt} />
            <WatchIconLink to={`/watches/${encodeURIComponent(run.watchId)}`} label="Open the watch" size={14} />
          </p>
          {/* The supervisor gives a failed op the error as its summary too: the row shows that text once, as the error. */}
          {run.summary && run.summary !== run.error && <p className="run-summary">{run.summary}</p>}
          {run.error && <p className={run.status === "interrupted" ? "run-reason" : "run-error"}>{run.error}</p>}
        </>
      ) : (
        <p className="state">No op yet.</p>
      )}
      <div className="actions">
        <button type="button" className="primary" disabled={disabled} onClick={() => onStart(action)}>
          {OPS_ACTIONS[action]}
        </button>
      </div>
      {/* An op does not start another action: the user presses the button of the follow-up (ADR 0017). */}
      {followUp && (
        <div className="actions">
          <p>Follow-up: {OPS_ACTIONS[followUp]}.</p>
          <button
            type="button"
            className="secondary"
            aria-label={`Follow-up: ${OPS_ACTIONS[followUp]}`}
            disabled={disabled}
            onClick={() => onStart(followUp)}
          >
            {OPS_ACTIONS[followUp]}
          </button>
        </div>
      )}
    </article>
  );
}
