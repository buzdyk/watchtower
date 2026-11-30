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

// The state of the extraction of a failed test file with no issue. "No issue yet" only while the runner files it.
export function failureState({ extraction }: ReleaseTestFailure): string {
  if (!extraction) return "No extraction";
  if (extraction.status === "dropped") return "Dropped";
  if (extraction.status !== "unfiled") return extraction.status === "fixing" ? "Fixing" : extraction.status === "fixed" ? "Fixed" : "Filed";
  if (extraction.filing) return "No issue yet";
  return extraction.error ? `Not filed: ${extraction.error}` : "Not filed";
}

// The test files that failed in the test phase of op_resolve of a release (WT-1154). The supervisor did not stop the
// release for them, and filed an extraction for each file: the row gives its Linear issue once the runner filed it,
// else the state of the extraction. The run summary gives the error of an extraction that the supervisor could not
// record or file. A package whose test command did not run (notRun) has a row "tests did not run". The visible label
// separates them from the PRs, and names the tests that did not run only when there are some. It does not say that
// each row is filed: a row can be not filed, dropped or have no extraction.
export function ReleaseTestFailures({ failures }: { failures: ReleaseTestFailure[] }) {
  const id = useId();
  if (failures.length === 0) return null;
  return (
    <>
      <p id={`${id}-tests`} className="release-list-label">
        {failures.some((f) => f.notRun) ? "Failed tests and tests that did not run" : "Failed tests"}
      </p>
      <ul className="release-prs" aria-labelledby={`${id}-tests`}>
        {failures.map((f, i) => (
          <li key={`${f.extractionId ?? "none"}-${i}`}>
            <code className="release-test-path">{f.file ?? `packages/${f.package}`}</code>
            {f.notRun ? ": tests did not run" : ""}{" "}
            <span className="release-test-state">{f.issue ? <IssueLink issue={f.issue} /> : <span className="issue">{failureState(f)}</span>}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
