import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { RefreshCw } from "lucide-react";
import { Link, useParams } from "react-router";
import type { Chat, ChatWithRuns, Extraction, Message, Run, Watch } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { useChatBoxes } from "../components/ChatBox.tsx";
import { FailedMark } from "../components/FailedMark.tsx";
import { ownerPath } from "../owner.ts";
import { Time } from "../components/Time.tsx";
import { topicsOf } from "../topics.ts";
import { useUnfiledExtractions, withChange } from "../unfiledExtractions.tsx";
import { liveKey, loaded, useLive } from "../useLive.ts";
import { ActivityList } from "./Activity.tsx";
import { ExtractionList, unfiledCount } from "./Extractions.tsx";
import { AgentWorking, StartNow, StopRun } from "./RunCard.tsx";
import { SearchList } from "./Searches.tsx";
import type { PickFacts } from "./Suggestions.tsx";
import { ChatLog } from "../components/chat/ChatLog.tsx";
import { ChatNews } from "../components/chat/ChatNews.tsx";
import type { Entry } from "../components/chat/entries.ts";
import { FactsNote } from "../components/chat/FactsNote.tsx";
import { MessageBox } from "../components/chat/MessageBox.tsx";
import { LoadState } from "../components/LoadState.tsx";
import { TeamLine } from "../components/TeamLine.tsx";
import { startedWords } from "../writer.ts";
import { loadEntries } from "./watch/watch-data.ts";
import { useTeam } from "../team.tsx";
import { ToTeamOfItem } from "../teamRoutes.tsx";

// The chat and the entries of its messages. chatLoad: the number of the load that gave the chat.
type ChatState = { chat: ChatWithRuns; entries: Entry[]; facts: PickFacts | null; factsFailed: boolean; chatLoad: number };

type Tab = "messages" | "extractions" | "searches" | "activity";

// One chat (ADR 0038), built around its messages: the prompts, the messages of the user and of the agent and the
// issue lists of the agent, newest first, below the message box. Extractions, Searches (only with searches) and
// Activity are tabs next to Messages. Close or Open is in the header. A chat has no runs list, no inbox, no actions
// and no draft. The key gives each chat a new ChatView, so no state of one chat shows on the next chat.
export function ChatPage() {
  const chatId = useParams().id ?? "";
  return <ChatView key={chatId} chatId={chatId} />;
}

async function loadChat(client: WebClient, chatId: string, last: () => PickFacts | null): Promise<Omit<ChatState, "chatLoad">> {
  const [chat, messages] = await Promise.all([client.chats.get(chatId), client.chats.messages(chatId)]);
  // A chat run asks no question: the person is in the chat.
  return { chat, ...(await loadEntries(client, { runs: chat.runs, suggestions: chat.suggestions, messages, questions: false }, last)) };
}

// As on the watch page: the saved data of a chat keeps the number of its load, so the count goes on over each mount.
const chatLoads = { current: 0 };

