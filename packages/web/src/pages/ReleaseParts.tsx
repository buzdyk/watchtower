import { useId } from "react";
import type { ReleaseTestFailure } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";

// The parts of the row of a release on the Ops page.

// The summary of the run of a release, closed at first. A release with no summary has no toggle: its run runs, or
// ended with no summary.
export function ReleaseSummary({ summary }: { summary: string | null }) {
  if (!summary) return null;
  return (
    <details className="release-summary">
      <summary>Summary</summary>
      <p className="run-summary">{summary}</p>
    </details>
  );
}

// The test files that failed in the test phase of op_resolve of a release (WT-1154). The release went on, and the
// supervisor filed an extraction for each file: the row gives its Linear issue once the runner filed it. The run
// summary names an extraction that the supervisor could not record or file. The visible label separates them from the
// PRs.
export function ReleaseTestFailures({ failures }: { failures: ReleaseTestFailure[] }) {
  const id = useId();
  if (failures.length === 0) return null;
  return (
    <>
      <p id={`${id}-tests`} className="release-list-label">
        Failed tests, filed as issues
      </p>
      <ul className="release-prs" aria-labelledby={`${id}-tests`}>
        {failures.map((f, i) => (
          <li key={`${f.extractionId ?? "none"}-${i}`}>
            <code>{f.file ?? `packages/${f.package}`}</code>{" "}
            {f.issue ? <IssueLink issue={f.issue} /> : <span className="issue">No issue yet</span>}
          </li>
        ))}
      </ul>
    </>
  );
}
