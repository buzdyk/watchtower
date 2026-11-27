import type { PathSpan, WatchPath } from "@watchtower/contract";
import { KIND_NAMES } from "../processMap.ts";
import { formatDate, formatDuration } from "../time.ts";
import { useNow } from "../useLive.ts";

// The role of each state of the Path: the color of its bar, as the badges of the same status. A state that is not
// here, for example a Linear status of another team, keeps the neutral role.
const ROLES: Record<string, string> = {
  Queued: "attention",
  Running: "accent",
  Waiting: "attention",
  Interrupted: "severe",
  Done: "success",
  Failed: "danger",
  PrOpen: "accent",
  PrMerged: "done",
  PrClosed: "danger",
  "In Progress": "accent",
  "In Review": "attention",
  Scoping: "attention",
  Canceled: "danger",
};

// spans: null when the sync did not read the states of the issue yet.
type Lane = { key: string; label: string; partial: boolean; spans: PathSpan[] | null };

// The number of a GitHub PR URL, for example "PR #12". The URL as it is when it has no number.
const prLabel = (url: string) => {
  const n = /\/pull\/(\d+)/.exec(url)?.[1];
  return n ? `PR #${n}` : url;
};

export function pathLanes(path: WatchPath): Lane[] {
  return [
    ...(path.issue ? [{ key: "issue", label: `Issue ${path.issue.key}`, partial: false, spans: path.issue.spans }] : []),
    ...path.prs.map((pr) => ({ key: `pr-${pr.url}`, label: prLabel(pr.url), partial: false, spans: pr.spans })),
    ...path.runs.map((r) => ({ key: `run-${r.id}`, label: `${r.kind ? KIND_NAMES[r.kind] : "run"} run`, partial: r.partial, spans: r.spans })),
  ];
}

// The Path of a watch (WT-1051): a lane for its issue, each PR and each run, with a bar for each state. The width of a
// bar is in proportion to its time from the start of the watch to its end, or to now while the watch is open. A short
// bar keeps a floor of width (CSS), so that a span of a few seconds stays visible. A span before the start of the
// watch starts at the left edge. Each bar has the state and the time in it. On a narrow screen the lanes scroll
// sideways. now: the clock of the page, for an open watch and for a span with no end.
export function WatchPathView({ path, now }: { path: WatchPath; now: number }) {
  const lanes = pathLanes(path);
  const start = Date.parse(path.from);
  const times = lanes.flatMap((l) => (l.spans ?? []).flatMap((s) => [Date.parse(s.startedAt), ...(s.endedAt ? [Date.parse(s.endedAt)] : [])]));
  const end = Math.max(path.to ? Date.parse(path.to) : now, ...times, start + 1);
  const pct = (ms: number) => ((Math.min(Math.max(ms, start), end) - start) / (end - start)) * 100;
  if (lanes.length === 0) return <p className="state">The watch has no issue, PR or run yet.</p>;
  return (
    <div className="path">
      <p className="card-meta">
        From {formatDate(path.from)} to {path.to ? formatDate(path.to) : "now"} · {formatDuration(path.from, path.to ?? now)}
      </p>
      <div className="path-scroll">
        <ul className="path-lanes">
          {lanes.map((lane) => (
            <li key={lane.key} className="path-lane">
              <span className="path-label">
                {lane.label}
                {lane.partial && (
                  <>
                    {" "}
                    <span className="badge" title="A run from before the turn log: only its current status is known.">
                      partial
                    </span>
                  </>
                )}
              </span>
              {lane.spans === null ? (
                <span className="path-none">States not synced yet</span>
              ) : lane.spans.length === 0 ? (
                <span className="path-none">No states</span>
              ) : (
                <ol className="path-bars" aria-label={lane.label}>
                  {lane.spans.map((span, i) => {
                    const from = Date.parse(span.startedAt);
                    const to = span.endedAt ? Date.parse(span.endedAt) : end;
                    const time = formatDuration(span.startedAt, span.endedAt ?? end);
                    const range = `${formatDate(span.startedAt)} to ${span.endedAt ? formatDate(span.endedAt) : "now"}`;
                    return (
                      <li
                        key={`${span.state}-${span.startedAt}-${i}`}
                        className={`path-bar path-${ROLES[span.state] ?? "neutral"}`}
                        style={{ left: `${pct(from)}%`, width: `${pct(to) - pct(from)}%` }}
                        title={`${span.state} · ${time} · ${range}`}
                      >
                        <span className="path-state">{span.state}</span> <span className="path-time">{time}</span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// The Path on the clock of the page: a span with no end grows also when no load ends.
export function LivePath({ path }: { path: WatchPath }) {
  return <WatchPathView path={path} now={useNow()} />;
}
