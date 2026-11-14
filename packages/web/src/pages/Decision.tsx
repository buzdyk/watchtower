import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiRequestError, type Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { QuestionLink } from "../components/IssueLink.tsx";
import { Time } from "../components/Time.tsx";
import { overseerWords } from "../writer.ts";

type Props = {
  question: Question;
  headingLevel?: 2 | 3;
  // The question that the API returns after the ADR changes.
  onUpdated: (updated: Question) => void;
  // Icon links at the end of the header line, for example to the page of the watch.
  links?: ReactNode;
};

export function Decision({ question, headingLevel = 2, onUpdated, links }: Props) {
  const Heading = `h${headingLevel}` as const;
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  // A decision of the agent (record_decision) did not wait for the user. As on the watch page, its badge and its
  // reason show it apart.
  const auto = answer?.answeredBy === "agent";
  // An answer that the overseer sent (ADR 0040), as on the watch page.
  const by = answer && overseerWords(answer.answeredBy, answer.via);
  return (
    <article className="row" aria-label={question.question}>
      <p className="card-meta">
        {/* The issue page is the one page with decisions, and its heading shows the title. */}
        <QuestionLink question={question} />
        {answer && (
          <Time at={answer.answeredAt} />
        )}
        {auto && <span className="badge badge-auto-resolved">auto-resolved</span>}
        {by && <span className="via">{by}</span>}
        {links}
      </p>
      <Heading className="card-title">{question.question}</Heading>
      <dl className="facts">
        <dt>Decision</dt>
        <dd>{option?.label ?? answer?.text ?? "No answer recorded"}</dd>
        {option && answer?.text && (
          <>
            <dt>{auto ? "Reason" : "Note"}</dt>
            <dd>{answer.text}</dd>
          </>
        )}
        <dt>ADR</dt>
        <dd>
          <AdrLink question={question} onUpdated={onUpdated} />
        </dd>
      </dl>
    </article>
  );
}

// The link to the ADR, and an inline field that sets, changes or clears it.
function AdrLink({ question, onUpdated }: { question: Question; onUpdated: (updated: Question) => void }) {
  const client = useClient();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The result of Save or Remove. The status element announces it. Opening the form clears it, so that a
  // second "ADR linked." is a change too, and the screen reader announces it again.
  const [announcement, setAnnouncement] = useState("");
  // After Save, Remove or Cancel, the form goes away. The Change or Link ADR button gets the focus again.
  const focusButton = useRef(false);

  const close = () => {
    focusButton.current = true;
    setEditing(false);
  };

  const save = async (adr: string | null) => {
    setSending(true);
    setError(null);
    try {
      onUpdated(await client.questions.update(question.id, { adr }));
      setAnnouncement(adr ? "ADR linked." : "ADR removed.");
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const adr = value.trim();
    if (adr) void save(adr);
  };

  const link = (
    <span className="adr">
      {question.adr ? (
        <a href={question.adr} target="_blank" rel="noreferrer" title={question.adr}>
          {adrLabel(question.adr)}
        </a>
      ) : (
        <span className="adr-none">None</span>
      )}{" "}
      <button
        type="button"
        className="link-button"
        onClick={() => {
          setValue(question.adr ?? "");
          setError(null);
          setAnnouncement("");
          setEditing(true);
        }}
        ref={(button) => {
          if (button && focusButton.current) {
            focusButton.current = false;
            button.focus();
          }
        }}
      >
        {question.adr ? "Change" : "Link ADR"}
      </button>
    </span>
  );

  // noValidate: the API checks the URL, and the row shows its error.
  const form = (
    <form className="adr-form" onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor={`${id}-adr`}>ADR URL</label>
        <input
          id={`${id}-adr`}
          type="url"
          value={value}
          placeholder="https://github.com/…/docs/adrs/0001-….md"
          disabled={sending}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => setValue(e.target.value)}
          autoFocus
        />
      </div>
      {error && (
        <p id={`${id}-error`} className="state-error" role="alert">
          Could not save the ADR: {error}
        </p>
      )}
      <div className="actions">
        {question.adr && (
          <button type="button" className="secondary" disabled={sending} onClick={() => void save(null)}>
            Remove
          </button>
        )}
        <button type="button" className="secondary" disabled={sending} onClick={close}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={sending || !value.trim()}>
          {sending ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );

  // The status element stays in the DOM when the form opens and closes, so that it announces each change.
  return (
    <>
      <span className="visually-hidden" role="status">
        {announcement}
      </span>
      {editing ? form : link}
    </>
  );
}

// A 400 names the problem in its issues, for example "adr: an http or https URL".
function errorText(err: unknown): string {
  if (err instanceof ApiRequestError && err.body?.issues?.length) {
    return err.body.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

// A short text for the link: "owner/repo#12" for a GitHub PR, the file name for a file on GitHub, else the URL.
export function adrLabel(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== "github.com") return url;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[2] === "pull" && /^\d+$/.test(parts[3] ?? "")) return `${parts[0]}/${parts[1]}#${parts[3]}`;
  if (parts[2] === "blob" && parts.length > 4) {
    const file = parts.at(-1)!;
    // A bad percent escape, for example "100%.md", makes decodeURIComponent throw. Then the label is the raw part.
    try {
      return decodeURIComponent(file);
    } catch {
      return file;
    }
  }
  return url;
}

export function newestFirst(questions: Question[]): Question[] {
  const at = (q: Question) => q.answer?.answeredAt ?? q.createdAt;
  return questions.toSorted((a, b) => at(b).localeCompare(at(a)));
}
