import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiRequestError, type AnswerQuestion, type Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { BoxToggle, useBoxOpen, type Box } from "../components/ChatBox.tsx";
import { QuestionLink } from "../components/IssueLink.tsx";
import { Time } from "../components/Time.tsx";
import type { Focus } from "./SightingCard.tsx";

type Choice = { kind: "option"; key: string } | { kind: "text" } | null;

// The answers in progress of a page, by question ID. A row that moves to another list mounts again: it takes its
// choice and its text from here, and gets the focus again when the focus was in it.
export type Drafts = Map<string, { choice: Choice; text: string; focused?: boolean }>;

// The row gives its element with the answer and with a 409, so that the page knows if the focus
// is in the row.
type Props = {
  question: Question;
  onAnswered: (answered: Question, card: HTMLElement | null) => void;
  // A 409 from the answer: the question is already answered.
  onGone: (question: Question, card: HTMLElement | null) => void;
  headingLevel?: 2 | 3;
  // The row also shows the time.
  withTime?: boolean;
  // A request to move the focus to the row. With this prop, the row can get the focus.
  focus?: Focus | null;
  // Icon links at the end of the header line.
  links?: ReactNode;
  // With a box, the row has the eye button and the user can minimize it to one line. The row starts open.
  box?: Box;
  // The text in place of the answer form, for an open question that does not wait (Question.waits). With this prop,
  // the row can get the focus.
  noWait?: string;
  drafts?: Drafts;
};

export function QuestionCard(props: Props) {
  return props.box ? <BoxedCard {...props} box={props.box} /> : <Card {...props} open />;
}

function BoxedCard(props: Props & { box: Box }) {
  const { open, toggle, show } = useBoxOpen(props.box, true);
  return <Card {...props} open={open} onToggle={toggle} onShow={show} />;
}

function Card({
  question,
  onAnswered,
  onGone,
  headingLevel = 2,
  withTime = false,
  focus,
  links,
  open,
  onToggle,
  onShow,
  noWait,
  drafts,
}: Props & { open: boolean; onToggle?: () => void; onShow?: () => void }) {
  const Heading = `h${headingLevel}` as const;
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  // The focus comes here after an answer on the row next to it.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  // A load can swap the answer form for the text of a question that does not wait. When the form had the focus, the
  // focus goes to the row, so that the focus does not drop to the body. The cleanup of the ref runs before React
  // removes the form, so the form still holds the focus.
  const formHadFocus = useRef(false);
  const formRef = useCallback((form: HTMLFormElement | null) => {
    if (!form) return;
    return () => {
      formHadFocus.current = form.contains(document.activeElement);
    };
  }, []);
  useEffect(() => {
    if (noWait === undefined || !formHadFocus.current) return;
    formHadFocus.current = false;
    if (document.activeElement === null || document.activeElement === document.body) ref.current?.focus();
  }, [noWait]);
  const [choice, setChoice] = useState<Choice>(() => drafts?.get(question.id)?.choice ?? null);
  const [text, setText] = useState(() => drafts?.get(question.id)?.text ?? "");
  useEffect(() => {
    drafts?.set(question.id, { choice, text });
  }, [drafts, question.id, choice, text]);
  // The cleanup runs before React removes the row, so the row still holds the focus.
  useLayoutEffect(() => {
    const card = ref.current;
    if (!drafts || !card) return;
    const draft = drafts.get(question.id);
    if (draft?.focused) {
      drafts.set(question.id, { ...draft, focused: false });
      if (document.activeElement === null || document.activeElement === document.body) {
        (card.querySelector<HTMLElement>("textarea, input:checked") ?? card).focus();
      }
    }
    return () => {
      const left = drafts.get(question.id);
      if (left && card.contains(document.activeElement)) drafts.set(question.id, { ...left, focused: true });
    };
  }, [drafts, question.id]);
  // Only a click on "Write my own answer" moves the focus to the text box. A row that mounts again with the text
  // choice does not take the focus from another row.
  const focusText = useRef(false);
  const textRef = useCallback((box: HTMLTextAreaElement | null) => {
    if (box && focusText.current) box.focus();
    focusText.current = false;
  }, []);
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
      if (err instanceof ApiRequestError && err.status === 409) {
        onGone(question, ref.current);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
      // The user can minimize the box while the answer is in flight. The box opens, so the error shows.
      onShow?.();
    }
  };

  const meta = (
    <p className="card-meta">
      <QuestionLink question={question} withTitle />
      {withTime && <Time at={question.createdAt} />}
      {links}
    </p>
  );

  return (
    <article ref={ref} className="row" aria-labelledby={`${id}-q`} tabIndex={focus === undefined && noWait === undefined ? undefined : -1}>
      {!onToggle ? (
        meta
      ) : (
        <div className="box-head">
          {open ? (
            meta
          ) : (
            <p className="card-meta box-line">
              <QuestionLink question={question} />
              <span id={`${id}-q`} className="box-line-text">
                {question.question}
              </span>
            </p>
          )}
          <BoxToggle open={open} controls={`${id}-body`} describedBy={`${id}-q`} onToggle={onToggle} />
        </div>
      )}
      {/* The body stays in the page when the box is minimized, so a chosen option is still there when it opens. */}
      <div id={`${id}-body`} hidden={!open}>
        <Heading id={open ? `${id}-q` : undefined} className="card-title">
          {question.question}
        </Heading>
        {question.context && <p className="context">{question.context}</p>}
        {/* Only a person settles a question of the user: the reason says why. */}
        {question.owner === "user" && (
          <p className="owner-reason">
            <span className="badge badge-accent">For you</span> {question.ownerReason}
          </p>
        )}
        {noWait !== undefined ? (
          <p className="state">{noWait}</p>
        ) : (
          <form ref={formRef} onSubmit={submit}>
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
                  onChange={() => {
                    focusText.current = true;
                    setChoice({ kind: "text" });
                  }}
                />
                <span className="option-body">
                  <span className="option-label">Write my own answer</span>
                </span>
              </label>
              {choice?.kind === "text" && (
                <label className="free-text">
                  <span className="visually-hidden">Free-text answer</span>
                  <textarea ref={textRef} value={text} rows={3} onChange={(e) => setText(e.target.value)} />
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
        )}
      </div>
    </article>
  );
}

function toAnswer(choice: Choice, text: string): AnswerQuestion | null {
  if (choice?.kind === "option") return { optionKey: choice.key, text: null };
  if (choice?.kind === "text" && text.trim() !== "") return { optionKey: null, text: text.trim() };
  return null;
}
