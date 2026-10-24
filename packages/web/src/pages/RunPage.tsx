import { useParams } from "react-router";
import type { Message, Question, Run } from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { RunCard } from "./RunsPage.tsx";

type Entry = { kind: "message"; message: Message } | { kind: "question"; question: Question };

type Chat = { run: Run; entries: Entry[] };

// One run as a chat: the agent's messages and its questions, oldest first.
export function RunPage() {
  const client = useClient();
  const runId = useParams().id ?? "";
  const state = usePolling(() => loadChat(client, runId), REFRESH_MS);
  const answered = (q: Question) =>
    state.update((chat) => ({
      ...chat,
      entries: chat.entries.map((e) => (e.kind === "question" && e.question.id === q.id ? { ...e, question: q } : e)),
    }));
  // PageBody shows the entries; the run goes above them in every loaded state.
  const entries = { ...state, data: state.data?.entries, update: () => {} };
  return (
    <PageBody
      title={state.data ? `${state.data.run.issue} run` : "Run"}
      state={entries}
      empty="No messages yet."
      intro={state.data && <RunCard run={state.data.run} chatLink={false} />}
    >
      {(list) => (
        <ol className="stack chat" aria-label="Chat">
          {list.map((e) => (
            <li key={e.kind === "message" ? e.message.id : e.question.id}>
              {e.kind === "message" ? (
                <AgentMessage message={e.message} />
              ) : e.question.status === "open" ? (
                <QuestionCard question={e.question} onAnswered={answered} />
              ) : (
                <AnsweredQuestion question={e.question} />
              )}
            </li>
          ))}
        </ol>
      )}
    </PageBody>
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

function AnsweredQuestion({ question }: { question: Question }) {
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  return (
    <article className="card" aria-label={question.question}>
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
