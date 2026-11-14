import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router";
import { X } from "lucide-react";
import type { ChatListItem } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { StartWatchDialog } from "../components/StartWatchDialog.tsx";
import { TeamCheckouts } from "../components/RunnerRow.tsx";
import { Time } from "../components/Time.tsx";
import { useTeams } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

// The chats (ADR 0038), newest first: the open ones, or the closed ones. A chat reads the primary checkout of the
// runner of its team, so the page shows the state of each checkout. The filters are outside the keyed list, so a
// filter button keeps the focus when the list changes.
export function ChatsPage() {
  const [closed, setClosed] = useState(false);
  return (
    <section className="page" aria-labelledby="page-title">
      <div className="page-head">
        <h1 id="page-title" tabIndex={-1}>
          Chats
        </h1>
        <StartWatchDialog />
      </div>
      {!closed && <TeamCheckouts />}
      <div className="filters" role="group" aria-label="Chats">
        <button type="button" className="filter" aria-pressed={!closed} onClick={() => setClosed(false)}>
          Open
        </button>
        <button type="button" className="filter" aria-pressed={closed} onClick={() => setClosed(true)}>
          Closed
        </button>
      </div>
      {/* A new list for each filter, so the chats of the other filter do not show. */}
      <ChatList key={String(closed)} closed={closed} />
    </section>
  );
}

// After a close, the chat leaves the list. The focus goes to the link of the next row, of the row before when the
// chat was the last one, or to the title of the page when the list is empty.
function ChatList({ closed }: { closed: boolean }) {
  const client = useClient();
  const state = useLive(() => client.chats.list({ closed }), topicsOf("chats"));
  const teams = useTeams();
  const listRef = useRef<HTMLUListElement>(null);
  const onClosed = (id: string) => {
    const index = state.data?.findIndex((c) => c.id === id) ?? -1;
    flushSync(() => state.update((rows) => rows.filter((c) => c.id !== id)));
    const links = listRef.current?.querySelectorAll<HTMLElement>(".row-title a") ?? [];
    (links[index] ?? links[index - 1] ?? document.getElementById("page-title"))?.focus();
  };
  return (
    <PageState state={state} empty={closed ? "No closed chats." : "No open chats."}>
      {(rows) => (
        <ul ref={listRef} className="stack" aria-label={closed ? "Closed chats" : "Open chats"}>
          {rows.map((chat) => (
            <li key={chat.id}>
              <ChatRow chat={chat} showTeam={teams.length > 1} onClosed={() => onClosed(chat.id)} />
            </li>
          ))}
        </ul>
      )}
    </PageState>
  );
}

// One chat: the first line of its prompt, the status of its latest run, its unfiled extractions and its start. An open
// chat has a Close button.
function ChatRow({ chat, showTeam, onClosed }: { chat: ChatListItem; showTeam: boolean; onClosed: () => void }) {
  return (
    <article className="row" aria-label={chat.title}>
      <div className="row-head">
        <h2 className="row-title">
          <Link to={`/chats/${encodeURIComponent(chat.id)}`}>{chat.title}</Link>
        </h2>
        {!chat.closedAt && <CloseChat chat={chat} onClosed={onClosed} />}
      </div>
      <p className="card-meta">
        {chat.latestRun && <span className={`badge badge-${chat.latestRun.status}`}>{chat.latestRun.status}</span>}
        {chat.unfiled > 0 && <span className="badge">{chat.unfiled} unfiled</span>}
        {showTeam && <span>{chat.team}</span>}
        <span>
          Started <Time at={chat.createdAt} />
        </span>
        {chat.closedAt && (
          <span>
            Closed <Time at={chat.closedAt} />
          </span>
        )}
      </p>
    </article>
  );
}

// Close while the chat run is queued, running or interrupted gives 409: the button is disabled then, and its title and
// description say why. The error of a failed close shows below the button.
function CloseChat({ chat, onClosed }: { chat: ChatListItem; onClosed: () => void }) {
  const client = useClient();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = chat.latestRun?.status;
  const busy = status === "queued" || status === "running" || status === "interrupted";
  // The runner resumes an interrupted run, and the agent then ends its turn.
  const why = busy ? `${status === "interrupted" ? "The runner resumes the run." : "The agent is working."} Close the chat after its turn.` : null;
  const label = `Close the chat ${chat.title}`;
  const close = async () => {
    setSending(true);
    setError(null);
    try {
      await client.chats.close(chat.id);
      onClosed();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label={label}
        title={why ?? label}
        aria-describedby={why ? `${id}-why` : undefined}
        disabled={busy || sending}
        onClick={close}
      >
        <X className="icon" size={16} aria-hidden="true" focusable="false" />
      </button>
      {why && (
        <span id={`${id}-why`} className="visually-hidden">
          {why}
        </span>
      )}
      {error && (
        <p className="state-error row-error" role="alert">
          Could not close the chat: {error}
        </p>
      )}
    </>
  );
}
