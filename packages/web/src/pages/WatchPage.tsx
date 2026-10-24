import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Navigate, useParams } from "react-router";
import type { Extraction, Message, Question, Run, WatchWithRuns } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling, type Polled } from "../usePolling.ts";
import { DraftPanel, loadDraft } from "./Draft.tsx";
import { ExtractionList, unfiledCount } from "./Extractions.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunsPage.tsx";

// The prompt of a run is the first user message of the run.
type Entry =
  | { kind: "prompt"; run: Run }
  | { kind: "message"; message: Message }
  | { kind: "question"; question: Question };

type Chat = { watch: WatchWithRuns; entries: Entry[] };

// One watch in tabs. Chat: the prompts of its runs, the agent's messages and its questions,
// oldest first. Extractions: the work without a ticket that its agents recorded. Draft: the spec
// drafts of the epic of its issue; a watch without an issue has no draft.
// The key makes a new chat for each watch, so the chat of the last watch does not show.
export function WatchPage() {
  const watchId = useParams().id ?? "";
  return <WatchChat key={watchId} watchId={watchId} />;
}

// Sends an old run link to the page of its watch.
export function RunRedirect() {
  const runId = useParams().id ?? "";
  return <RunRedirectTo key={runId} runId={runId} />;
}

function RunRedirectTo({ runId }: { runId: string }) {
  const client = useClient();
  const { data, error } = usePolling(() => client.runs.get(runId));
  if (data) return <Navigate to={`/watches/${encodeURIComponent(data.watchId)}`} replace />;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Run</h1>
      {error ? (
        <p className="state state-error" role="alert">
          Could not load: {error.message}
        </p>
      ) : (
        <p className="state" role="status">
          Loading…
        </p>
      )}
    </section>
  );
}

type Tab = "chat" | "extractions" | "draft";

function WatchChat({ watchId }: { watchId: string }) {
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const id = useId();
  const state = usePolling(() => loadChat(client, watchId), REFRESH_MS);
  const extractions = usePolling(() => client.watches.extractions(watchId), REFRESH_MS);
  const [tab, setTab] = useState<Tab>("chat");
  // True when the draft could not load and no earlier load gave a draft.
  const [draftFailed, setDraftFailed] = useState(false);
  // The question that the user answered last. Its card gets the focus.
  const [focusId, setFocusId] = useState<string | null>(null);
  const answered = (q: Question) => {
    state.update((chat) => ({
      ...chat,
      entries: chat.entries.map((e) => (e.kind === "question" && e.question.id === q.id ? { ...e, question: q } : e)),
    }));
    openQuestions.update((list) => list.filter((o) => o.id !== q.id));
    setFocusId(q.id);
  };
  const changed = (extraction: Extraction) =>
    extractions.update((list) => list.map((e) => (e.id === extraction.id ? extraction : e)));
  const unfiled = extractions.data ? unfiledCount(extractions.data) : 0;
  const tabs: { key: Tab; label: ReactNode }[] = [
    { key: "chat", label: "Chat" },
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
          {/* With no count, the tab looks the same as a watch with no unfiled extractions. */}
          {!extractions.data && extractions.error && <FailedMark />}
        </>
      ),
    },
  ];
  const issue = state.data?.watch.issue ?? null;
  if (issue) {
    tabs.push({
      key: "draft",
      label: (
        <>
          Draft
          {draftFailed && <FailedMark />}
        </>
      ),
    });
  }
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = tabs.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = tabs[(at + step + tabs.length) % tabs.length]!.key;
    setTab(next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">{state.data?.watch.issue ? `${state.data.watch.issue} watch` : "Watch"}</h1>
      {state.data && (
        <ul className="stack run-intro" aria-label="Runs">
          {state.data.watch.runs.map((r) => (
            <li key={r.id}>
              <RunCard run={r} chatLink={false} />
            </li>
          ))}
        </ul>
      )}
      <div className="tabs" role="tablist" aria-label="Watch" onKeyDown={onKeyDown}>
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
      {/* Both panels stay in the page, so the log is there before the first message.
          A screen reader announces a message only when it goes into a log that is already there. */}
      <div id={`${id}-chat`} role="tabpanel" aria-labelledby={`${id}-chat-tab`} hidden={tab !== "chat"}>
        <LoadState state={state} />
        {state.data && <ChatLog entries={state.data.entries} focusId={focusId} onAnswered={answered} />}
      </div>
      <div
        id={`${id}-extractions`}
        role="tabpanel"
        aria-labelledby={`${id}-extractions-tab`}
        hidden={tab !== "extractions"}
      >
        <LoadState state={extractions} />
        {extractions.data && (
          <ExtractionList extractions={extractions.data} onChange={changed} />
        )}
      </div>
      {issue && (
        <div id={`${id}-draft`} role="tabpanel" aria-labelledby={`${id}-draft-tab`} hidden={tab !== "draft"}>
          <DraftTab issue={issue} onFailed={setDraftFailed} />
        </div>
      )}
    </section>
  );
}

