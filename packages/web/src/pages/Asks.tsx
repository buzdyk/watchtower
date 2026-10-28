import { useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { Ask } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { useOpenAsks, withAskChange } from "../openAsks.tsx";
import { formatDate } from "../time.ts";

// The open asks of all the watches, newest first: the actions that only the user can do. Done and Dismiss take
// a card out of the list. Then the page title gets the focus, and the status element tells the new state.
export function AsksPage() {
  const state = useOpenAsks();
  const [announcement, setAnnouncement] = useState("");
  const changed = (ask: Ask) => {
    state.update((list) => withAskChange(list, ask));
    setAnnouncement(`The ask "${ask.title}" is ${ask.status}.`);
    document.getElementById("page-title")?.focus();
  };
  return (
    <PageBody
      title="Asks"
      state={state}
      empty="No open asks."
      intro={
        <p className="visually-hidden" role="status">
          {announcement}
        </p>
      }
    >
      {(list) => (
        <ol className="stack" aria-label="Asks">
          {list.map((ask) => (
            <li key={ask.id}>
              <AskCard
                ask={ask}
                onChange={changed}
                links={<Link to={`/watches/${encodeURIComponent(ask.watchId)}`}>Open the watch</Link>}
              />
            </li>
          ))}
        </ol>
      )}
    </PageBody>
  );
}

// The asks of a watch, oldest first. An open one has Done and Dismiss. A closed one shows its status.
export function AskList({ asks, onChange }: { asks: Ask[]; onChange: (ask: Ask) => void }) {
  if (asks.length === 0) return <p className="state">No asks yet.</p>;
  return (
    <ol className="stack" aria-label="Asks">
      {asks.map((ask) => (
        <li key={ask.id}>
          <AskCard ask={ask} onChange={onChange} />
        </li>
      ))}
    </ol>
  );
}

type CardProps = {
  ask: Ask;
  onChange: (ask: Ask) => void;
  // Links under the card, for example to the watch of the ask.
  links?: ReactNode;
};

function AskCard({ ask, onChange, links }: CardProps) {
  const client = useClient();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // After Done or Dismiss, the buttons go away. The heading gets the focus.
  const heading = useRef<HTMLHeadingElement>(null);

  const send = async (action: () => Promise<Ask>) => {
    setSending(true);
    setError(null);
    try {
      const changed = await action();
      setAnnouncement(`The ask is ${changed.status}.`);
      heading.current?.focus();
      onChange(changed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="card" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${ask.status}`}>{ask.status}</span>
        <time dateTime={ask.createdAt}>{formatDate(ask.createdAt)}</time>
        {ask.closedAt && (
          <span>
            closed <time dateTime={ask.closedAt}>{formatDate(ask.closedAt)}</time>
          </span>
        )}
      </p>
      <h2 id={`${id}-title`} ref={heading} className="card-title" tabIndex={-1}>
        {ask.title}
      </h2>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {/* The body is the steps of the action, in Markdown. The title stays plain text. */}
      {ask.body && <Markdown text={ask.body} />}
      {ask.status === "open" && (
        <div className="actions">
          <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.asks.dismiss(ask.id))}>
            Dismiss
          </button>
          <button type="button" className="primary" disabled={sending} onClick={() => send(() => client.asks.done(ask.id))}>
            Done
          </button>
        </div>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not change the ask: {error}
        </p>
      )}
      {links && <p className="run-links">{links}</p>}
    </article>
  );
}