function ChatView({ chatId }: { chatId: string }) {
  const team = useTeam();
  const client = useClient();
  const unfiledExtractions = useUnfiledExtractions();
  const id = useId();
  const facts = useRef<PickFacts | null>(null);
  // As on the watch page: a one-off load that ends after a newer load, or that started before a write, is dropped.
  const chatWrites = useRef(0);
  const state = useLive(() => {
    const load = ++chatLoads.current;
    return loadChat(client, chatId, () => facts.current).then((loaded) => ({ ...loaded, chatLoad: load }));
  }, topicsOf("chat", "messages"), liveKey("chat", chatId));
  const reloadChat = () => {
    const load = ++chatLoads.current;
    const writes = chatWrites.current;
    client.chats.get(chatId).then(
      (chat) => state.update((s) => (load < s.chatLoad || writes !== chatWrites.current ? s : { ...s, chat, chatLoad: load })),
      () => {},
    );
  };
  useEffect(() => {
    facts.current = state.data?.facts ?? null;
  });
  const extractions = useLive(() => client.chats.extractions(chatId), topicsOf("extractions"), liveKey("chatExtractions", chatId));
  const activity = useLive(() => client.chats.activity(chatId), topicsOf("activity"), liveKey("chatActivity", chatId));
  const [tab, setTab] = useState<Tab>("messages");
  const boxes = useChatBoxes();
  const chat = state.data?.chat;
  const closed = Boolean(chat?.closedAt);
  const latest = chat?.runs.at(-1);

  const changed = (extraction: Extraction) => {
    extractions.update((list) => list.map((e) => (e.id === extraction.id ? extraction : e)));
    unfiledExtractions.update((list) => withChange(list, extraction, team));
  };
  // A sent message shows at once, and the chat then tells that a message waits.
  const sent = (message: Message) => {
    state.update((s) => ({ ...s, entries: [{ kind: "message", message }, ...s.entries] }));
    reloadChat();
  };
  // A watch that a suggestion row started shows on each row of its issue at once.
  const started = (watch: Watch) =>
    state.update((s) => {
      if (!s.facts || !watch.issue) return s;
      return {
        ...s,
        facts: {
          ...s.facts,
          openWatches: new Map(s.facts.openWatches).set(watch.issue, watch),
          watchedIssues: new Set(s.facts.watchedIssues).add(watch.issue),
        },
      };
    });
  const changeChat = (next: Chat) => {
    chatWrites.current += 1;
    state.update((s) => ({ ...s, chat: { ...s.chat, ...next } }));
  };
  // The chat of a refresh request replaces the chat at once, so the button is disabled until the new title.
  const titleRequested = (next: ChatWithRuns) => {
    chatWrites.current += 1;
    state.update((s) => ({ ...s, chat: next }));
  };
  // The new run shows at once, and the button goes away.
  const runStarted = (run: Run) => {
    chatWrites.current += 1;
    state.update((s) => ({ ...s, chat: { ...s.chat, runs: [...s.chat.runs, run], latestRunUnstarted: false } }));
  };
  // The stopped run shows at once, so Close is enabled. The chat then loads again for its other facts.
  const runStopped = (run: Run) => {
    chatWrites.current += 1;
    state.update((s) => ({ ...s, chat: { ...s.chat, runs: s.chat.runs.map((r) => (r.id === run.id ? run : r)) } }));
    reloadChat();
  };

  const unfiled = extractions.data ? unfiledCount(extractions.data) : 0;
  const tabs: { key: Tab; label: ReactNode }[] = [
    { key: "messages", label: "Messages" },
    {
      key: "extractions",
      label: (
        <>
          Extractions
          {unfiled > 0 && (
            <>
              {" "}
              <span className="count">
                {unfiled}
                <span className="visually-hidden"> unfiled</span>
              </span>
            </>
          )}
          {!extractions.data && extractions.error && <FailedMark />}
        </>
      ),
    },
    // Only a chat with searches has the tab. The searches come in the chat read.
    ...(chat?.searches.length ? [{ key: "searches" as const, label: "Searches" }] : []),
    {
      key: "activity",
      label: (
        <>
          Activity
          {!activity.data && activity.error && <FailedMark />}
        </>
      ),
    },
  ];
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = tabs.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = tabs[(at + step + tabs.length) % tabs.length]!.key;
    setTab(next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // The page of a chat of another team is under that team.
  if (state.data && state.data.chat.team !== team) return <ToTeamOfItem team={state.data.chat.team} path={`/chats/${encodeURIComponent(chatId)}`} />;

  return (
    <section className="page" aria-labelledby="page-title">
      <header className="watch-header">
        <div className="title-line">
          <h1 id="page-title" tabIndex={-1}>
            Chat
          </h1>
        </div>
        {chat && (
          <>
            <TitleLine chat={chat} line={`${id}-title`} onRequested={titleRequested} />
            <p className="card-meta">
              <span>
                Started {chat.startedBy && <>{startedWords(chat.startedBy, chat.startedVia)} </>}
                <Time at={chat.createdAt} />
              </span>
              {chat.closedAt && (
                <span id={`${id}-closed`} tabIndex={-1}>
                  Chat <span className="badge badge-watch-done">closed</span> <Time at={chat.closedAt} />
                </span>
              )}
            </p>
            <TeamLine team={chat.team} />
            <AboutLine chat={chat} />
            <CloseOpen chat={chat} button={`${id}-close`} closedLine={`${id}-closed`} onChange={changeChat} />
            <RunAgain chat={chat} onStarted={runStarted} />
          </>
        )}
      </header>
      <ChatNews entries={loaded(state)?.entries} />
      <div className="tabs" role="tablist" aria-label="Chat" onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div id={`${id}-messages`} role="tabpanel" aria-labelledby={`${id}-messages-tab`} hidden={tab !== "messages"}>
        <LoadState state={state} />
        {state.data && <FactsNote chat={state.data} />}
        {state.data && closed && <p className="card-meta">The chat is closed. Open it to send a message.</p>}
        {state.data && (
          <MessageBox
            send={(text) => client.chats.send(chatId, { text })}
            done={closed}
            doneText="The chat is closed. This message did not go to the agent:"
            unstarted={state.data.chat.latestRunUnstarted}
            unstartedText="The latest run did not start, so no agent reads this message now. Run again starts a run that reads it."
            onSent={sent}
          />
        )}
        {/* Stop or Cancel, and Start now, of the latest chat run, as icon buttons in the row of the agent status. After a
            stop or a cancel, Close gets the focus. */}
        {state.data && (
          <AgentWorking run={state.data.chat.runs.at(-1)} withWaiting stale={state.saved}>
            {latest && <StopRun key={latest.id} run={latest} onStopped={runStopped} errorLine={`${id}-close`} timeLine="page-title" inline />}
            {latest && <StartNow key={`${latest.id}-start`} run={latest} onStarted={runStopped} inline />}
          </AgentWorking>
        )}
        {state.data && (
          <ChatLog entries={state.data.entries} facts={state.data.facts} box={boxes.box} onStarted={started} />
        )}
      </div>
      <div id={`${id}-extractions`} role="tabpanel" aria-labelledby={`${id}-extractions-tab`} hidden={tab !== "extractions"}>
        <LoadState state={extractions} />
        {/* A chat is read-only (ADR 0019) and not a watch (ADR 0038), so the card shows no Fix here and no note of it.
            A closed chat keeps its unfiled extractions. */}
        {extractions.data && <ExtractionList extractions={extractions.data} fixable={null} open onChange={changed} />}
      </div>
      <div id={`${id}-searches`} role="tabpanel" aria-labelledby={`${id}-searches-tab`} hidden={tab !== "searches"}>
        {chat && <SearchList searches={chat.searches} />}
      </div>
      <div id={`${id}-activity`} role="tabpanel" aria-labelledby={`${id}-activity-tab`} hidden={tab !== "activity"}>
        <LoadState state={activity} />
        {activity.data && <ActivityList activity={activity.data} runs={chat?.runs} />}
      </div>
    </section>
  );
}

// The title of the chat, under the heading. A summary title has a Refresh button: a click asks the runner for a new
// title. While the request waits, the button is disabled. A chat with the title of its prompt has no button.
// line: the ID of the title line, which gets the focus when the button is disabled after a click.
function TitleLine({ chat, line, onRequested }: { chat: ChatWithRuns; line: string; onRequested: (chat: ChatWithRuns) => void }) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const label = "Refresh the title";
  const refresh = async () => {
    setSending(true);
    setError(null);
    try {
      const next = await client.chats.refreshTitle(chat.id);
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        onRequested(next);
        setSending(false);
      });
      // The button is disabled until the new title, so the title line gets the focus.
      if (focused) document.getElementById(line)?.focus();
    } catch (err) {
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        setError(err instanceof Error ? err.message : String(err));
        setSending(false);
      });
      // The disabled button lost the focus to no element. The focus goes back to it, but not from an element of the user.
      if (focused) buttonRef.current?.focus();
    }
  };
  return (
    <>
      <div className="chat-title">
        <p id={line} className="chat-title-text" tabIndex={-1}>
          {chat.title}
        </p>
        {chat.titleSource === "summary" && (
          <>
            <button
              ref={buttonRef}
              type="button"
              className="icon-button"
              aria-label={label}
              title={chat.titleRefreshing ? "A new title is on its way" : label}
              aria-describedby={chat.titleRefreshing ? `${line}-waits` : undefined}
              disabled={sending || chat.titleRefreshing}
              onClick={refresh}
            >
              <RefreshCw className="icon" size={16} aria-hidden="true" focusable="false" />
            </button>
            {chat.titleRefreshing && (
              <span id={`${line}-waits`} className="card-meta">
                A new title is on its way
              </span>
            )}
          </>
        )}
      </div>
      {error && (
        <p className="state-error" role="alert">
          Could not refresh the title: {error}
        </p>
      )}
    </>
  );
}

