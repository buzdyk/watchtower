import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import type { Ask } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { NewCount } from "../components/Announce.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { useOpenAsks, withAskChange } from "../openAsks.tsx";
import { Time } from "../components/Time.tsx";
import { chatPath, ownerPath } from "../owner.ts";
import { teamPath, useTeam } from "../team.tsx";
import { loaded } from "../useLive.ts";

// The open asks of the team of the context, newest first: the actions that only the user can do. Done and Dismiss take
// a row out of the list. Then the page title gets the focus, and the status element tells the new state.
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
        <>
          <p className="visually-hidden" role="status">
            {announcement}
          </p>
          <NewCount list={loaded(state)} one="ask" many="asks" />
        </>
      }
    >
      {(list) => (
        <ol className="stack" aria-label="Asks">
          {list.map((ask) => (
            <li key={ask.id}>
              <AskCard ask={ask} onChange={changed} asker={<AskedBy ask={ask} />} />
            </li>
          ))}
        </ol>
      )}
    </PageBody>
  );
}

// The asks of a watch, oldest first. An open one has Dismiss, Chat and Done. A closed one shows its status.
export function AskList({ asks, onChange }: { asks: Ask[]; onChange: (ask: Ask) => void }) {
  if (asks.length === 0) return <p className="state">No asks yet.</p>;
  return (
    <ol className="stack" aria-label="Asks">
      {asks.map((ask) => (
        <li key={ask.id}>
          <AskCard ask={ask} onChange={onChange} asker={ask.runKind && <p className="card-meta">Asked in the {ask.runKind} run</p>} />
        </li>
      ))}
    </ol>
  );
}

// The name of a watch with no issue, by the kind of its run.
const NO_ISSUE_NAMES: Partial<Record<NonNullable<Ask["runKind"]>, string>> = { chat: "Chat", check: "Release check", ops: "Ops" };

// The watch that asked: its issue and title, or for a watch with no issue a name by the kind of the run. Then the
// kind of the run. A link to the watch.
function AskedBy({ ask }: { ask: Ask }) {
  const team = useTeam();
  const watch = ask.watchIssue
    ? [ask.watchIssue, ask.watchIssueTitle].filter(Boolean).join(" ")
    : ((ask.runKind && NO_ISSUE_NAMES[ask.runKind]) ?? "A watch with no issue");
  return (
    // One span, so the flex gap of card-meta does not split the line.
    <p className="card-meta">
      <span>
        Asked by <Link to={ownerPath(ask) ?? teamPath(team, "/watches")}>{watch}</Link>
        {ask.runKind && ` · ${ask.runKind}`}
      </span>
    </p>
  );
}

type CardProps = {
  ask: Ask;
  onChange: (ask: Ask) => void;
  // The line under the action link that names the watch or the run that asked.
  asker?: ReactNode;
};

// Dismiss, Chat and Done on an open ask. Chat starts a chat about the ask and goes to its page. The ask stays open.
// After the first Chat, the card has "Open chat" in place of Chat, on each status.
function AskCard({ ask, onChange, asker }: CardProps) {
  const client = useClient();
  const navigate = useNavigate();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Chat changes nothing on the ask, so its error has its own text.
  const [chatError, setChatError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // After Done or Dismiss, the buttons go away. The heading gets the focus.
  const heading = useRef<HTMLHeadingElement>(null);

  const send = async (action: () => Promise<Ask>) => {
    setSending(true);
    setError(null);
    setChatError(null);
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

  // The api can answer after the user went to another page. Then the card is gone, and Chat does not go to the chat.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const chat = async () => {
    setSending(true);
    setError(null);
    setChatError(null);
    try {
      const { chat } = await client.asks.chat(ask.id);
      if (mounted.current) navigate(chatPath(chat.id, chat.team));
    } catch (err) {
      if (!mounted.current) return;
      setChatError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };

  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${ask.status}`}>{ask.status}</span>
        <Time at={ask.createdAt} />
        {ask.closedAt && (
          <span>
            closed <Time at={ask.closedAt} />
          </span>
        )}
      </p>
      <h2 id={`${id}-title`} ref={heading} className="card-title" tabIndex={-1}>
        {ask.title}
      </h2>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {/* The body is the steps of the action, in Markdown. */}
      {ask.body && <Markdown text={ask.body} />}
      {ask.status === "open" && (
        <div className="actions">
          <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.asks.dismiss(ask.id))}>
            Dismiss
          </button>
          {!ask.startedChatId && (
            <button type="button" className="secondary" disabled={sending} onClick={chat}>
              Chat
            </button>
          )}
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
      {chatError && (
        <p className="state-error" role="alert">
          Could not start the chat: {chatError}
        </p>
      )}
      {/* The page where the user does the action, first in the links. Then the chat about the ask. */}
      {(ask.url || ask.startedChatId) && (
        <p className="run-links">
          {ask.url && (
            <a href={ask.url} target="_blank" rel="noreferrer">
              {ask.urlLabel ?? "Open the page"}
            </a>
          )}
          {ask.startedChatId && <Link to={chatPath(ask.startedChatId)}>Open chat</Link>}
        </p>
      )}
      {asker}
    </article>
  );
}
