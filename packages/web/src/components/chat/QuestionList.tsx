import { useEffect, useId, useRef } from "react";
import type { Question } from "@watchtower/contract";
import { BoxToggle, boxKey, useBoxOpen, type Box } from "../ChatBox.tsx";
import { Time } from "../Time.tsx";
import { QuestionCard } from "../../pages/QuestionCard.tsx";
import { overseerWords } from "../../writer.ts";

type QuestionListProps = {
  // The prefix of the element IDs of the open questions, for links to them.
  idPrefix: string;
  // Newest first.
  questions: Question[];
  // The IDs of the stopped runs of the watch, for the text in place of the answer form.
  stoppedRuns: ReadonlySet<string>;
  // The watch is done, for the same text.
  watchDone: boolean;
  focusId: string | null;
  box: (key: string) => Box;
  onAnswered: (q: Question) => void;
  onGone: (q: Question) => void;
};

// The questions of the runs of the watch, newest first. A question that waits has an answer form. An open question
// that does not wait has a text in place of the form.
export function QuestionList({ idPrefix, questions, stoppedRuns, watchDone, focusId, box, onAnswered, onGone }: QuestionListProps) {
  if (questions.length === 0) return <p className="state">No questions.</p>;
  return (
    <ol className="stack chat" aria-label="Questions">
      {questions.map((q) => (
        <li key={q.id} {...(q.status === "open" ? { id: `${idPrefix}-question-${q.id}`, tabIndex: -1 } : {})}>
          {q.status === "open" ? (
            <QuestionCard
              question={q}
              onAnswered={onAnswered}
              onGone={onGone}
              box={box(boxKey("question", q.id))}
              noWait={q.waits ? undefined : noWaitText(q, stoppedRuns, watchDone)}
            />
          ) : (
            <AnsweredQuestion question={q} focus={q.id === focusId} box={box(boxKey("question", q.id))} />
          )}
        </li>
      ))}
    </ol>
  );
}

// The text in place of the answer form of an open question that does not wait. The text names only a fact that the
// page has: the page can be older than the waits value of the question.
export function noWaitText(q: Question, stoppedRuns: ReadonlySet<string>, watchDone: boolean): string {
  if (stoppedRuns.has(q.runId)) return "The run stopped: no answer is needed.";
  if (watchDone) return "The watch is done: no answer is needed.";
  return "No answer is needed.";
}

// An answered question starts minimized to one line. A question that the user answers on this page opens, so the
// focus lands on the full row. A load can show the answer before the answer of the user returns, so the box opens
// also when the focus comes after the start.
function AnsweredQuestion({ question, focus, box }: { question: Question; focus: boolean; box: Box }) {
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  const answerText = option?.label ?? answer?.text ?? "No answer recorded";
  // A decision of the agent (record_decision) did not wait for the user. Its badge and its reason show it apart.
  const auto = answer?.answeredBy === "agent";
  // An answer that the overseer sent (ADR 0040).
  const by = answer && overseerWords(answer.answeredBy, answer.via);
  const badge = auto ? (
    <span className="badge badge-auto-resolved">auto-resolved</span>
  ) : (
    <>
      <span className="badge badge-done">answered</span>
      {by && <span className="via">{by}</span>}
    </>
  );
  const ref = useRef<HTMLElement>(null);
  const bodyId = useId();
  const { open, toggle } = useBoxOpen(box, focus, { opensLater: true });
  const titleId = `${bodyId}-q`;
  // The form goes away with the answer. The focus goes to the answered row, not to the body.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <article ref={ref} className="row" aria-label={question.question} tabIndex={-1}>
      <div className="box-head">
        {open ? (
          <p className="card-meta">
            {badge}
            {answer && <Time at={answer.answeredAt} />}
          </p>
        ) : (
          <p className="card-meta box-line">
            {badge}
            <span id={titleId} className="box-line-text">
              {question.question}
            </span>
            <span className="box-line-answer">{answerText}</span>
          </p>
        )}
        <BoxToggle open={open} controls={bodyId} describedBy={titleId} onToggle={toggle} />
      </div>
      <div id={bodyId} hidden={!open}>
        <h2 id={open ? titleId : undefined} className="card-title">
          {question.question}
        </h2>
        <dl className="facts">
          <dt>Answer</dt>
          <dd>{answerText}</dd>
          {option && answer?.text && (
            <>
              <dt>{auto ? "Reason" : "Note"}</dt>
              <dd>{answer.text}</dd>
            </>
          )}
        </dl>
      </div>
    </article>
  );
}
