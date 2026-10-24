import { useEffect, useRef, useState } from "react";
import { Navigate, useParams } from "react-router";
import type { Message, Question, Run, WatchWithRuns } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunsPage.tsx";

// The prompt of a run is the first user message of the run.
type Entry =
  | { kind: "prompt"; run: Run }
  | { kind: "message"; message: Message }
  | { kind: "question"; question: Question };

type Chat = { watch: WatchWithRuns; entries: Entry[] };

// One watch as a chat: the prompts of its runs, the agent's messages and its questions, oldest first.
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

function WatchChat({ watchId }: { watchId: string }) {
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const state = usePolling(() => loadChat(client, watchId), REFRESH_MS);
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
  // PageBody gets the chat as one item, so the log is there before the first message.
  // A screen reader announces a message only when it goes into a log that is already there.
  const chat = { ...state, data: state.data && [state.data.entries], update: () => {} };
  return (
    <PageBody
      title={state.data?.watch.issue ? `${state.data.watch.issue} watch` : "Watch"}
      state={chat}
      empty="No messages yet."
      intro={
        state.data && (
          <ul className="stack run-intro" aria-label="Runs">
            {state.data.watch.runs.map((r) => (
              <li key={r.id}>
                <RunCard run={r} chatLink={false} />
              </li>
            ))}
          </ul>
        )
      }
    >
      {(one) => <ChatLog entries={one.flat()} focusId={focusId} onAnswered={answered} />}
    </PageBody>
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
