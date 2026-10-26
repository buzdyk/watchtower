import { type IssueBlocker, isClosed } from "@watchtower/contract";
import { IssueLink } from "./IssueLink.tsx";

// The status of a blocker: "open", or the closed status, for example Done or Canceled. A closed blocker
// with no status name from Linear shows "closed".
export const blockerStatus = (blocker: IssueBlocker) => (isClosed(blocker) ? blocker.status || "closed" : "open");

// The issues that block the issue, each with its key and its status, also a blocker of a team that Watch
// Tower does not store. No blockers: nothing shows.
export function Blockers({ blockers }: { blockers: IssueBlocker[] }) {
  if (!blockers.length) return null;
  return (
    <div className="card-meta blockers">
      <span aria-hidden="true">Blocked by</span>
      <ul aria-label="Blocked by">
        {blockers.map((b) => (
          <li key={b.key}>
            <IssueLink issue={b.key} />{" "}
            <span className={`badge ${isClosed(b) ? "badge-done" : "badge-waiting"}`}>{blockerStatus(b)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