// The item whose Chat started the chat: "About the extraction <title>" or "About the ask <title>", with a link to the
// page of the watch or the chat of the item. The line names the item without its title until the item loads. When the
// read fails, the line says so with the error. A chat that no item started has no line.
function AboutLine({ chat }: { chat: Chat }) {
  const client = useClient();
  const [item, setItem] = useState<{ title: string; path: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const kind = chat.extractionId ? "extraction" : chat.askId ? "ask" : null;
  useEffect(() => {
    let live = true;
    const load = chat.extractionId
      ? client.extractions.get(chat.extractionId)
      : chat.askId
        ? client.asks.get(chat.askId)
        : null;
    load?.then(
      (found) => live && found && setItem({ title: found.title, path: ownerPath(found) }),
      (err) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
    };
  }, [client, chat.extractionId, chat.askId]);
  if (!kind) return null;
  return (
    <p className="card-meta">
      {/* The failed read is a new alert element, as in LoadState. */}
      {error ? (
        <span key="error" className="state-error" role="alert">
          About the {kind}: could not load it: {error}
        </span>
      ) : (
        <span key="item">
          About the {kind}
          {item && (
            <>
              {" "}
              {item.path ? <Link to={item.path}>{item.title}</Link> : item.title}
            </>
          )}
        </span>
      )}
    </p>
  );
}

// Close while the chat run is queued, running or interrupted gives 409: the button is disabled then. Open opens a closed chat. The
// closed line gets the focus after Close, and the title after Open.
// button: the ID of the button. closedLine: the ID of the closed line in the header.
function CloseOpen({ chat, button, closedLine, onChange }: { chat: ChatWithRuns; button: string; closedLine: string; onChange: (chat: Chat) => void }) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = chat.runs.some((r) => r.status === "queued" || r.status === "running" || r.status === "interrupted");
  // The runner resumes an interrupted run, and the agent then ends its turn.
  const interrupted = chat.runs.some((r) => r.status === "interrupted");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const act = async () => {
    setSending(true);
    setError(null);
    try {
      const next = chat.closedAt ? await client.chats.open(chat.id) : await client.chats.close(chat.id);
      // The focus moves only from the button or from no element, not from an element of the user.
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        onChange(next);
        setSending(false);
      });
      if (focused) document.getElementById(next.closedAt ? closedLine : "page-title")?.focus();
    } catch (err) {
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        setError(err instanceof Error ? err.message : String(err));
        setSending(false);
      });
      // The disabled button lost the focus to no element. The focus goes back to it, but not from an element of the user.
      if (focused) buttonRef.current?.focus();
    }
  };
  return (
    <div className="actions chat-actions">
      <button ref={buttonRef} id={button} type="button" className="secondary" onClick={act} disabled={sending || (!chat.closedAt && busy)} aria-describedby={busy && !chat.closedAt ? "chat-busy" : undefined}>
        {chat.closedAt ? (sending ? "Opening…" : "Open") : sending ? "Closing…" : "Close"}
      </button>
      {busy && !chat.closedAt && (
        <span id="chat-busy" className="card-meta">
          {interrupted ? "The runner resumes the run." : "The agent is working."} Close the chat after its turn.
        </span>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not {chat.closedAt ? "open" : "close"} the chat: {error}
        </p>
      )}
    </div>
  );
}

