import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { Team, type Extraction, type FileThen } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";

export const unfiledCount = (list: Extraction[]) => list.filter((e) => e.status === "unfiled").length;

type ListProps = {
  extractions: Extraction[];
  // True when the latest run of the watch has a worktree: an unfiled extraction then also has "Fix here".
  fixable: boolean;
  // True when the watch has loaded and is not done: a fixing extraction then has "Back to unfiled".
  open: boolean;
  onChange: (extraction: Extraction) => void;
};

// The extractions of a watch, oldest first. An unfiled one has "File", "Scope", "Dev" and "Drop", and also
// "Fix here" when it is fixable. Scope and Dev file it as File does, then the api starts a watch on the new
// issue. It has no action while the runner files it. When a filing failed for good, the card shows the
// error with the actions. A filed one shows its issue, and a link to the watch that Scope or Dev started.
// A fixing one in an open watch has "Back to unfiled" for a fix that does not come. A fixed one has no
// action and shows the short sha of its commit.
export function ExtractionList({ extractions, fixable, open, onChange }: ListProps) {
  if (extractions.length === 0) return <p className="state">No extractions yet.</p>;
  return (
    <ol className="stack" aria-label="Extractions">
      {extractions.map((e) => (
        <li key={e.id}>
          <ExtractionCard extraction={e} fixable={fixable} open={open} onChange={onChange} />
        </li>
      ))}
    </ol>
  );
}

type CardProps = {
  extraction: Extraction;
  fixable: boolean;
  open: boolean;
  onChange: (extraction: Extraction) => void;
};

// The button that opens the file form, and so the start after the filing.
type FileAction = "file" | FileThen;
const FILE_ACTIONS: { action: FileAction; label: string }[] = [
  { action: "scope", label: "Scope" },
  { action: "dev", label: "Dev" },
  { action: "file", label: "File" },
];

function ExtractionCard({ extraction: e, fixable, open, onChange }: CardProps) {
  const client = useClient();
  const id = useId();
  // The action whose form is open. Null when no form is open.
  const [editing, setEditing] = useState<FileAction | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The new state after File, Drop, Fix here or Back to unfiled. The status element announces it.
  const [announcement, setAnnouncement] = useState("");
  // After File, Drop, Fix here or Back to unfiled, the button goes away. The heading gets the focus.
  const heading = useRef<HTMLHeadingElement>(null);
  // After Cancel, the form goes away. The button that opened it gets the focus again.
  const focusFile = useRef<FileAction | null>(null);

  const send = async (action: () => Promise<Extraction>) => {
    setSending(true);
    setError(null);
    try {
      const changed = await action();
      onChange(changed);
      setEditing(null);
      setAnnouncement(`The extraction is ${changed.filing ? "filing" : changed.status}.`);
      heading.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const status = e.filing ? "filing" : e.status;
  const fileable = e.status === "unfiled" && !e.filing;
  // A poll can show that another tab filed or dropped the extraction. Then the form closes, the
  // status element announces the new state, and the heading gets the focus. While this tab sends,
  // send does these steps.
  useEffect(() => {
    if (!editing || fileable || sending) return;
    setEditing(null);
    setAnnouncement(`The extraction is ${status} in another tab.`);
    heading.current?.focus();
  }, [editing, fileable, sending, status]);
  // A poll can show that the runner stopped the filing. The status element announces the error.
  const wasFiling = useRef(e.filing);
  useEffect(() => {
    if (wasFiling.current && fileable && e.error) setAnnouncement(`The filing failed: ${e.error}`);
    wasFiling.current = e.filing;
  }, [e.filing, e.error, fileable]);
  return (
    <article className="card" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${status}`}>{status}</span>
        <span>{e.team}</span>
        {e.issue && <IssueLink issue={e.issue} withTitle cardTitle={e.title} />}
        {e.status === "filed" && e.startedWatchId && (
          <Link to={`/watches/${encodeURIComponent(e.startedWatchId)}`}>Open the watch of {e.issue}</Link>
        )}
        {e.status === "fixed" && e.sha && <code title={e.sha}>{e.sha.slice(0, 7)}</code>}
        <time dateTime={e.createdAt}>{formatDate(e.createdAt)}</time>
      </p>
      <h2 id={`${id}-title`} ref={heading} className="card-title" tabIndex={-1}>
        {e.title}
      </h2>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {editing && fileable ? (
        <FileForm
          extraction={e}
          action={editing}
          sending={sending}
          onCancel={() => {
            focusFile.current = editing;
            setEditing(null);
          }}
          onSubmit={(input) =>
            send(() => client.extractions.file(e.id, editing === "file" ? input : { ...input, then: editing }))
          }
        />
      ) : (
        <>
          {e.body && <p className="message-text">{e.body}</p>}
          {fileable && e.error && <p className="state-error">The runner could not file it: {e.error}</p>}
          {fileable && (
            <div className="actions">
              <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.extractions.drop(e.id))}>
                Drop
              </button>
              {fixable && (
                <button
                  type="button"
                  className="secondary"
                  disabled={sending}
                  onClick={() => send(() => client.extractions.fixHere(e.id))}
                >
                  Fix here
                </button>
              )}
              {FILE_ACTIONS.map(({ action, label }) => (
                <button
                  key={action}
                  type="button"
                  className={action === "file" ? "primary" : "secondary"}
                  disabled={sending}
                  onClick={() => setEditing(action)}
                  ref={(button) => {
                    if (button && focusFile.current === action) {
                      focusFile.current = null;
                      button.focus();
                    }
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {e.status === "fixing" && open && (
            <div className="actions">
              <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.extractions.unfix(e.id))}>
                Back to unfiled
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not change the extraction: {error}
        </p>
      )}
    </article>
  );
}

type FormProps = {
  extraction: Extraction;
  action: FileAction;
  sending: boolean;
  onCancel: () => void;
  onSubmit: (input: { title: string; body: string; team: Team }) => void;
};

// The label of the submit button for each action.
const SUBMIT: Record<FileAction, string> = { file: "File to Linear", scope: "File and scope", dev: "File and dev" };

// The user can change the title, the body and the team before the runner files the extraction. Scope and
// Dev use the same form.
function FileForm({ extraction, action, sending, onCancel, onSubmit }: FormProps) {
  const id = useId();
  const [title, setTitle] = useState(extraction.title);
  const [body, setBody] = useState(extraction.body);
  const [team, setTeam] = useState<Team>(extraction.team);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    onSubmit({ title: title.trim(), body, team });
  };

  return (
    <form onSubmit={submit}>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">File to Linear</legend>
        <div className="field">
          <label htmlFor={`${id}-title`}>Title</label>
          <input id={`${id}-title`} value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label htmlFor={`${id}-body`}>Body</label>
          <textarea id={`${id}-body`} value={body} rows={4} onChange={(e) => setBody(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-team`}>Team</label>
          <select id={`${id}-team`} value={team} onChange={(e) => setTeam(Team.parse(e.target.value))}>
            {Team.options.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </fieldset>
      <div className="actions">
        <button type="button" className="secondary" disabled={sending} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={sending || !title.trim()}>
          {sending ? "Filing…" : SUBMIT[action]}
        </button>
      </div>
    </form>
  );
}
