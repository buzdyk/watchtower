import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  DONE_LIMIT,
  DONE_MAX,
  type DoneHow,
  type DoneIssue,
  type DoneRow,
  type DoneWatch,
  type InProgressWatch,
  type OpsAction,
  type Run,
  type RunKind,
  type Stacks,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { PrMergedBadge } from "../components/PrMergedBadge.tsx";
import { RunStatusIcon } from "../components/RunStatusIcon.tsx";
import { TeamCheckouts } from "../components/RunnerRow.tsx";
import { MAIN_TEAM, useTeams, useTeamsFailed } from "../runners.tsx";
import { formatDate, formatDuration } from "../time.ts";
import { Time } from "../components/Time.tsx";
import { type Live, useLive, useNow } from "../useLive.ts";
import { useOpenWatches } from "../openWatches.tsx";
import { topicsOf } from "../topics.ts";
import { doneStillUp, OPS_ACTIONS, stacksAreOld } from "./OpsPage.tsx";
import { HeldBy, RunHeartbeat, WaitsForCheck, WaitsForPrs } from "./RunCard.tsx";
import { STAGES, type Stage, stageOf } from "../stages.ts";
import { watchPath } from "../owner.ts";
import { teamPath } from "../team.tsx";

// The watches of one section that are not done, newest first. The API picks the rows and their order.
// Scoping runs read the primary checkout of the runner of their team, so their pages show the state of each.
// The page reads the shared load of the nav counts, so a bulk action changes the page and the counts at once.
export function StagePage({ stage }: { stage: Stage }) {
  const open = useOpenWatches();
  const data = useMemo(() => open.data?.filter((w) => stageOf(w) === stage), [open.data, stage]);
  const state: Live<InProgressWatch[]> = { ...open, data };
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // The result of the last bulk action. It stays when the action moved the last watch from the page.
  const [result, setResult] = useState<BulkResult | null>(null);
  const { title, empty } = STAGES[stage];
  return (
    <PageBody
      title={title}
      state={state}
      empty={empty}
      intro={
        <>
          {stage === "scoping" && <TeamCheckouts />}
          {result && <BulkMessage result={result} />}
        </>
      }
    >
      {(rows) => {
        // A watch that left the page leaves the selection.
        const picked = rows.filter((w) => selected.has(w.id));
        const toggle = (id: string, on: boolean) =>
          setSelected((prev) => {
            const next = new Set(prev);
            if (on) next.add(id);
            else next.delete(id);
            return next;
          });
        return (
          <>
            <BulkBar
              stage={stage}
              rows={rows}
              picked={picked}
              onResult={setResult}
              onSelect={(ids) => setSelected(new Set(ids))}
              onDone={(moved) =>
                state.update((list) =>
                  list.flatMap((w) => {
                    if (!moved.has(w.id)) return [w];
                    const run = moved.get(w.id);
                    return run ? [withRun(w, run)] : [];
                  }),
                )
              }
            />
            <ul className="stack">
              {rows.map((w) => (
                <li key={w.id} className="selectable">
                  <input
                    type="checkbox"
                    className="select-box"
                    aria-label={`Select ${w.issue ?? titleOf(inProgressFacts(w))}`}
                    checked={selected.has(w.id)}
                    onChange={(e) => toggle(w.id, e.target.checked)}
                  />
                  <InProgressCard watch={w} />
                </li>
              ))}
            </ul>
          </>
        );
      }}
    </PageBody>
  );
}

type BulkResult = { ok: string; failed: string[] };

// run returns the new run of the watch, or null when the watch is done and leaves every stage.
type BulkAction = {
  key: string;
  label: string;
  verb: string;
  run: (w: InProgressWatch) => Promise<Run | null>;
};

