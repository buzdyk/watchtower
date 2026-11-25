import { CircleAlert, GitPullRequestArrow, HeartCrack, Hourglass, type LucideIcon } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router";
import type { InProgressWatch, Sighting } from "@watchtower/contract";
import { kindName, prState, runStatusName, watchLabel, watchTitle } from "../processMap.ts";
import { STAGES, stageOf } from "../stages.ts";
import { liveRows, type LiveRow, type Mark, type MarkKind } from "../stuck.ts";
import { formatDate, formatDuration } from "../time.ts";
import { useNow } from "../useLive.ts";
import { RUN_STATUS_ICONS } from "../components/RunStatusIcon.tsx";
import { RunHeartbeat } from "./RunCard.tsx";
import { watchPath } from "../owner.ts";
import { teamPath, useTeam } from "../team.tsx";

// One icon for each mark, so the mark does not show by color only (WCAG 1.4.1). A mark of a run status has the icon of
// the status.
export const MARK_ICONS: Record<MarkKind, LucideIcon> = {
  interrupted: RUN_STATUS_ICONS.interrupted,
  failed: RUN_STATUS_ICONS.failed,
  "stale-heartbeat": HeartCrack,
  "waits-long": Hourglass,
  "pr-no-handoff": GitPullRequestArrow,
  "not-in-spec": CircleAlert,
};

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// The live work at the top of the Process page: one row for each watch that is not done, the stuck ones first. It
// reads the data of the page and the clock of the page, so a mark and a time in a status change also when no load
// ends. The rows have no actions: the Watches pages have them. stale: the last load failed, so the data is old. Then
// the rows get no marks of time: the sort, the Only stuck filter, the count of the rows and the Marks cells all read the
// marks of liveRows, and the Newest run cells show no heartbeat icon.
export function LiveWork({ watches, sightings, stale }: { watches: InProgressWatch[]; sightings: Sighting[]; stale: boolean }) {
  const pageTeam = useTeam();
  const now = useNow();
  const id = useId();
  const [team, setTeam] = useState<string | null>(null);
  const [onlyStuck, setOnlyStuck] = useState(false);
  const teams = [...new Set(watches.map((w) => w.team))].sort();
  // A team that has no watch now shows all the teams.
  const picked = team !== null && teams.includes(team) ? team : null;
  const rows = liveRows(
    watches.filter((w) => picked === null || w.team === picked),
    stale ? null : now,
  ).filter((r) => !onlyStuck || r.marks.length > 0);
  const open = sightings.filter((s) => s.status === "open").length;

  return (
    <section className="live-work" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Live work</h2>
      <div className="live-bar">
        <Link to={teamPath(pageTeam, "/inbox/routing")}>{plural(open, "open sighting", "open sightings")}</Link>
        {watches.length > 0 && (
          <>
            {teams.length > 1 && (
              <label>
                Team{" "}
                <select value={picked ?? ""} onChange={(e) => setTeam(e.target.value || null)}>
                  <option value="">All teams</option>
                  {teams.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <input type="checkbox" checked={onlyStuck} onChange={(e) => setOnlyStuck(e.target.checked)} /> Only stuck
            </label>
          </>
        )}
      </div>
      {/* The count of the rows, for a screen reader: a filter changes the rows with no other announcement. */}
      <p role="status" className="visually-hidden">
        {watches.length > 0 && `${rows.length} of ${plural(watches.length, "watch", "watches")}`}
      </p>
      {watches.length === 0 ? (
        <p className="state">No live work.</p>
      ) : rows.length === 0 ? (
        <p className="state">Nothing is stuck.</p>
      ) : (
        <table className="live-table">
          <caption>Each watch that is not done, the stuck ones first, then the oldest status first.</caption>
          <thead>
            <tr>
              <th scope="col">Watch</th>
              <th scope="col">Stage</th>
              <th scope="col">Issue</th>
              <th scope="col">Newest run</th>
              <th scope="col">PR</th>
              <th scope="col">Marks</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <LiveRowView key={row.watch.id} row={row} now={now} stale={stale} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// A row of the table. A narrow screen shows it as a card: each cell names its column. stale: the data is old, so the
// row shows no heartbeat icon: the icon reads the clock of the page.
function LiveRowView({ row, now, stale }: { row: LiveRow; now: number; stale: boolean }) {
  const { watch, marks } = row;
  const run = watch.latestRun;
  const pr = prState(watch);
  // The time since the PR got its state: the open time of an open PR, the merge time of a merged PR.
  const prAt = pr === "merged" ? watch.prMergedAt : watch.prOpenedAt;
  const title = watchTitle(watch);
  return (
    <tr className={marks.length > 0 ? "live-stuck" : undefined}>
      <td data-label="Watch" className="live-watch">
        <Link to={watchPath(watch.id, watch.team)}>{watchLabel(watch)}</Link>{" "}
        <span className="live-title" title={title}>
          {title}
        </span>
      </td>
      <td data-label="Stage">{STAGES[stageOf(watch)].title}</td>
      <td data-label="Issue">{watch.issue ? (watch.issueStatus ?? "Not synced") : "No issue"}</td>
      <td data-label="Newest run" className="live-run">
        {run ? (
          <>
            {kindName(run)} · {runStatusName(run)} · <Since at={run.statusAt} now={now} />
            {!stale && (
              <>
                {" "}
                <RunHeartbeat run={run} />
              </>
            )}
          </>
        ) : (
          "No run"
        )}
      </td>
      <td data-label="PR" className="live-pr">
        {pr === null ? (
          "None"
        ) : (
          <>
            {pr === "open" ? "Open" : "Merged"}
            {prAt && (
              <>
                {" · "}
                <Since at={prAt} now={now} />
              </>
            )}
          </>
        )}
      </td>
      <td data-label="Marks">
        {marks.length === 0 ? <span className="live-none">None</span> : <Marks marks={marks} />}
      </td>
    </tr>
  );
}

// The time from a moment to now, for example "2h 5m".
function Since({ at, now }: { at: string; now: number }) {
  return (
    <time dateTime={at} title={formatDate(at)}>
      {formatDuration(at, now)}
    </time>
  );
}

function Marks({ marks }: { marks: Mark[] }) {
  return (
    <ul className="live-marks">
      {marks.map((m) => {
        const Icon = MARK_ICONS[m.kind];
        return (
          <li key={`${m.kind}-${m.text}`} className={`live-mark live-mark-${m.kind}`}>
            <Icon className="icon" size={14} aria-hidden="true" focusable="false" />
            {m.text}
          </li>
        );
      })}
    </ul>
  );
}
