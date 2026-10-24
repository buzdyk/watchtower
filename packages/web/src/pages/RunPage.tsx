import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import type { Message, Question, Run } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunsPage.tsx";

type Entry = { kind: "message"; message: Message } | { kind: "question"; question: Question };

type Chat = { run: Run; entries: Entry[] };

// One run as a chat: the agent's messages and its questions, oldest first.
// The key makes a new chat for each run, so the chat of the last run does not show.
export function RunPage() {
  const runId = useParams().id ?? "";
  return <RunChat key={runId} runId={runId} />;
}

function RunChat({ runId }: { runId: string }) {
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const state = usePolling(() => loadChat(client, runId), REFRESH_MS);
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
      title={state.data ? `${state.data.run.issue} run` : "Run"}
      state={chat}
      empty="No messages yet."
      intro={
        state.data && (
          <div className="run-intro">
            <RunCard run={state.data.run} chatLink={false} />
          </div>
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
            <li key={e.kind === "message" ? e.message.id : e.question.id}>
              {e.kind === "message" ? (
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

async function loadChat(client: WebClient, runId: string): Promise<Chat> {
  const run = await client.runs.get(runId);
  if (!run.sessionId) return { run, entries: [] };
  const [messages, questions] = await Promise.all([
    client.sessions.messages(run.sessionId),
    client.questions.list({ sessionId: run.sessionId }),
  ]);
  const entries: Entry[] = [
    ...messages.map((message) => ({ kind: "message" as const, message })),
    ...questions.map((question) => ({ kind: "question" as const, question })),
  ];
  return { run, entries: entries.toSorted((a, b) => at(a).localeCompare(at(b))) };
}

function at(e: Entry): string {
  return e.kind === "message" ? e.message.createdAt : e.question.createdAt;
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
