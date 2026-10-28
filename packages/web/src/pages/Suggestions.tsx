import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiRequestError, isClosed, type Issue, type StartKind, type Suggestion, type SuggestionItem, type Watch } from "@watchtower/contract";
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
  // The watch of the chat.
  watchId: string;
  // Null when no load gave facts. The cards then show the key and the summary only. The chat shows the note of a
  // failed load, one for all the lists.
  facts: PickFacts | null;
  // Gets the watch that a card started.
  onStarted: (watch: Watch) => void;
  // Links the issue to the watch of the chat. Null when that watch has an issue or is done.
  onLink: ((issue: string) => Promise<void>) | null;
};

// An issue list of the agent, one card for each item, in the order of the agent.
export function SuggestionList({ suggestion, watchId, facts, onStarted, onLink }: ListProps) {
  return (
    <section className="card suggestions" aria-label={`Suggested issues, ${formatDate(suggestion.createdAt)}`}>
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
              facts={facts}
              chatWatchId={watchId}
              onStarted={onStarted}
              onLink={onLink}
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
  // Each load of the facts gives a new object.
  facts: PickFacts | null;
  // The watch of the chat. A card of its own issue tells so and gets no link to the page that shows it.
  chatWatchId: string;
  onStarted: (watch: Watch) => void;
  onLink: ((issue: string) => Promise<void>) | null;
};

// A watch of the issue that is not done gets a link or a line, not a button. onStarted makes a started
// watch such a watch at once, on each card of the issue, so a second click starts nothing. An issue that
// the store does not have, or whose status does not wait for work, gets no start button. With Link this
// watch, the user confirms the issue that the agent suggests: the issue links to the watch of the chat.
// A closed issue gets no Link this watch. The link of a started watch gets the focus. After a failure, the
// button of the failed action gets the focus back when it is enabled again, but only when no other element
// has the focus. A 409 on Start dev (or a start of scoping) or on Link this watch means that another watch of
// the issue is not done. When a load finds that watch after the 409, its link gets the focus, but only when no
// other element has the focus. A watch that the card showed when the 409 came does not move the focus. The next
// start or link, or the watch, clears the wait. A load of the facts without a watch of the issue also clears it:
// that watch is done, so a much later watch of the issue does not take the focus.
function SuggestionCard({ item, issue, openWatch: watch, facts, chatWatchId, onStarted, onLink }: CardProps) {
  const client = useClient();
  const link = useRef<HTMLAnchorElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const linkButton = useRef<HTMLButtonElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [focusLink, setFocusLink] = useState(false);
  const [refocus, setRefocus] = useState<"start" | "link" | null>(null);
  const [focusLinkAfter409, setFocusLinkAfter409] = useState(false);
  // The watch of the last render. The watch in the closure of onStart is the watch of the click.
  const watchNow = useRef(watch);
  const start = issue && !watch ? START[issue.status] : undefined;
  const linkable = onLink && issue && !isClosed(issue) && !watch ? onLink : null;
  useEffect(() => {
    if (!focusLink || !watch) return;
    link.current?.focus();
    setFocusLink(false);
  }, [focusLink, watch]);
  // A layout effect: a 409 that lands after the commit of a load, before the passive effects, reads the new watch.
  useLayoutEffect(() => {
    watchNow.current = watch;
  }, [watch]);
  // A layout effect too, so the clear does not drop a wait of a 409 that lands after the commit of the load.
  useLayoutEffect(() => {
    if (!watchNow.current) setFocusLinkAfter409(false);
  }, [facts]);
  // The removed buttons leave the focus on the page. A watch of the chat has no link, so the focus does not move.
  useEffect(() => {
    if (!focusLinkAfter409 || !watch) return;
    const active = document.activeElement;
    if (!active || active === document.body) link.current?.focus();
    setFocusLinkAfter409(false);
  }, [focusLinkAfter409, watch]);
  // Without its button, for example under a watch of the issue, the focus does not move.
  useEffect(() => {
    if (!refocus || sending || linking) return;
    const target = (refocus === "start" ? startButton : linkButton).current;
    const active = document.activeElement;
    if (!active || active === document.body || active === target) target?.focus();
    setRefocus(null);
  }, [refocus, sending, linking]);
  // A watch of the issue makes the error old: a 409 means that another start came first. The error goes, so it
  // does not come back when that watch is done.
  useEffect(() => {
    if (watch) setError(null);
  }, [watch]);

  const onStart = async (kind: StartKind) => {
    setSending(true);
    setError(null);
    setFocusLinkAfter409(false);
    try {
      onStarted((await client.watches.create({ issue: item.issue, kind })).watch);
      setFocusLink(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRefocus("start");
      if (err instanceof ApiRequestError && err.status === 409 && !watchNow.current) setFocusLinkAfter409(true);
    } finally {
      setSending(false);
    }
  };

  const onLinkClick = async (linkIssue: (issue: string) => Promise<void>) => {
    setLinking(true);
    setLinkError(null);
    setFocusLinkAfter409(false);
    try {
      await linkIssue(item.issue);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : String(err));
      setRefocus("link");
      if (err instanceof ApiRequestError && err.status === 409 && !watchNow.current) setFocusLinkAfter409(true);
    } finally {
      setLinking(false);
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
      {watch && watch.id === chatWatchId && <p className="actions">This watch is on {item.issue}</p>}
      {watch && watch.id !== chatWatchId && (
        <p className="actions">
          <Link ref={link} to={`/watches/${encodeURIComponent(watch.id)}`}>Go to the watch of {item.issue}</Link>
        </p>
      )}
      {(start || linkable) && (
        <div className="actions">
          {start && (
            <button
              ref={startButton}
              type="button"
              className="secondary"
              disabled={sending || linking}
              onClick={() => onStart(start.kind)}>
              {sending ? "Starting…" : start.label}
            </button>
          )}
          {linkable && (
            <button
              ref={linkButton}
              type="button"
              className="secondary"
              disabled={sending || linking}
              onClick={() => onLinkClick(linkable)}>
              {linking ? "Linking…" : "Link this watch"}
            </button>
          )}
        </div>
      )}
      {linkError && linkable && (
        <p className="state-error" role="alert">
          Could not link the watch: {linkError}
        </p>
      )}
      {error && !watch && (
        <p className="state-error" role="alert">
          Could not start the watch: {error}
        </p>
      )}
    </article>
  );
}
