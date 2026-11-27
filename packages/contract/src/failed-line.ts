// The first line of the summary of a failed release. The supervisor writes it, and the Ops page shows it.
// With a failed step: "Failed at <step>: <cause>. Next: <next step>." With no failed step: "Failed: <cause>. Open
// the watch for the cause." The cause and the next step are clauses: one line, with no end period.

// The start of the line: the failed step, or "Failed: " with no failed step.
export function failedReleasePrefix(step: string | null): string {
  return step ? `Failed at ${step}: ` : "Failed: ";
}

// The line of a failed release. next: the next step, only with a failed step.
export function failedReleaseLine(step: string | null, cause: string, next: string): string {
  return step ? `${failedReleasePrefix(step)}${cause}. Next: ${next}.` : `${failedReleasePrefix(null)}${cause}. Open the watch for the cause.`;
}

// The line of a failed release, from the first line of its summary, and the failed step in it. Null when the first
// line is not a line of a failed release, for example in the summary of a release before WT-1037.
export function readFailedReleaseLine(summary: string | null): { line: string; step: string | null } | null {
  const line = summary?.split("\n", 1)[0] ?? "";
  if (line.startsWith(failedReleasePrefix(null))) return { line, step: null };
  const at = /^Failed at (.+?): /.exec(line);
  return at ? { line, step: at[1]! } : null;
}