// No agent reads the message that waits: the latest run ended before its agent got a session, or the user stopped
// it. A new chat run with the prompt of the latest run reads the message when its agent gets a session.
function RunAgain({ chat, onStarted }: { chat: ChatWithRuns; onStarted: (run: Run) => void }) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // A run from before ADR 0038 can have no prompt. The api takes no empty prompt.
  const prompt = chat.runs.findLast((r) => r.prompt.trim())?.prompt;
  const active = chat.runs.some((r) => r.status === "queued" || r.status === "running" || r.status === "waiting" || r.status === "interrupted");
  if (chat.closedAt || !chat.messageWaits || !chat.latestRunUnstarted || active || !prompt) return null;
  const start = async () => {
    setSending(true);
    setError(null);
    try {
      const run = await client.chats.startRun(chat.id, { prompt });
      // The button goes away, so the title gets the focus. The focus moves only from the button or from no element.
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        onStarted(run);
        setSending(false);
      });
      if (focused) document.getElementById("page-title")?.focus();
    } catch (err) {
      const focused = hasFocus(buttonRef.current);
      flushSync(() => {
        setError(err instanceof Error ? err.message : String(err));
        setSending(false);
      });
      // The disabled button lost the focus to no element. The focus goes back to it, but not from an element of the user.
      if (focused) buttonRef.current?.focus();
    }
  };
  return (
    <div className="actions">
      <button ref={buttonRef} type="button" className="secondary" disabled={sending} onClick={start}>
        {sending ? "Starting…" : "Run again"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not start the run: {error}
        </p>
      )}
    </div>
  );
}

// True when the focus is on the button, or on no element while the button is on the page. A browser moves the focus
// from a disabled button to the page. After the page goes, the ref is null, so no focus moves on the next page.
function hasFocus(button: HTMLButtonElement | null): boolean {
  const active = document.activeElement;
  return button !== null && (active === button || active === null || active === document.body);
}
