import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiRequestError, type Issue, type StartKind, type Suggestion, type SuggestionItem, type Watch } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { BoxToggle, useBoxOpen, type Box } from "../components/ChatBox.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";
import { Time } from "../components/Time.tsx";
import { unknownStartText } from "./startError.ts";
import { watchPath } from "../owner.ts";
import { useTeam } from "../team.tsx";

// What the rows need besides the list: the synced issues, the watch that is not done of each issue, and the issues
// with a watch in any state. keys: the keys of the load. loadId: each load gives a new id. A copy of the facts, for
// example after a start on a row, keeps the keys and the id.
export type PickFacts = {
  keys: Set<string>;
  issues: Map<string, Issue>;
  openWatches: Map<string, Watch>;
  watchedIssues: Set<string>;
  loadId: number;
};

let lastLoadId = 0;

// Reads only the issues and the watches of keys: the keys of the rows. Throws when the issues or the watches do
// not load.
export async function loadPickFacts(client: WebClient, keys: string[]): Promise<PickFacts> {
  const loadId = ++lastLoadId;
  const [issues, watches] = await Promise.all([client.issues.list({ keys }), client.watches.list({ issues: keys })]);
  const openWatches = new Map<string, Watch>();
  const watchedIssues = new Set<string>();
  // Newest first, so the first watch of an issue is its newest.
  for (const w of watches) {
    if (!w.issue) continue;
    watchedIssues.add(w.issue);
    if (!w.doneAt && !openWatches.has(w.issue)) openWatches.set(w.issue, w);
  }
  return { keys: new Set(keys), issues: new Map(issues.map((i) => [i.key, i])), openWatches, watchedIssues, loadId };
}

// The Linear status of an issue that waits for work, and the kind of the watch that starts it.
const START: Record<string, { kind: StartKind; label: string }> = {
  Backlog: { kind: "scoping", label: "Start scoping" },
  Scoping: { kind: "scoping", label: "Start scoping" },
  Todo: { kind: "dev", label: "Start dev" },
};

type ListProps = {
  suggestion: Suggestion;
  // Null when no load gave facts for each key of the rows. The rows then show the key and the summary only. The
  // chat shows the note of a failed load, one for all the lists.
  facts: PickFacts | null;
  // Gets the watch that a row started.
  onStarted: (watch: Watch) => void;
  // The minimized or open state of the list.
  box: Box;
};

