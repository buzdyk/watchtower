import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { Issue, StartKind, Suggestion, SuggestionItem, Watch } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";

// What the cards need besides the list: the synced issues, and the watch that is not done of each issue.
export type PickFacts = { issues: Map<string, Issue>; openWatches: Map<string, Watch> };

// Throws when the issues or the watches do not load.
export async function loadPickFacts(client: WebClient): Promise<PickFacts> {
  const [issues, watches] = await Promise.all([client.issues.list(), client.watches.list()]);
  const openWatches = new Map<string, Watch>();
  // Newest first, so the first watch of an issue is its newest.
  for (const w of watches) if (w.issue && !w.doneAt && !openWatches.has(w.issue)) openWatches.set(w.issue, w);
  return { issues: new Map(issues.map((i) => [i.key, i])), openWatches };
}

// The Linear status of an issue that waits for work, and the kind of the watch that starts it.
const START: Record<string, { kind: StartKind; label: string }> = {
  Backlog: { kind: "scoping", label: "Start scoping" },
  Scoping: { kind: "scoping", label: "Start scoping" },
  Todo: { kind: "implementation", label: "Start dev" },
};

type ListProps = {
  suggestion: Suggestion;
  // Null when no load gave facts. The cards then show the key and the summary only.
  facts: PickFacts | null;
  // True when the facts did not load and no earlier load gave facts.
  failed: boolean;
  // Gets the watch that a card started.
  onStarted: (watch: Watch) => void;
};

// An issue list of the agent, one card for each item, in the order of the agent.
export function SuggestionList({ suggestion, facts, failed, onStarted }: ListProps) {
  return (
    <section className="card suggestions" aria-label={`Suggested issues, ${formatDate(suggestion.createdAt)}`}>
      <p className="card-meta">
        <span>Agent</span>
        <time dateTime={suggestion.createdAt}>{formatDate(suggestion.createdAt)}</time>
        <span>Suggested issues</span>
      </p>
      {!facts && failed && (
        <p className="state state-error" role="alert">
          Could not load the issues. The cards show the key and the summary only.
        </p>
      )}
      <ol className="stack">
        {suggestion.items.map((item, i) => (
          <li key={`${i}-${item.issue}`}>
            <SuggestionCard
              item={item}
              issue={facts?.issues.get(item.issue) ?? null}
              openWatch={facts?.openWatches.get(item.issue) ?? null}
              onStarted={onStarted}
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
  onStarted: (watch: Watch) => void;
};

// A watch that is not done gets a link, not a button. onStarted makes a started watch such a watch at
// once, on each card of the issue, so a second click starts nothing. An issue that the store does not
// have, or whose status does not wait for work, gets no button. The link of a started watch gets the focus.
function SuggestionCard({ item, issue, openWatch: watch, onStarted }: CardProps) {
  const client = useClient();
  const link = useRef<HTMLAnchorElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusLink, setFocusLink] = useState(false);
  const start = issue && !watch ? START[issue.status] : undefined;
  useEffect(() => {
    if (!focusLink || !watch) return;
    link.current?.focus();
    setFocusLink(false);
  }, [focusLink, watch]);
  // A watch of the issue makes the error old: a 409 means that another start came first. The error goes, so it
  // does not come back when that watch is done.
  useEffect(() => {
    if (watch) setError(null);
  }, [watch]);

  const onStart = async (kind: StartKind) => {
    setSending(true);
    setError(null);
    try {
      onStarted((await client.watches.create({ issue: item.issue, kind })).watch);
      setFocusLink(true);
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
          <Link ref={link} to={`/watches/${encodeURIComponent(watch.id)}`}>Go to the watch of {item.issue}</Link>
        </p>
      )}
      {start && (
        <div className="actions">
          <button type="button" className="secondary" disabled={sending} onClick={() => onStart(start.kind)}>
            {sending ? "Starting…" : start.label}
          </button>
        </div>
      )}
      {error && !watch && (
        <p className="state-error" role="alert">
          Could not start the watch: {error}
        </p>
      )}
    </article>
  );
}
