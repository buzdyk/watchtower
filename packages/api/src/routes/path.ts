import { and, asc, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import type { PathSpan, RunStatus, WatchPath } from "@watchtower/contract";
import { first, type Reader } from "../db/index.ts";
import { issues, issueStatusSpans, runs, runTurns, watchPrs } from "../db/schema.ts";
import { requireWatch } from "../store/watches.ts";

// The Path of a watch (WT-1051): a lane for its issue, each PR of its PR log and each of its runs, with the time in
// each state. The PR and the run states have the names of the spec (processMap.json in the web app), so the Path and
// the Process diagrams read the same.

const RUN_STATES: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  interrupted: "Interrupted",
  done: "Done",
  failed: "Failed",
};

// The name of a span with no Linear state (IssueStatusSpan.status null).
const NO_STATUS = "Unknown";

type Pr = { url: string; openedAt: string; mergedAt: string | null; closedAt: string | null };

// PrOpen from openedAt, then PrMerged from mergedAt or PrClosed from closedAt. A merge wins over a close. The log keeps
// only the last close: a PR that opened again has a null closedAt, so it is in PrOpen. The runner checks only the PR of
// the watch, so a replaced PR (replacedAt not null) with no merge and no close is in PrOpen to replacedAt, then in an
// Unknown state. An end at or before openedAt gives one span of the end state from openedAt: the close and the merge
// times come from GitHub, and openedAt can be the time that the user set the PR in the web app, after the close or the merge.
export function prSpans(pr: Pr, replacedAt: string | null = null): PathSpan[] {
  const end = pr.mergedAt
    ? { state: "PrMerged", at: pr.mergedAt }
    : pr.closedAt
      ? { state: "PrClosed", at: pr.closedAt }
      : replacedAt
        ? { state: NO_STATUS, at: replacedAt }
        : null;
  if (!end) return [{ state: "PrOpen", startedAt: pr.openedAt, endedAt: null }];
  if (Date.parse(end.at) <= Date.parse(pr.openedAt)) return [{ state: end.state, startedAt: pr.openedAt, endedAt: null }];
  return [
    { state: "PrOpen", startedAt: pr.openedAt, endedAt: end.at },
    { state: end.state, startedAt: end.at, endedAt: null },
  ];
}

type Turn = { queuedAt: string; startedAt: string; endedAt: string | null; endStatus: RunStatus | null };
type RunRow = { status: RunStatus; createdAt: string; statusAt: string; claimedAt: string | null };

// Each turn: Queued from queuedAt to startedAt, Running to endedAt, then its end status to the queuedAt of the next turn,
// or open after the last turn. A run that left the end status of its last turn with no new turn has its current status
// from its statusAt. A run with no turns and no claim is Queued from its createdAt, then in its current status from its
// statusAt, for example after a cancel. A run with no turns and a claim is from before the turn log (WT-953): one span
// of its current status from its statusAt, and partial.
export function runSpans(run: RunRow, turns: Turn[]): { spans: PathSpan[]; partial: boolean } {
  if (turns.length === 0) {
    if (run.claimedAt !== null) return { spans: [{ state: RUN_STATES[run.status], startedAt: run.statusAt, endedAt: null }], partial: true };
    if (run.status === "queued") return { spans: [{ state: "Queued", startedAt: run.createdAt, endedAt: null }], partial: false };
    return {
      spans: [
        { state: "Queued", startedAt: run.createdAt, endedAt: run.statusAt },
        { state: RUN_STATES[run.status], startedAt: run.statusAt, endedAt: null },
      ],
      partial: false,
    };
  }
  const spans: PathSpan[] = [];
  turns.forEach((turn, i) => {
    spans.push({ state: "Queued", startedAt: turn.queuedAt, endedAt: turn.startedAt });
    spans.push({ state: "Running", startedAt: turn.startedAt, endedAt: turn.endedAt });
    if (turn.endedAt === null || turn.endStatus === null) return;
    spans.push({ state: RUN_STATES[turn.endStatus], startedAt: turn.endedAt, endedAt: turns[i + 1]?.queuedAt ?? null });
  });
  const last = spans.at(-1)!;
  const current = RUN_STATES[run.status];
  if (last.endedAt === null && last.state !== current && Date.parse(run.statusAt) > Date.parse(last.startedAt)) {
    last.endedAt = run.statusAt;
    spans.push({ state: current, startedAt: run.statusAt, endedAt: null });
  }
  return { spans, partial: false };
}