// An issue list of the agent, one row for each item, in the order of the agent. A list in which each row has a
// watch in any state starts minimized to one line: a done watch also tells that the user acted on the row. Without
// facts, the list starts open.
export function SuggestionList({ suggestion, facts, onStarted, box }: ListProps) {
  const bodyId = useId();
  const { open, toggle, show } = useBoxOpen(
    box,
    !facts || !suggestion.items.every((item) => facts.watchedIssues.has(item.issue)),
  );
  const count = suggestion.items.length;
  return (
    <section className="card suggestions" aria-label={`Suggested issues, ${formatDate(suggestion.createdAt)}`}>
      <div className="box-head">
        {open ? (
          <p className="card-meta">
            <span>Agent</span>
            <Time at={suggestion.createdAt} />
            <span id={`${bodyId}-title`}>Suggested issues</span>
          </p>
        ) : (
          <p className="card-meta box-line">
            <span id={`${bodyId}-title`}>Suggested issues</span>
            {/* On a narrow screen the time shrinks, so the title and the count stay whole. */}
            <Time at={suggestion.createdAt} className="box-line-time" />
            <span>{count === 1 ? "1 issue" : `${count} issues`}</span>
          </p>
        )}
        <BoxToggle open={open} controls={bodyId} describedBy={`${bodyId}-title`} onToggle={toggle} />
      </div>
      <ol id={bodyId} className="stack" hidden={!open}>
        {suggestion.items.map((item, i) => (
          <li key={`${i}-${item.issue}`}>
            <SuggestionCard
              item={item}
              issue={facts?.issues.get(item.issue) ?? null}
              openWatch={facts?.openWatches.get(item.issue) ?? null}
              facts={facts}
              onStarted={onStarted}
              onFailed={show}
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
  // The facts of the last load.
  facts: PickFacts | null;
  onStarted: (watch: Watch) => void;
  // A start failed. The user can minimize the list while the call is in flight, so the list opens. Then
  // the error shows and the focus can move to the elements of the row.
  onFailed: () => void;
};

// A watch of the issue that is not done gets a link, not a button. onStarted shows a started watch on each row of
// the issue at once, so a second click starts nothing. A chat takes no issue (ADR 0037): the row starts a new watch.
// A 409 on Start dev (or a start of scoping) means that another watch of the issue is not done. The next load that
// finds that watch gives its link the focus when no other element has the focus. A watch that the row showed at the
// 409 starts no wait. The next start, or a load without a watch of the issue, ends it. A 409 on Start dev can also
// mean that the issue is not in Todo or In Progress.
function SuggestionCard({ item, issue, openWatch: watch, facts, onStarted, onFailed }: CardProps) {
  const client = useClient();
  const team = useTeam();
  const link = useRef<HTMLAnchorElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusLink, setFocusLink] = useState(false);
  const [refocus, setRefocus] = useState(false);
  const [focusLinkAfter409, setFocusLinkAfter409] = useState(false);
  // The watch of the last render. The watch in the closure of onStart is the watch of the click.
  const watchNow = useRef(watch);
  // An issue that is not in the store, or whose status does not wait for work, gets no start button.
  const start = issue && !watch ? START[issue.status] : undefined;
  // The link of a started watch gets the focus.
  useEffect(() => {
    if (!focusLink || !watch) return;
    link.current?.focus();
    setFocusLink(false);
  }, [focusLink, watch]);
  // A layout effect: a 409 that lands after the commit of a load, before the passive effects, reads the new watch.
  useLayoutEffect(() => {
    watchNow.current = watch;
  }, [watch]);
  // A load without a watch of the issue means that the watch of the 409 is done, so a much later watch does not get
  // the focus. A layout effect too, so the clear does not drop a wait of a 409 that lands after the commit of the load.
  // The effect runs on a new load id, not on a copy of the facts.
  const loadId = facts?.loadId;
  useLayoutEffect(() => {
    if (!watchNow.current) setFocusLinkAfter409(false);
  }, [loadId]);
  // The removed button leaves the focus on the page.
  useEffect(() => {
    if (!focusLinkAfter409 || !watch) return;
    const active = document.activeElement;
    if (!active || active === document.body) link.current?.focus();
    setFocusLinkAfter409(false);
  }, [focusLinkAfter409, watch]);
  // After a failure, the start button gets the focus back when it is enabled again, but only when no other element
  // has the focus. Without the button, for example under a watch of the issue, the focus does not move.
  useEffect(() => {
    if (!refocus || sending) return;
    const target = startButton.current;
    const active = document.activeElement;
    if (!active || active === document.body || active === target) target?.focus();
    setRefocus(false);
  }, [refocus, sending]);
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
      // The team of the page is the team of the watch when the store has no row of the issue.
      onStarted((await client.watches.create({ issue: item.issue, kind }, { team })).watch);
      setFocusLink(true);
    } catch (err) {
      // A watch of an issue is in Watches.
      setError(unknownStartText(err, "Watches") ?? `Could not start the watch: ${err instanceof Error ? err.message : String(err)}`);
      onFailed();
      setRefocus(true);
      if (err instanceof ApiRequestError && err.status === 409 && !watchNow.current) setFocusLinkAfter409(true);
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="row suggestion" aria-label={`${item.issue} suggestion`}>
      <p className="card-meta">
        <IssueLink issue={item.issue} />
        {issue && <span className="sighting-title">{issue.title}</span>}
        {issue && <span>{issue.status}</span>}
      </p>
      <p className="message-text">{item.summary}</p>
      {watch && (
        <p className="actions">
          <Link ref={link} to={watchPath(watch.id, watch.team)}>Go to the watch of {item.issue}</Link>
        </p>
      )}
      {start && (
        <div className="actions">
          <button ref={startButton} type="button" className="secondary" disabled={sending} onClick={() => onStart(start.kind)}>
            {sending ? "Starting…" : start.label}
          </button>
        </div>
      )}
      {error && !watch && (
        <p className="state-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