// The mark on a tab whose data could not load.
function FailedMark() {
  return (
    <>
      {" "}
      <span className="count count-error">
        <span aria-hidden="true">!</span>
        <span className="visually-hidden">could not load</span>
      </span>
    </>
  );
}

// Mounted once the issue of the watch is known, so the first load already asks for its draft.
// onFailed gets true when the draft could not load and no earlier load gave a draft.
function DraftTab({ issue, onFailed }: { issue: string; onFailed: (failed: boolean) => void }) {
  const client = useClient();
  const draft = usePolling(() => loadDraft(client, issue), REFRESH_MS);
  const failed = draft.data === undefined && draft.error !== undefined;
  useEffect(() => onFailed(failed), [failed, onFailed]);
  return (
    <>
      <LoadState state={draft} />
      {draft.data !== undefined && <DraftPanel view={draft.data} />}
    </>
  );
}

function LoadState({ state: { data, error, loading } }: { state: Pick<Polled<unknown>, "data" | "error" | "loading"> }) {
  if (loading) return <p className="state" role="status">Loading…</p>;
  if (!error) return null;
  return (
    <p className="state state-error" role="alert">
      {data !== undefined ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
    </p>
  );
}

type ChatLogProps = { entries: Entry[]; focusId: string | null; onAnswered: (q: Question) => void };

function ChatLog({ entries, focusId, onAnswered }: ChatLogProps) {
  return (
    <div role="log" aria-label="Chat">
      {entries.length === 0 ? (
        <p className="state">No messages yet.</p>
      ) : (
        <ol className="stack chat">
          {entries.map((e) => (
            <li key={entryKey(e)}>
              {e.kind === "prompt" ? (
                <UserMessage run={e.run} />
              ) : e.kind === "message" ? (
                <AgentMessage message={e.message} />
              ) : e.question.status === "open" ? (
                <QuestionCard question={e.question} onAnswered={onAnswered} />
              ) : (
                <AnsweredQuestion question={e.question} focus={e.question.id === focusId} />
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

async function loadChat(client: WebClient, watchId: string): Promise<Chat> {
  const watch = await client.watches.get(watchId);
  const perRun = await Promise.all(watch.runs.map((run) => runEntries(client, run)));
  return { watch, entries: perRun.flat().toSorted((a, b) => at(a).localeCompare(at(b))) };
}

async function runEntries(client: WebClient, run: Run): Promise<Entry[]> {
  const prompt: Entry[] = run.prompt.trim() ? [{ kind: "prompt", run }] : [];
  if (!run.sessionId) return prompt;
  const [messages, questions] = await Promise.all([
    client.sessions.messages(run.sessionId),
    client.questions.list({ sessionId: run.sessionId }),
  ]);
  return [
    ...prompt,
    ...messages.map((message) => ({ kind: "message" as const, message })),
    ...questions.map((question) => ({ kind: "question" as const, question })),
  ];
}

function at(e: Entry): string {
  if (e.kind === "prompt") return e.run.createdAt;
  return e.kind === "message" ? e.message.createdAt : e.question.createdAt;
}

function entryKey(e: Entry): string {
  if (e.kind === "prompt") return `prompt-${e.run.id}`;
  return e.kind === "message" ? e.message.id : e.question.id;
}

function UserMessage({ run }: { run: Run }) {
  return (
    <article className="card message message-user" aria-label="Your message">
      <p className="card-meta">
        <span>You</span>
        <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time>
      </p>
      <p className="message-text">{run.prompt.trim()}</p>
    </article>
  );
}

function AgentMessage({ message }: { message: Message }) {
  return (
    <article className="card message" aria-label="Agent message">
      <p className="card-meta">
        <span>Agent</span>
        <time dateTime={message.createdAt}>{formatDate(message.createdAt)}</time>
      </p>
      <p className="message-text">{message.text}</p>
    </article>
  );
}

function AnsweredQuestion({ question, focus }: { question: Question; focus: boolean }) {
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  const ref = useRef<HTMLElement>(null);
  // The form goes away with the answer. The focus goes to the answered card, not to the body.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <article ref={ref} className="card" aria-label={question.question} tabIndex={-1}>
      <p className="card-meta">
        <span className="badge badge-done">answered</span>
        {answer && <time dateTime={answer.answeredAt}>{formatDate(answer.answeredAt)}</time>}
        {answer?.answeredBy === "agent" && <span>Decided by the agent</span>}
      </p>
      <h2 className="card-title">{question.question}</h2>
      <dl className="facts">
        <dt>Answer</dt>
        <dd>{option?.label ?? answer?.text ?? "No answer recorded"}</dd>
        {option && answer?.text && (
          <>
            <dt>Note</dt>
            <dd>{answer.text}</dd>
          </>
        )}
      </dl>
    </article>
  );
}
