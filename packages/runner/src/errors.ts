import { ApiRequestError, RUN_IS_STOPPED, type UnreadableRunError } from "@watchtower/contract";

const BRIEF_MAX = 500;

export function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// The 409 of a write to a run that the user stopped.
export function isStopped(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status === 409 && err.message === RUN_IS_STOPPED;
}

// The first line of the text that is not blank, with a maximum of BRIEF_MAX characters. A 5xx page
// from a proxy can put a long HTML body into the error. The card and the status element show the
// error, so it stays short.
export function brief(text: string, empty = "The filing failed with no error text."): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  if (line === "") return empty;
  return line.length > BRIEF_MAX ? `${line.slice(0, BRIEF_MAX - 1)}…` : line;
}

// The parse error of the claimed run on one line, for example "id: Invalid input: expected string".
export function unparsed(err: UnreadableRunError): string {
  return `The claimed run ${err.runId ?? "without an ID"} does not parse: ${parseIssues(err)}`;
}

// The error of a run that does not parse, on one line, for a log.
export function unreadableLine(err: UnreadableRunError, runId = err.runId): string {
  return `The run ${runId ?? "without an ID"} does not parse: ${parseIssues(err)}`;
}

// The kind of the raw run that does not parse, or null when it has no kind of type string.
export function rawKind(err: UnreadableRunError): string | null {
  const kind = err.raw !== null && typeof err.raw === "object" ? (err.raw as { kind?: unknown }).kind : undefined;
  return typeof kind === "string" ? kind : null;
}

function parseIssues(err: UnreadableRunError): string {
  return err.parseError.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
}
