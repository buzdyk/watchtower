import { ACTIVITY_LIST_LIMIT, type Activity, type Run } from "@watchtower/contract";
import { scrollBox } from "../components/scrollBox.ts";
import { formatDate, formatMs, formatTime } from "../time.ts";

const EVENTS: Record<Exclude<Activity["kind"], "tool">, string> = {
  stop: "Turn ended",
  "subagent-start": "Subagent started",
  "subagent-stop": "Subagent ended",
};

// The label and the row class of each result of a tool call. The push gate denies a call before the tool runs.
const RESULTS: Record<NonNullable<Activity["status"]>, { label: string; className?: string }> = {
  ok: { label: "OK" },
  error: { label: "Failed", className: "activity-failed" },
  denied: { label: "Denied", className: "activity-denied" },
};

// The activity of the runs of a watch, newest first: each tool call, each end of a turn, and the start
// and end of each subagent. With more than one run, each row tells its run. runs is undefined when the
// watch has not loaded.
export function ActivityList({ activity, runs }: { activity: Activity[]; runs: Run[] | undefined }) {
  if (activity.length === 0) return <p className="state">No activity yet.</p>;
  // A run from before watches has no kind. The runner picks its kind from the status of the issue.
  const runLabels = new Map((runs ?? []).map((r, i) => [r.id, `${i + 1}. ${r.kind ?? "from status"}`]));
  const manyRuns = new Set(activity.map((a) => a.runId)).size > 1;
  return (
    <>
      {activity.length >= ACTIVITY_LIST_LIMIT && (
        <p className="activity-note">The newest {ACTIVITY_LIST_LIMIT} events.</p>
      )}
      {/* The table can be wider than a phone screen, so its box is always a tab stop. The table has the name
          "Activity", so the box has a different name: a screen reader does not read the same name two times. */}
      <div className="activity-table" {...scrollBox("Scroll box", "region")}>
        <table aria-label="Activity">
          <thead>
            <tr>
              <th scope="col">Time</th>
              {manyRuns && <th scope="col">Run</th>}
              <th scope="col">Agent</th>
              <th scope="col">Event</th>
              <th scope="col">Result</th>
              <th scope="col">Duration</th>
            </tr>
          </thead>
          <tbody>
            {activity.map((a) => (
              <tr key={a.id} className={a.status ? RESULTS[a.status].className : undefined}>
                <td>
                  <time dateTime={a.at} title={formatDate(a.at)}>
                    {formatTime(a.at)}
                  </time>
                </td>
                {manyRuns && <td>{runLabels.get(a.runId) ?? unknownRun(a.runId, runs !== undefined)}</td>}
                <td>{a.agent ? a.agent.type || "Subagent" : "Main"}</td>
                <td>
                  {a.kind === "tool" ? (
                    <>
                      <strong>{a.tool}</strong>
                      {a.summary && (
                        <>
                          {" "}
                          <code>{a.summary}</code>
                        </>
                      )}
                    </>
                  ) : (
                    EVENTS[a.kind]
                  )}
                </td>
                <td>{a.status ? RESULTS[a.status].label : ""}</td>
                <td>{a.durationMs === null ? "" : formatMs(a.durationMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// The label of a run that the watch does not list. When the watch has loaded, the run is new: the load of
// the watch can come after the load of the activity. When the watch has not loaded, nothing tells.
function unknownRun(runId: string, watchLoaded: boolean): string {
  return `${watchLoaded ? "New run" : "Run"} ${runId.slice(0, 8)}`;
}
