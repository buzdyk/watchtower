import { useId, useState, type FormEvent } from "react";
import { ApiRequestError, type Question } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";

type Props = {
  question: Question;
  headingLevel?: 2 | 3;
  // The question with the new ADR. The page shows it now, before the next poll.
  onUpdated: (updated: Question) => void;
};

export function Decision({ question, headingLevel = 2, onUpdated }: Props) {
  const Heading = `h${headingLevel}` as const;
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  return (
    <article className="card" aria-label={question.question}>
      <p className="card-meta">
        <IssueLink issue={question.issue} withTitle />
        {answer && (
          <time dateTime={answer.answeredAt}>{formatDate(answer.answeredAt)}</time>
        )}
        {answer?.answeredBy === "agent" && <span>Decided by the agent</span>}
      </p>
      <Heading className="card-title">{question.question}</Heading>
      <dl className="facts">
        <dt>Decision</dt>
        <dd>{option?.label ?? answer?.text ?? "No answer recorded"}</dd>
        {option && answer?.text && (
          <>
            <dt>Note</dt>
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

  const save = async (adr: string | null) => {
    setSending(true);
    setError(null);
    try {
      onUpdated(await client.questions.update(question.id, { adr }));
      setEditing(false);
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

  if (!editing) {
    return (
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
            setEditing(true);
          }}
        >
          {question.adr ? "Change" : "Link ADR"}
        </button>
      </span>
    );
  }

  // noValidate: the API checks the URL, and the card shows its error.
  return (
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
        <button type="button" className="secondary" disabled={sending} onClick={() => setEditing(false)}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={sending || !value.trim()}>
          {sending ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

// A 400 names the problem in its issues, for example "adr: an http or https URL".
function errorText(err: unknown): string {
  if (err instanceof ApiRequestError && err.body?.issues?.length) {
    return err.body.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

// A short text for the link: "PR #12" for a GitHub PR, the file name for a file on GitHub, else the URL.
export function adrLabel(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== "github.com") return url;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[2] === "pull" && /^\d+$/.test(parts[3] ?? "")) return `PR #${parts[3]}`;
  if (parts[2] === "blob" && parts.length > 4) return decodeURIComponent(parts.at(-1)!);
  return url;
}

export function newestFirst(questions: Question[]): Question[] {
  const at = (q: Question) => q.answer?.answeredAt ?? q.createdAt;
  return questions.toSorted((a, b) => at(b).localeCompare(at(a)));
}
