import { useState } from "react";
import { Link } from "react-router";
import type { Issue, StartKind, Suggestion, SuggestionItem, Watch } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";

// What the cards need besides the list: the synced issues, and the watch that is not done of each issue.
export type PickFacts = { issues: Map<string, Issue>; openWatches: Map<string, Watch> };

// Null when the facts did not load. The cards then show the key and the summary only.
export async function loadPickFacts(client: WebClient): Promise<PickFacts | null> {
  try {
    const [issues, watches] = await Promise.all([client.issues.list(), client.watches.list()]);
    const openWatches = new Map<string, Watch>();
    // Newest first, so the first watch of an issue is its newest.
    for (const w of watches) if (w.issue && !w.doneAt && !openWatches.has(w.issue)) openWatches.set(w.issue, w);
    return { issues: new Map(issues.map((i) => [i.key, i])), openWatches };
  } catch {
    return null;
  }
}

// The Linear status of an issue that waits for work, and the kind of the watch that starts it.
const START: Record<string, { kind: StartKind; label: string }> = {
  Backlog: { kind: "scoping", label: "Start scoping" },
  Scoping: { kind: "scoping", label: "Start scoping" },
  Todo: { kind: "implementation", label: "Start dev" },
};

// An issue list of the agent, one card for each item, in the order of the agent.
export function SuggestionList({ suggestion, facts }: { suggestion: Suggestion; facts: PickFacts | null }) {
  return (
    <section className="card suggestions" aria-label="Suggested issues">
      <p className="card-meta">
        <span>Agent</span>
        <time dateTime={suggestion.createdAt}>{formatDate(suggestion.createdAt)}</time>
        <span>Suggested issues</span>
      </p>
      <ol className="stack">
        {suggestion.items.map((item, i) => (
          <li key={`${i}-${item.issue}`}>
            <SuggestionCard
              item={item}
              issue={facts?.issues.get(item.issue) ?? null}
              openWatch={facts?.openWatches.get(item.issue) ?? null}
            />
          </li>
        ))}
      </ol>
    </section>
  );
}

type CardProps = {
  item: SuggestionItem;
  // Null when the store has no row for the key.
  issue: Issue | null;
  openWatch: Watch | null;
};

// A watch that is not done gets a link, not a button. A started watch is such a watch at once, so a
// second click starts nothing. An issue that the store does not have, or whose status does not wait
// for work, gets no button.
function SuggestionCard({ item, issue, openWatch }: CardProps) {
  const client = useClient();
  const [started, setStarted] = useState<Watch | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const watch = started ?? openWatch;
  const start = issue && !watch ? START[issue.status] : undefined;

  const onStart = async (kind: StartKind) => {
    setSending(true);
    setError(null);
    try {
      setStarted((await client.watches.create({ issue: item.issue, kind })).watch);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="card suggestion" aria-label={`${item.issue} suggestion`}>
      <p className="card-meta">
        <IssueLink issue={item.issue} />
        {issue && <span className="sighting-title">{issue.title}</span>}
        {issue && <span>{issue.status}</span>}
      </p>
      <p className="message-text">{item.summary}</p>
      {watch && (
        <p className="actions">
          <Link to={`/watches/${encodeURIComponent(watch.id)}`}>Go to the watch of {item.issue}</Link>
        </p>
      )}
      {start && (
        <div className="actions">
          <button type="button" className="secondary" disabled={sending} onClick={() => onStart(start.kind)}>
            {sending ? "Starting…" : start.label}
          </button>
        </div>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not start the watch: {error}
        </p>
      )}
    </article>
  );
}