// The row of the shared load with the new run of a bulk action. A load after the click can already have the run and
// newer facts, so the row stays as it is. Else the new run is the newest run, so stageOf puts the watch in its stage
// before the next load. The other facts of the row stay as the load gave them.
function withRun(w: InProgressWatch, run: Run): InProgressWatch {
  if (w.latestRun?.id === run.id) return w;
  return { ...w, latestRun: run, runCount: w.runCount + 1 };
}

// The select-all box and the actions for the selected watches. An action runs on each watch in turn. The
// watches that it fails on stay selected, with the reasons.
function BulkBar({
  stage,
  rows,
  picked,
  onResult,
  onSelect,
  onDone,
}: {
  stage: Stage;
  rows: InProgressWatch[];
  picked: InProgressWatch[];
  onResult: (result: BulkResult | null) => void;
  onSelect: (ids: string[]) => void;
  // The new run of each watch that the action changed, or null for a done watch. The shared load and each
  // stage read the row, so a watch in Dev after Start dev is in the Dev page and its count.
  onDone: (moved: ReadonlyMap<string, Run | null>) => void;
}) {
  const client = useClient();
  const [busy, setBusy] = useState<string | null>(null);
  const actions: BulkAction[] = [
    ...(stage === "scoping"
      ? [
          {
            key: "dev",
            label: "Start dev",
            verb: "Started dev on",
            run: (w: InProgressWatch) => client.watches.startRun(w.id, { kind: "dev", prompt: "" }),
          },
        ]
      : []),
    {
      key: "done",
      label: "Mark done",
      verb: "Marked done",
      run: async (w: InProgressWatch) => {
        await client.watches.done(w.id);
        return null;
      },
    },
  ];
  const all = picked.length === rows.length;
  const apply = async (action: BulkAction) => {
    setBusy(action.key);
    onResult(null);
    const done = new Map<string, Run | null>();
    const failed: string[] = [];
    for (const w of picked) {
      try {
        done.set(w.id, await action.run(w));
      } catch (err) {
        failed.push(`${w.issue ?? titleOf(inProgressFacts(w))}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    onDone(done);
    onSelect(picked.filter((w) => !done.has(w.id)).map((w) => w.id));
    onResult({ ok: `${action.verb} ${plural(done.size, "watch", "watches")}.`, failed });
    setBusy(null);
  };
  return (
    <div className="bulk">
      <div className="bulk-bar">
        <label className="bulk-all">
          <input
            type="checkbox"
            className="select-box"
            checked={all}
            ref={(el) => {
              if (el) el.indeterminate = picked.length > 0 && !all;
            }}
            onChange={() => onSelect(all ? [] : rows.map((w) => w.id))}
          />
          {picked.length > 0 ? `${picked.length} selected` : "Select all"}
        </label>
        {picked.length > 0 &&
          actions.map((a) => (
            <button key={a.key} type="button" className="secondary" disabled={busy !== null} onClick={() => apply(a)}>
              {busy === a.key ? "Working…" : a.label}
            </button>
          ))}
      </div>
    </div>
  );
}

function BulkMessage({ result }: { result: BulkResult }) {
  const failed = result.failed.length > 0;
  return (
    <div className={`bulk-result ${failed ? "state-error" : "state"}`} role={failed ? "alert" : "status"}>
      <p>{result.ok}</p>
      {failed && (
        <ul>
          {result.failed.map((f) => (
            <li key={f}>Failed: {f}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The done watches, and the closed issues that have no watch, newest first. The API picks the rows and
// their order, and sends the limit newest. Show more adds DONE_LIMIT to the limit, and the load keeps it.
export function DonePage() {
  const client = useClient();
  const [limit, setLimit] = useState(DONE_LIMIT);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string>();
  const state = useLive((): Promise<DoneRow[]> => client.done.list({ limit }), topicsOf("done"));
  const showMore = async () => {
    const next = Math.min(limit + DONE_LIMIT, DONE_MAX);
    setLoadingMore(true);
    setMoreError(undefined);
    try {
      const rows = await client.done.list({ limit: next });
      setLimit(next);
      // Also drops a load with the old limit that is still loading.
      state.update(() => rows);
    } catch (err) {
      setMoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };
  return (
    <PageBody title="Done" state={state} empty="Nothing is done yet." intro={<TeamStacksStillUp />}>
      {(rows) => (
        <>
          <ul className="stack">
            {rows.map((r) =>
              r.kind === "watch" ? (
                <li key={`watch-${r.watch.id}`}>
                  <DoneWatchCard watch={r.watch} />
                </li>
              ) : (
                <li key={`issue-${r.issue.key}`}>
                  <IssueCard issue={r.issue} />
                </li>
              ),
            )}
          </ul>
          {/* Fewer rows than the limit: the list has no more rows. */}
          {rows.length >= limit &&
            (limit < DONE_MAX ? (
              <>
                <p>
                  <button type="button" className="secondary" onClick={showMore} disabled={loadingMore}>
                    {loadingMore ? "Loading…" : "Show more"}
                  </button>
                </p>
                {moreError && (
                  <p className="state-error" role="alert">
                    Could not load more: {moreError}
                  </p>
                )}
              </>
            ) : (
              <p className="state">The {DONE_MAX} newest are shown.</p>
            ))}
        </>
      )}
    </PageBody>
  );
}

// One line for each team of the runners, each from the stacks report of the runner of its team (ADR 0033). With two
// teams or more, each line names its team. After a failed first load of the teams, only WT shows, and a status says
// why.
function TeamStacksStillUp() {
  const teams = useTeams();
  const failed = useTeamsFailed();
  return (
    <>
      {failed && (
        <p className="card-meta" role="status">
          Could not load the teams: only the stacks of WT show.
        </p>
      )}
      {teams.map((team) => (
        <TeamStacks key={team} team={team} named={teams.length > 1} />
      ))}
    </>
  );
}

function TeamStacks({ team, named }: { team: string; named: boolean }) {
  const client = useClient();
  const stacks = useLive(() => client.stacks.get({ team }), topicsOf("stacks"));
  return <StacksStillUp team={team} named={named} snapshot={stacks.data} error={stacks.error} />;
}

// The count of the stacks of done watches that are still up, for example in a target repo with no down target, so
// the sweep of ADR 0022 did not stop them. It links to the Stacks tab of the Ops page, which lists them. No line when
// the count is 0, or when the snapshot is old or missing: then the state of the stacks is unknown (ADR 0032).
// When the load fails with no data, or a fresh snapshot has an error, the count is unknown and is not 0: a line says
// so and links to the Stacks tab. When a refresh fails, the last data stays, as on the other pages: the line shows
// the count of that data while it is fresh. The link opens the Stacks tab of the team.
function StacksStillUp({ team, named, snapshot, error }: { team: string; named: boolean; snapshot?: Stacks; error?: Error }) {
  const now = useNow();
  const of = named ? ` of ${team}` : "";
  const unread = <StacksLine team={team}>Could not read the stacks{of}</StacksLine>;
  if (!snapshot) return error ? unread : null;
  if (!snapshot.reportedAt || stacksAreOld(snapshot.reportedAt, now)) return null;
  if (snapshot.error !== null) return unread;
  const count = snapshot.stacks.filter(doneStillUp).length;
  if (count === 0) return null;
  return (
    <StacksLine team={team}>
      {plural(count, "stack", "stacks")} of done watches{of} still up
    </StacksLine>
  );
}

// The Ops page opens WT with no team in the URL, so the link of WT has none.
function StacksLine({ team, children }: { team: string; children: ReactNode }) {
  const query = team === MAIN_TEAM ? "tab=stacks" : `team=${encodeURIComponent(team)}&tab=stacks`;
  return (
    <p className="stacks-up">
      <Link to={teamPath(team, `/ops?${query}`)}>{children}</Link>
    </p>
  );
}

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// The kinds of watches. An ops or a check watch has the kind of its run. Each other watch is an issue watch.
type WatchKind = "issue" | "ops" | "check";

// The facts that give a watch its title and its kind. A row of the In progress list and a done watch both have them.
// runKind: the kind of the first run. ops: the action of an ops watch, and the tag of its release.
type TitleFacts = Pick<InProgressWatch, "id" | "team" | "issue" | "issueTitle"> & {
  runKind: RunKind | null;
  ops: { action: OpsAction; tag: string | null } | null;
};

// An ops or a check watch has one run, so the newest run has the kind of the first.
const inProgressFacts = (watch: InProgressWatch): TitleFacts => ({
  ...watch,
  runKind: watch.latestRun?.kind ?? null,
  ops: watch.latestRun?.opsAction ? { action: watch.latestRun.opsAction, tag: null } : null,
});

const doneFacts = (watch: DoneWatch): TitleFacts => ({ ...watch, runKind: watch.firstRunKind });

function kindOf(watch: TitleFacts): WatchKind {
  if (watch.runKind === "ops") return "ops";
  if (watch.runKind === "check") return "check";
  return "issue";
}

// The label of the action of an op, for example "Restart the runner". A release with a tag names it.
function opsLabel(ops: TitleFacts["ops"]): string {
  if (!ops) return "Op";
  return ops.action === "release" && ops.tag ? `Release ${ops.tag}` : OPS_ACTIONS[ops.action];
}

// The title of a watch, from its kind: the issue title, or the label of an op or a check.
function titleOf(watch: TitleFacts): string {
  switch (kindOf(watch)) {
    case "ops":
      return opsLabel(watch.ops);
    case "check":
      return "Release check";
    case "issue":
      return watch.issueTitle || "Not synced from Linear yet";
  }
}

// The name of a watch row with a title line: the issue key and the title, as the link of the title line reads.
const cardName = (watch: TitleFacts) => `${watch.issue ?? "No issue"}: ${titleOf(watch)}`;

// The title of a watch row, on its header line after the issue key. It links to the watch.
function RowTitle({ watch }: { watch: TitleFacts }) {
  const name = watch.issue ?? "No issue";
  return (
    <h2 className="row-title">
      <Link to={watchPath(watch.id, watch.team)}>
        <span className="visually-hidden">{name}:</span> {titleOf(watch)}
      </Link>
    </h2>
  );
}

// The done runs of all runs, like the checks count of a GitHub PR. The color and the icon follow the status of the
// newest run.
function RunCount({ watch, run }: { watch: InProgressWatch; run: Run }) {
  return (
    <span className={`run-count run-count-${run.status}`}>
      <RunStatusIcon status={run.status} />
      <span aria-hidden="true">
        {watch.doneRuns}/{watch.runCount}
      </span>
      <span className="visually-hidden">
        {watch.doneRuns} of {watch.runCount} runs done, latest run {run.status}
      </span>
    </span>
  );
}

// One header line: what the watch is, how its runs go, and what it waits for from the user.
function InProgressCard({ watch }: { watch: InProgressWatch }) {
  const run = watch.latestRun;
  const facts = inProgressFacts(watch);
  return (
    <article className="row" aria-label={cardName(facts)}>
      <div className="card-meta">
        <IssueLink issue={watch.issue} />
        <RowTitle watch={facts} />
        {watch.issueStatus && (
          <span>
            <span className="visually-hidden">Linear status </span>
            {watch.issueStatus}
          </span>
        )}
        {run && <RunCount watch={watch} run={run} />}
        {run && <RunHeartbeat run={run} />}
        <span>
          <span className="visually-hidden">Started </span>
          <Time at={watch.createdAt} />
        </span>
        {watch.prUrl && <PrLink url={watch.prUrl} />}
        {watch.prUrl && watch.prMergedAt && <PrMergedBadge />}
        {watch.openQuestions > 0 && (
          <span className="badge badge-waiting">{plural(watch.openQuestions, "question that waits", "questions that wait")}</span>
        )}
        {watch.unfiledExtractions > 0 && (
          <span className="badge badge-unfiled">
            {plural(watch.unfiledExtractions, "unfiled extraction", "unfiled extractions")}
          </span>
        )}
        {watch.messageWaits && <span className="badge">message waits for the agent</span>}
      </div>
      {run?.status === "failed" && run.error && <p className="run-error">{run.error}</p>}
      {run && <HeldBy run={run} />}
      {run && <WaitsForPrs run={run} />}
      {run && <WaitsForCheck run={run} />}
    </article>
  );
}

const DONE_BADGES: Record<Exclude<WatchKind, "issue">, string> = { ops: "Ops", check: "Check" };

// The badge of a done issue watch: how it became done. The words of the watch-done event of the feed, shortened.
const DONE_HOW: Record<DoneHow, string> = {
  merge: "Closed on merge",
  run: "Closed at the end of the run",
  "left-team": "Closed: the issue left its team",
  "no-work": "Closed with no work left",
  user: "Marked done",
};

// A done watch: an issue watch has a full row, an ops or a check watch has one line.
function DoneWatchCard({ watch }: { watch: DoneWatch }) {
  const facts = doneFacts(watch);
  const kind = kindOf(facts);
  if (kind === "ops" || kind === "check") return <DoneLine watch={watch} facts={facts} kind={kind} />;
  return (
    <article className="row" aria-label={cardName(facts)}>
      <div className="card-meta">
        <IssueLink issue={watch.issue} />
        <RowTitle watch={facts} />
        {watch.issueStatus && (
          <span className="badge">
            <span className="visually-hidden">Linear status </span>
            {watch.issueStatus}
          </span>
        )}
        <span>{plural(watch.runCount, "run", "runs")}</span>
        {watch.doneAt && <DoneAt at={watch.doneAt} />}
        {watch.doneAt && <span>Took {formatDuration(watch.createdAt, watch.doneAt)}</span>}
        {watch.prUrl && <PrLink url={watch.prUrl} />}
        <span className={watch.doneHow === "merge" ? "badge badge-merged" : "badge badge-watch-done"}>{DONE_HOW[watch.doneHow]}</span>
      </div>
    </article>
  );
}

// One line for an ops or a check watch: its kind, its title with a link to the watch, the status of an op, and the
// done date. Many rows have the same title, so the name of the row has the done date too.
function DoneLine({ watch, facts, kind }: { watch: DoneWatch; facts: TitleFacts; kind: "ops" | "check" }) {
  const title = titleOf(facts);
  return (
    <article className="row card-line" aria-label={watch.doneAt ? `${title}, done ${formatDate(watch.doneAt)}` : title}>
      <p className="card-meta">
        <span className="badge">{DONE_BADGES[kind]}</span>
        <Link className="card-line-title" to={watchPath(watch.id, watch.team)}>
          {title}
        </Link>
        {watch.ops && (
          <span className={`badge badge-${watch.ops.status}`}>
            <span className="visually-hidden">Status </span>
            {watch.ops.status}
          </span>
        )}
        {watch.doneAt && <DoneAt at={watch.doneAt} />}
      </p>
    </article>
  );
}

function DoneAt({ at }: { at: string }) {
  return (
    <span>
      Done <Time at={at} />
    </span>
  );
}

function IssueCard({ issue }: { issue: DoneIssue }) {
  return (
    <article className="row" aria-label={issue.key}>
      <p className="card-meta">
        <IssueLink issue={issue.key} />
        <span className="badge">
          <span className="visually-hidden">Linear status </span>
          {issue.status}
        </span>
      </p>
      <p className="card-title">{issue.title}</p>
      {issue.prs.length > 0 && (
        <p className="run-links">
          {issue.prs.map((pr) => (
            <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer">
              {pr.title || pr.url}
            </a>
          ))}
        </p>
      )}
    </article>
  );
}