// The replacedAt of a PR of the log that is not the PR of the watch: the openedAt of the next PR when it is after the
// openedAt of this PR. Else the log has no time of the change (for example a move back to an earlier PR, or to a PR with
// an earlier openedAt), so it is the openedAt of this PR.
function replacedAtOf(pr: Pr, next: Pr | undefined): string {
  return next && Date.parse(next.openedAt) > Date.parse(pr.openedAt) ? next.openedAt : pr.openedAt;
}

// The status spans of the issue that end after from, and start before to on a done watch. Null when the sync did not
// read the spans of the issue yet, or has no row of the issue.
async function issueSpans(store: Reader, key: string, from: string, to: string | null): Promise<PathSpan[] | null> {
  const row = await first(store.select({ spansReadAt: issues.spansReadAt }).from(issues).where(eq(issues.key, key)).limit(1));
  if (!row?.spansReadAt) return null;
  const spans = await store
    .select({ status: issueStatusSpans.status, startedAt: issueStatusSpans.startedAt, endedAt: issueStatusSpans.endedAt })
    .from(issueStatusSpans)
    .where(
      and(
        eq(issueStatusSpans.issue, key),
        or(isNull(issueStatusSpans.endedAt), gt(issueStatusSpans.endedAt, from)),
        to ? lt(issueStatusSpans.startedAt, to) : undefined,
      ),
    )
    .orderBy(asc(issueStatusSpans.n));
  return spans.map((s) => ({ state: s.status ?? NO_STATUS, startedAt: s.startedAt, endedAt: s.endedAt }));
}

export async function watchPath(store: Reader, id: string): Promise<WatchPath> {
  const watch = await requireWatch(store, id);
  const issue = watch.issue ? { key: watch.issue, spans: await issueSpans(store, watch.issue, watch.createdAt, watch.doneAt) } : null;
  const prs = await store
    .select({ url: watchPrs.url, openedAt: watchPrs.openedAt, mergedAt: watchPrs.mergedAt, closedAt: watchPrs.closedAt })
    .from(watchPrs)
    .where(eq(watchPrs.watchId, watch.id))
    .orderBy(asc(watchPrs.openedAt), asc(watchPrs.seq));
  const runRows = await store
    .select({
      id: runs.id,
      kind: runs.kind,
      status: runs.status,
      createdAt: runs.createdAt,
      statusAt: runs.statusAt,
      claimedAt: runs.claimedAt,
    })
    .from(runs)
    .where(eq(runs.watchId, watch.id))
    .orderBy(asc(runs.createdAt), asc(runs.seq));
  const turnRows = runRows.length
    ? await store
        .select({
          runId: runTurns.runId,
          queuedAt: runTurns.queuedAt,
          startedAt: runTurns.startedAt,
          endedAt: runTurns.endedAt,
          endStatus: runTurns.endStatus,
        })
        .from(runTurns)
        .where(inArray(runTurns.runId, runRows.map((r) => r.id)))
        .orderBy(asc(runTurns.runId), asc(runTurns.n))
    : [];
  const turnsOf = new Map<string, Turn[]>();
  for (const t of turnRows) turnsOf.set(t.runId, [...(turnsOf.get(t.runId) ?? []), t]);
  return {
    from: watch.createdAt,
    to: watch.doneAt,
    issue,
    prs: prs.map((pr, i) => ({ url: pr.url, spans: prSpans(pr, pr.url === watch.prUrl ? null : replacedAtOf(pr, prs[i + 1])) })),
    runs: runRows.map((r) => ({ id: r.id, kind: r.kind, ...runSpans(r, turnsOf.get(r.id) ?? []) })),
  };
}
