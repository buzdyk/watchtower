import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, type Reply, type ReplyRound, type ReplyRoundStatus } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { Markdown } from "../components/Markdown.tsx";

// The statuses of a round that the user can edit and send, as in the api.
const OPEN: readonly ReplyRoundStatus[] = ["draft", "failed"];

type Props = {
  round: ReplyRound;
  // True while a run of the watch is active: Send is disabled then.
  running: boolean;
  onChange: (round: ReplyRound) => void;
};

// The draft replies of a round of an answer run (ADR 0025). In draft or failed, the user edits or drops each reply
// that is not posted, then sends the round: the runner pushes the fix commits and posts the replies. In another
// status the panel only shows the round.
export function RepliesPanel({ round, running, onChange }: Props) {
  const client = useClient();
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The replies with an open edit. Send posts the saved text, so an open edit disables Send.
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set());
  const [focusTitle, setFocusTitle] = useState(false);
  const open = OPEN.includes(round.status);
  const editable = (reply: Reply) => open && reply.postedAt === null;
  // The work left, as in the api: a reply that is not posted, or a resolve. A send resolves the thread of a posted
  // reply again, so a failed round whose resolve failed after the last post can go again.
  const left = round.replies.some((r) => !r.dropped && (r.postedAt === null || (round.status === "failed" && r.resolve)));
  const unsaved = round.replies.some((r) => editable(r) && editing.has(r.id));
  // A round that is not open closes each edit: the api refuses a change to its replies.
  useEffect(() => {
    if (!open) setEditing(new Set());
  }, [open]);
  // After a send, the Send button goes, so the focus goes to the title of the panel.
  useEffect(() => {
    if (!focusTitle) return;
    title.current?.focus();
    setFocusTitle(false);
  }, [focusTitle]);
  const changeReply = (reply: Reply) =>
    onChange({ ...round, replies: round.replies.map((r) => (r.id === reply.id ? reply : r)) });
  const setReplyEditing = (replyId: string, value: boolean) =>
    setEditing((ids) => {
      const next = new Set(ids);
      if (value) next.add(replyId);
      else next.delete(replyId);
      return next;
    });
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      onChange(await client.replyRounds.send(round.id));
      setFocusTitle(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="replies" aria-labelledby={`${id}-title`}>
      {/* The run cards have no heading, so the title of the panel is an h2 below the page title, as the cards of
          the other tabs. */}
      {/* The copy button is outside the heading, so the name of the heading does not hold its label. */}
      <div className="card-meta replies-title">
        <h2 id={`${id}-title`} ref={title} tabIndex={-1} className="replies-heading">
          <span>Replies</span>
          <span className={`badge badge-${round.status}`}>{round.status}</span>
          <code title={round.headSha}>{round.headSha.slice(0, 7)}</code>
        </h2>
        <CopyButton text={round.headSha} label="Copy SHA" quiet size={14} />
      </div>
      <div role="status">
        <span className="visually-hidden">The round is {round.status}.</span>
        {round.error && <p className="run-error">{round.error}</p>}
      </div>
      <ul className="stack" aria-label="Replies">
        {round.replies.map((reply) => (
          <li key={reply.id}>
            <ReplyCard
              reply={reply}
              pr={round.pr}
              editable={editable(reply)}
              editing={editable(reply) && editing.has(reply.id)}
              disabled={sending}
              onEditing={(value) => setReplyEditing(reply.id, value)}
              onChange={changeReply}
            />
          </li>
        ))}
      </ul>
      {open && (
        <div className="actions">
          <button type="button" className="primary" disabled={sending || running || !left || unsaved} onClick={send}>
            Send
          </button>
        </div>
      )}
      {open && running && <p className="card-meta">A run of the watch is active. Send after it ends.</p>}
      {open && !left && <p className="card-meta">No reply to send: each reply is dropped, or posted with no resolve.</p>}
      {open && unsaved && <p className="card-meta">Save or cancel each edit before Send.</p>}
      {error && (
        <p className="state-error" role="alert">
          Could not send the replies: {error}
        </p>
      )}
    </section>
  );
}

type CardProps = {
  reply: Reply;
  // The PR of the round. A reply on a thread of another PR shows its PR number.
  pr: number;
  editable: boolean;
  // True while the reply has an open edit. The panel keeps it, so Send knows of each open edit.
  editing: boolean;
  disabled: boolean;
  onEditing: (editing: boolean) => void;
  onChange: (reply: Reply) => void;
};

function ReplyCard({ reply, pr, editable, editing, disabled, onEditing, onChange }: CardProps) {
  const client = useClient();
  const id = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const [body, setBody] = useState(reply.body);
  // After Save or Cancel, the Edit button gets the focus back.
  const [focusEdit, setFocusEdit] = useState(false);
  useEffect(() => {
    if (!focusEdit || editing) return;
    editButton.current?.focus();
    setFocusEdit(false);
  }, [focusEdit, editing]);
  const close = () => {
    onEditing(false);
    setFocusEdit(true);
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = async (input: { body?: string; dropped?: boolean }): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      onChange(await client.replies.update(reply.id, input));
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (await update({ body })) close();
  };
  const busy = disabled || saving;
  const name = [reply.label, reply.path].filter(Boolean).join(" ") || reply.threadId;
  return (
    <article className={`card reply${reply.dropped ? " reply-dropped" : ""}`} aria-label={`Reply ${name}`}>
      <p className="card-meta">
        {reply.label && <span>{reply.label}</span>}
        <span className="badge">{reply.triage}</span>
        {reply.path && <code>{reply.path}</code>}
        {reply.pr !== pr && <span>PR #{reply.pr}</span>}
        {reply.resolve && <span>resolves the thread</span>}
        {reply.dropped && <span className="badge">dropped</span>}
        {reply.postedAt && <span className="badge badge-done">posted</span>}
      </p>
      {editing ? (
        <form onSubmit={save}>
          <div className="field">
            <label htmlFor={`${id}-body`} className="visually-hidden">
              Reply text
            </label>
            <textarea id={`${id}-body`} rows={4} value={body} autoFocus onChange={(e) => setBody(e.target.value)} />
          </div>
          <div className="actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                setBody(reply.body);
                setError(null);
                close();
              }}
            >
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </form>
      ) : (
        <>
          {reply.body ? <Markdown text={reply.body} top={3} /> : <p className="card-meta">No text: the runner only resolves the thread.</p>}
          {editable && (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => update({ dropped: !reply.dropped })}>
                {reply.dropped ? "Undo drop" : "Drop"}
              </button>
              {!reply.dropped && (
                <button
                  ref={editButton}
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setBody(reply.body);
                    onEditing(true);
                  }}
                >
                  Edit
                </button>
              )}
            </div>
          )}
        </>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not change the reply: {error}
        </p>
      )}
    </article>
  );
}

function errorText(err: unknown): string {
  if (err instanceof ApiRequestError && err.body?.issues?.length) {
    return err.body.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}
