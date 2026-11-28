import type { LinearCheck } from "@watchtower/contract";
import { useRunners } from "../runners.tsx";

// The check of LINEAR_TOKEN against the Linear team of the runner, from its last report. Nothing before the first
// load and for a team with no report. After a failed refresh, the line of the last load stays. The status stays
// in the row while a report exists, empty while it has no warning, so a screen reader reads a warning that a later
// report brings.
export function LinearLine({ team }: { team: string }) {
  const report = useRunners().live.data?.find((r) => r.team === team)?.report;
  if (!report) return null;
  const warning = report.linear && linearWarning(report.linear);
  return (
    <p className={warning ? "card-meta runner-linear runner-warn" : "card-meta runner-linear"}>
      {!warning && linearText(report.linear)}
      <span role="status">{warning}</span>
    </p>
  );
}

function linearText(linear: LinearCheck | null) {
  return linear ? `Linear: LINEAR_TOKEN reads the Linear team ${linear.key}.` : "Linear: unknown.";
}

function linearWarning(linear: LinearCheck) {
  switch (linear.problem) {
    case "team":
      return `Linear: LINEAR_TOKEN sees no Linear team ${linear.key}. The Linear team does not exist, or the token cannot read it. The runner syncs no issues.`;
    case "token":
      return "Linear: Linear refuses LINEAR_TOKEN. The runner syncs no issues.";
    default:
      return null;
  }
}
