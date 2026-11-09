import { useState } from "react";
import { Link } from "react-router";
import {
  DONE_LIMIT,
  DONE_MAX,
  type DoneIssue,
  type DoneRow,
  type DoneWatch,
  type InProgressWatch,
  type OpsAction,
  type Run,
  type RunKind,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CheckoutLine } from "../components/CheckoutLine.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { PrMergedBadge } from "../components/PrMergedBadge.tsx";
import { RunStatusIcon } from "../components/RunStatusIcon.tsx";
import { formatDate, formatDuration } from "../time.ts";
import { type Live, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { OPS_ACTIONS } from "./OpsPage.tsx";
import { HeldBy, RunHeartbeat, stackIsOld, useStackNow, WaitsForCheck } from "./RunCard.tsx";
import { isChatWatch } from "./StartWatchForm.tsx";


// The sections of the watches that are not done. A watch with an issue is in the section of the kind
// of its newest run. A merge or an answer run works on the PR, so it is a handoff. A chat, with or without an issue,
// and a watch without an issue are in Chats.
export const STAGES = {
  scoping: { title: "Scoping", empty: "No watches in scoping." },
  dev: { title: "Dev", empty: "No watches in dev." },
  handoff: { title: "Handoff", empty: "No watches in handoff." },
  chats: { title: "Chats", empty: "No chats in progress." },
} as const;

export type Stage = keyof typeof STAGES;

// A run from before the kind was stored is an implementation run when it has a branch, as in the runner.
function stageOf(watch: InProgressWatch): Stage {
  if (!watch.issue || isChatWatch(watch)) return "chats";
  const run = watch.latestRun;
  const kind = run?.kind ?? (run?.branch ? "implementation" : "scoping");
  if (kind === "implementation") return "dev";
  if (kind === "handoff" || kind === "merge" || kind === "answer") return "handoff";
  return "scoping";
}

// The watches of one section that are not done, newest first. The API picks the rows and their order.
// Scoping runs and chats read the primary checkout, so their pages show its state.
export function StagePage({ stage }: { stage: Stage }) {
  const client = useClient();
  const state = useLive(
    async (): Promise<InProgressWatch[]> => (await client.inProgress.list()).filter((w) => stageOf(w) === stage),
    topicsOf("inProgress"),
  );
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
          {(stage === "scoping" || stage === "chats") && <CheckoutLine />}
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
              onDone={(ids) => state.update((list) => list.filter((w) => !ids.has(w.id)))}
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

type BulkAction = { key: string; label: string; verb: string; run: (id: string) => Promise<unknown> };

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
  // The watches that the action moved from the page.
  onDone: (ids: ReadonlySet<string>) => void;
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
            run: (id: string) => client.watches.startRun(id, { kind: "implementation", prompt: "" }),
          },
        ]
      : []),
    { key: "done", label: "Mark done", verb: "Marked done", run: (id: string) => client.watches.done(id) },
  ];
  const all = picked.length === rows.length;
  const apply = async (action: BulkAction) => {
    setBusy(action.key);
    onResult(null);
    const done = new Set<string>();
    const failed: string[] = [];
    for (const w of picked) {
      try {
        await action.run(w.id);
        done.add(w.id);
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
  const stacks = useLive(() => client.runs.stacks(), topicsOf("stacks"));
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
    <PageBody title="Done" state={state} empty="Nothing is done yet." intro={<StacksStillUp state={stacks} />}>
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

// The stacks of done watches that are still up, for example in a target repo with no down target, so the sweep
// of ADR 0022 did not stop them. The list only reads: the user stops a stack in a terminal. The list is not a
// live region: a screen reader does not announce a change of a stack.
function StacksStillUp({ state }: { state: Live<Run[]> }) {
  const { data, error } = state;
  if (error && !data) {
    return (
      <p className="state state-error" role="alert">
        Could not load the stacks still up: {error.message}
      </p>
    );
  }
  if (!data) return null;
  if (data.length === 0) {
    return error ? (
      <p className="state state-error" role="alert">
        Could not refresh the stacks still up: {error.message}
      </p>
    ) : null;
  }
  return (
    <section className="stacks-up" aria-labelledby="stacks-up-title">
      <h2 id="stacks-up-title" className="section-title">
        Stacks still up
      </h2>
      {error && (
        <p className="state state-error" role="alert">
          Could not refresh the stacks still up. Showing the last data.
        </p>
      )}
      <ul className="stack">
        {data.map((run) => (
          <li key={run.id}>
            <StackUpCard run={run} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function StackUpCard({ run }: { run: Run }) {
  const now = useStackNow();
  const stack = run.stack;
  if (!stack) return null;
  const at = stack.reportedAt;
  const running = (stack.services ?? []).filter((s) => s.state === "running").map((s) => s.name);
  return (
    <p className="card card-meta stack-up">
      <Link to={`/watches/${encodeURIComponent(run.watchId)}`}>{run.issue ?? "No issue"}</Link>
      <span>{run.kind ?? "from status"}</span>
      {stackIsOld(stack, now) ? (
        <span>
          Stack unknown since <time dateTime={at}>{formatDate(at)}</time>
        </span>
      ) : (
        <>
          <span>Running: {running.join(", ")}</span>
          <span>
            Reported <time dateTime={at}>{formatDate(at)}</time>
          </span>
        </>
      )}
    </p>
  );
}

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// The kinds of watches. An ops or a check watch has the kind of its run. A watch whose first run is a chat, or a watch
// without an issue, is a chat. Each other watch is an issue watch.
type WatchKind = "issue" | "chat" | "ops" | "check";

// The facts that give a watch its title and its kind. A row of the In progress list and a done watch both have them.
// runKind: the kind of the first run. ops: the action of an ops watch, and the tag of its release.
type TitleFacts = Pick<InProgressWatch, "id" | "issue" | "issueTitle" | "prompt"> & {
  runKind: RunKind | null;
  ops: { action: OpsAction; tag: string | null } | null;
};

// A chat takes only chat runs, and an ops or a check watch has one run, so the newest run has the kind of the first.
const inProgressFacts = (watch: InProgressWatch): TitleFacts => ({
  ...watch,
  runKind: watch.latestRun?.kind ?? null,
  ops: watch.latestRun?.opsAction ? { action: watch.latestRun.opsAction, tag: null } : null,
});

const doneFacts = (watch: DoneWatch): TitleFacts => ({ ...watch, runKind: watch.firstRunKind });

function kindOf(watch: TitleFacts): WatchKind {
  if (watch.runKind === "ops") return "ops";
  if (watch.runKind === "check") return "check";
  if (watch.runKind === "chat" || !watch.issue) return "chat";
  return "issue";
}

// The label of the action of an op, for example "Restart the runner". A release with a tag names it.
function opsLabel(ops: TitleFacts["ops"]): string {
  if (!ops) return "Op";
  return ops.action === "release" && ops.tag ? `Release ${ops.tag}` : OPS_ACTIONS[ops.action];
}

// The title of a watch, from its kind: the issue title, the first line of the prompt of a chat, or the label of an op.
function titleOf(watch: TitleFacts): string {
  switch (kindOf(watch)) {
    case "ops":
      return opsLabel(watch.ops);
    case "check":
      return "Release check";
    case "chat":
      return watch.prompt.trim().split("\n")[0] || "Chat";
    case "issue":
      return watch.issueTitle || "Not synced from Linear yet";
  }
}

// The name of a watch row with a title line: the issue key and the title, as the link of the title line reads.
// The title tells apart two chats without an issue.
const cardName = (watch: TitleFacts) => `${watch.issue ?? "No issue"}: ${titleOf(watch)}`;

// The title line of a watch row. It links to the watch.
function TitleLine({ watch }: { watch: TitleFacts }) {
  const name = watch.issue ?? "No issue";
  return (
    <h2 className="card-title">
      <Link to={`/watches/${encodeURIComponent(watch.id)}`}>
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

// One header line and one title line: what the watch is, how its runs go, and what it waits for from the user.
function InProgressCard({ watch }: { watch: InProgressWatch }) {
  const run = watch.latestRun;
  return (
    <article className="card" aria-label={cardName(inProgressFacts(watch))}>
      <p className="card-meta">
        <IssueLink issue={watch.issue} />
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
          <time dateTime={watch.createdAt}>{formatDate(watch.createdAt)}</time>
        </span>
        {watch.prUrl && <PrLink url={watch.prUrl} />}
        {watch.prUrl && watch.prMergedAt && <PrMergedBadge />}
        {watch.openQuestions > 0 && (
          <span className="badge badge-waiting">{plural(watch.openQuestions, "open question", "open questions")}</span>
        )}
        {watch.unfiledExtractions > 0 && (
          <span className="badge badge-unfiled">
            {plural(watch.unfiledExtractions, "unfiled extraction", "unfiled extractions")}
          </span>
        )}
        {watch.messageWaits && <span className="badge">message waits for the agent</span>}
      </p>
      <TitleLine watch={inProgressFacts(watch)} />
      {run?.status === "failed" && run.error && <p className="run-error">{run.error}</p>}
      {run && <HeldBy run={run} />}
      {run && <WaitsForCheck run={run} />}
    </article>
  );
}

const DONE_BADGES: Record<Exclude<WatchKind, "issue">, string> = { chat: "Chat", ops: "Ops", check: "Check" };

// A done watch: an issue watch or a chat has a full row, an ops or a check watch has one line.
function DoneWatchCard({ watch }: { watch: DoneWatch }) {
  const facts = doneFacts(watch);
  const kind = kindOf(facts);
  if (kind === "ops" || kind === "check") return <DoneLine watch={watch} facts={facts} kind={kind} />;
  const done = watch.doneAt && <DoneAt at={watch.doneAt} />;
  return (
    <article className="card" aria-label={cardName(facts)}>
      <p className="card-meta">
        <IssueLink issue={watch.issue} />
        {kind === "issue" ? (
          <>
            {watch.issueStatus && (
              <span className="badge">
                <span className="visually-hidden">Linear status </span>
                {watch.issueStatus}
              </span>
            )}
            {done}
            {/* A reopen and a later Mark done give a new doneAt, so the merge did not close the watch. */}
            {watch.doneAt && watch.mergeDoneAt === watch.doneAt ? (
              <span className="badge badge-merged">Closed on merge</span>
            ) : (
              <span className="badge badge-watch-done">Marked done</span>
            )}
          </>
        ) : (
          <>
            <span className="badge">{DONE_BADGES.chat}</span>
            {done}
          </>
        )}
        {watch.doneAt && <span>Took {formatDuration(watch.createdAt, watch.doneAt)}</span>}
        <span>{kind === "issue" ? plural(watch.runCount, "run", "runs") : plural(watch.messageCount, "message", "messages")}</span>
        {watch.prUrl && <PrLink url={watch.prUrl} />}
      </p>
      <TitleLine watch={facts} />
    </article>
  );
}

// One line for an ops or a check watch: its kind, its title with a link to the watch, the status of an op, and the
// done date. Many rows have the same title, so the name of the row has the done date too.
function DoneLine({ watch, facts, kind }: { watch: DoneWatch; facts: TitleFacts; kind: "ops" | "check" }) {
  const title = titleOf(facts);
  return (
    <article className="card card-line" aria-label={watch.doneAt ? `${title}, done ${formatDate(watch.doneAt)}` : title}>
      <p className="card-meta">
        <span className="badge">{DONE_BADGES[kind]}</span>
        <Link className="card-line-title" to={`/watches/${encodeURIComponent(watch.id)}`}>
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
      Done <time dateTime={at}>{formatDate(at)}</time>
    </span>
  );
}

function IssueCard({ issue }: { issue: DoneIssue }) {
  return (
    <article className="card" aria-label={issue.key}>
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
