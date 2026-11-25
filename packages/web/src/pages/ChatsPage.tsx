import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link } from "react-router";
import { ArchiveRestore, X } from "lucide-react";
import { type ChatListItem, isCanceled } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { ExtractionCount } from "../components/ExtractionCount.tsx";
import { PageState } from "../components/PageBody.tsx";
import { StartWatchDialog } from "../components/StartWatchDialog.tsx";
import { Time } from "../components/Time.tsx";
import { useTeams } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";
import { chatPath } from "../owner.ts";

// The chats (ADR 0038), newest first: the open ones, or the closed ones. The filters are outside the keyed list, so a
// filter button keeps the focus when the list changes. On Open, the New chat card is the first card, in every state of
// the list, and the page has no line for an empty list.
export function ChatsPage() {
  const [closed, setClosed] = useState(false);
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Chats
      </h1>
      <div className="filters" role="group" aria-label="Chats">
        <button type="button" className="filter" aria-pressed={!closed} onClick={() => setClosed(false)}>
          Open
        </button>
        <button type="button" className="filter" aria-pressed={closed} onClick={() => setClosed(true)}>
          Closed
        </button>
      </div>
      {!closed && <StartWatchDialog />}
      {/* A new list for each filter, so the chats of the other filter do not show. */}
      <ChatList key={String(closed)} closed={closed} />
    </section>
  );
}

// After a close or an open, the row leaves the list, and the focus goes to the link of the next row, of the row before,
// or to the title of the page. The rows come from the page when the action returns, because a load can change the list
// during the action. The focus moves only while the list is on the page and the focus is on the button of the action
// or on no element (a disabled button loses the focus), so a slow action does not take the focus from the user.
function ChatList({ closed }: { closed: boolean }) {
  const client = useClient();
  const state = useLive(() => client.chats.list({ closed }), topicsOf("chats"));
  const teams = useTeams();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const onDone = (id: string, button: HTMLButtonElement | null) => {
    const active = document.activeElement;
    const focused = mounted.current && (active === button || active === null || active === document.body);
    const row = button?.closest("li");
    const next = row?.isConnected ? (row.nextElementSibling ?? row.previousElementSibling) : null;
    flushSync(() => state.update((rows) => rows.filter((c) => c.id !== id)));
    if (focused) (next?.querySelector<HTMLElement>(".row-title a") ?? document.getElementById("page-title"))?.focus();
  };
  return (
    <PageState state={state} empty={closed ? "No closed chats." : null}>
      {(rows) => (
        <ul className="stack" aria-label={closed ? "Closed chats" : "Open chats"}>
          {rows.map((chat) => (
            <li key={chat.id}>
              <ChatRow chat={chat} showTeam={teams.length > 1} onDone={(button) => onDone(chat.id, button)} />
            </li>
          ))}
        </ul>
      )}
    </PageState>
  );
}

// One chat: its title, the status of its latest run, its filed and total extractions and its start. An open
// chat has a Close button, and a closed chat has an Open button.
function ChatRow({ chat, showTeam, onDone }: { chat: ChatListItem; showTeam: boolean; onDone: (button: HTMLButtonElement | null) => void }) {
  return (
    <article className="row" aria-label={chat.title}>
      <div className="row-head">
        <h2 className="row-title">
          <Link to={chatPath(chat.id, chat.team)}>{chat.title}</Link>
        </h2>
        <ChatAction chat={chat} action={chat.closedAt ? "open" : "close"} onDone={onDone} />
      </div>
      <p className="card-meta">
        {chat.latestRun && <RunBadge run={chat.latestRun} />}
        <ExtractionCount extractions={chat.extractions} />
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

// A canceled run is failed with a stop: the badge says canceled, in the neutral role (WT-925).
function RunBadge({ run }: { run: NonNullable<ChatListItem["latestRun"]> }) {
  const status = isCanceled(run) ? "canceled" : run.status;
  return <span className={`badge badge-${status}`}>{status}</span>;
}

const ACTIONS = {
  close: { verb: "Close", Icon: X },
  open: { verb: "Open", Icon: ArchiveRestore },
} as const;

// Close while the chat run is queued, running or interrupted gives 409: the button is disabled then, and its title and
// description say why. Open has no such state.
function ChatAction({ chat, action, onDone }: { chat: ChatListItem; action: keyof typeof ACTIONS; onDone: (button: HTMLButtonElement | null) => void }) {
  const client = useClient();
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { verb, Icon } = ACTIONS[action];
  const status = chat.latestRun?.status;
  const busy = action === "close" && (status === "queued" || status === "running" || status === "interrupted");
  // The runner resumes an interrupted run, and the agent then ends its turn.
  const why = busy ? `${status === "interrupted" ? "The runner resumes the run." : "The agent is working."} Close the chat after its turn.` : null;
  const label = `${verb} the chat ${chat.title}`;
  const act = async () => {
    // The button of the click. A load can remove the row, and then the ref is null.
    const button = buttonRef.current;
    setSending(true);
    setError(null);
    try {
      await (action === "close" ? client.chats.close(chat.id) : client.chats.open(chat.id));
      onDone(button);
    } catch (err) {
      flushSync(() => {
        setError(err instanceof Error ? err.message : String(err));
        setSending(false);
      });
      // The disabled button lost the focus to no element. The focus goes back to it, but not from an element of the user.
      const active = document.activeElement;
      if (active === null || active === document.body) buttonRef.current?.focus();
    }
  };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="icon-button"
        aria-label={label}
        title={why ?? label}
        aria-describedby={why ? `${id}-why` : undefined}
        disabled={busy || sending}
        onClick={act}
      >
        <Icon className="icon" size={16} aria-hidden="true" focusable="false" />
      </button>
      {why && (
        <span id={`${id}-why`} className="visually-hidden">
          {why}
        </span>
      )}
      {error && (
        <p className="state-error row-error" role="alert">
          Could not {action} the chat: {error}
        </p>
      )}
    </>
  );
}
