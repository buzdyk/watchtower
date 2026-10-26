import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiRequestError, type AnswerQuestion, type Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";
import type { Focus } from "./SightingCard.tsx";

type Choice = { kind: "option"; key: string } | { kind: "text" } | null;

// The card gives its element with the answer and with a 409, so that the page knows if the focus
// is in the card.
type Props = {
  question: Question;
  onAnswered: (answered: Question, card: HTMLElement | null) => void;
  headingLevel?: 2 | 3;
  // The card has a button that opens and closes it. Closed, it shows no context and no option
  // descriptions. A question with no context and no descriptions gets no button. The card also
  // shows the time.
  collapsible?: boolean;
  // A 409 from the answer: the question is already answered. Without it, the card shows the error.
  onGone?: (question: Question, card: HTMLElement | null) => void;
  // A request to move the focus to the card. With this prop, the card can get the focus.
  focus?: Focus | null;
  // Links at the bottom of the card.
  links?: ReactNode;
};

export function QuestionCard({
  question,
  onAnswered,
  headingLevel = 2,
  collapsible = false,
  onGone,
  focus,
  links,
}: Props) {
  const Heading = `h${headingLevel}` as const;
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  // The focus comes here after an answer on the card next to it.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  const [expanded, setExpanded] = useState(!collapsible);
  const details = question.context !== "" || question.options.some((o) => o.description);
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
      if (onGone && err instanceof ApiRequestError && err.status === 409) {
        onGone(question, ref.current);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };

  return (
    <article
      ref={ref}
      className="card"
      aria-labelledby={`${id}-q`}
      tabIndex={focus === undefined ? undefined : -1}
    >
      <p className="card-meta">
        <IssueLink issue={question.issue} withTitle />
        {collapsible && <time dateTime={question.createdAt}>{formatDate(question.createdAt)}</time>}
      </p>
      <Heading id={`${id}-q`} className="card-title">
        {question.question}
      </Heading>
      {collapsible && details && (
        <button
          type="button"
          className="link-button"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Hide details" : "Show details"}
        </button>
      )}
      {expanded && question.context && <p className="context">{question.context}</p>}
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
                aria-describedby={expanded && option.description ? `${id}-${option.key}` : undefined}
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
                {expanded && option.description && (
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
      {links && <p className="run-links">{links}</p>}
    </article>
  );
}

function toAnswer(choice: Choice, text: string): AnswerQuestion | null {
  if (choice?.kind === "option") return { optionKey: choice.key, text: null };
  if (choice?.kind === "text" && text.trim() !== "") return { optionKey: null, text: text.trim() };
  return null;
}
