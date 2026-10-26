import { useId, useRef, useState, type FormEvent } from "react";
import type { AnswerQuestion, Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";

type Choice = { kind: "option"; key: string } | { kind: "text" } | null;

// The card gives its element with the answer.
type Props = {
  question: Question;
  onAnswered: (answered: Question, card: HTMLElement | null) => void;
  headingLevel?: 2 | 3;
};

export function QuestionCard({ question, onAnswered, headingLevel = 2 }: Props) {
  const Heading = `h${headingLevel}` as const;
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const [choice, setChoice] = useState<Choice>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = toAnswer(choice, text);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!answer) return;
    setSending(true);
    setError(null);
    try {
      onAnswered(await client.questions.answer(question.id, answer), ref.current);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };

  return (
    <article ref={ref} className="card" aria-labelledby={`${id}-q`}>
      <p className="card-meta">
        <IssueLink issue={question.issue} withTitle />
      </p>
      <Heading id={`${id}-q`} className="card-title">
        {question.question}
      </Heading>
      {question.context && <p className="context">{question.context}</p>}
      <form onSubmit={submit}>
        <fieldset className="options" disabled={sending}>
          <legend className="visually-hidden">Your answer</legend>
          {question.options.map((option) => (
            <label key={option.key} className="option">
              <input
                type="radio"
                name={id}
                checked={choice?.kind === "option" && choice.key === option.key}
                onChange={() => setChoice({ kind: "option", key: option.key })}
                aria-labelledby={`${id}-${option.key}-label`}
                aria-describedby={option.description ? `${id}-${option.key}` : undefined}
              />
              <span className="option-body">
                <span id={`${id}-${option.key}-label`} className="option-label">
                  {option.label}
                  {option.key === question.recommendation && (
                    <>
                      {" "}
                      <span className="badge badge-accent">Recommended</span>
                    </>
                  )}
                </span>
                {option.description && (
                  <span id={`${id}-${option.key}`} className="option-description">
                    {option.description}
                  </span>
                )}
              </span>
            </label>
          ))}
          <label className="option">
            <input
              type="radio"
              name={id}
              checked={choice?.kind === "text"}
              onChange={() => setChoice({ kind: "text" })}
            />
            <span className="option-body">
              <span className="option-label">Write my own answer</span>
            </span>
          </label>
          {choice?.kind === "text" && (
            <label className="free-text">
              <span className="visually-hidden">Free-text answer</span>
              <textarea value={text} rows={3} onChange={(e) => setText(e.target.value)} autoFocus />
            </label>
          )}
        </fieldset>
        {error && (
          <p className="state-error" role="alert">
            Could not send the answer: {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="primary" disabled={!answer || sending}>
            {sending ? "Sending…" : "Confirm answer"}
          </button>
        </div>
      </form>
    </article>
  );
}

function toAnswer(choice: Choice, text: string): AnswerQuestion | null {
  if (choice?.kind === "option") return { optionKey: choice.key, text: null };
  if (choice?.kind === "text" && text.trim() !== "") return { optionKey: null, text: text.trim() };
  return null;
}
