import { useId, useState, type FormEvent } from "react";
import { ApiRequestError, type Reply, type ReplyRound, type ReplyRoundStatus } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { Markdown } from "../components/Markdown.tsx";

// The statuses of a round that the user can edit and send, as in the api.
const OPEN: readonly ReplyRoundStatus[] = ["draft", "failed"];

type Props = {
  round: ReplyRound;
  // True while a run of the watch is active: the runner sends no round then, so Send is disabled.
  running: boolean;
  onChange: (round: ReplyRound) => void;
};

// The draft replies of a round of an answer run (ADR 0021). In draft or failed, the user edits or drops each reply
// that is not posted, then sends the round: the runner pushes the fix commits and posts the replies. In another
// status the panel only shows the round.
export function RepliesPanel({ round, running, onChange }: Props) {
  const client = useClient();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = OPEN.includes(round.status);
  const left = round.replies.some((r) => !r.dropped && r.postedAt === null);
  const changeReply = (reply: Reply) =>
    onChange({ ...round, replies: round.replies.map((r) => (r.id === reply.id ? reply : r)) });
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      onChange(await client.replyRounds.send(round.id));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="replies" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="card-meta">
        <span>Replies</span>
        <span className={`badge badge-${round.status}`}>{round.status}</span>
        <code title={round.headSha}>{round.headSha.slice(0, 7)}</code>
      </h3>
      {round.error && <p className="run-error">{round.error}</p>}
      <ul className="stack" aria-label="Replies">
        {round.replies.map((reply) => (
          <li key={reply.id}>
            <ReplyCard reply={reply} pr={round.pr} editable={open && reply.postedAt === null} disabled={sending} onChange={changeReply} />
          </li>
        ))}
      </ul>
      {open && (
        <div className="actions">
          <button type="button" className="primary" disabled={sending || running || !left} onClick={send}>
            Send
          </button>
        </div>
      )}
      {open && running && <p className="card-meta">A run of the watch is active. Send after it ends.</p>}
      {open && !left && <p className="card-meta">No reply to send: each reply is dropped or posted.</p>}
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
  disabled: boolean;
  onChange: (reply: Reply) => void;
};

function ReplyCard({ reply, pr, editable, disabled, onChange }: CardProps) {
  const client = useClient();
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(reply.body);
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
    if (await update({ body })) setEditing(false);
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
                setEditing(false);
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
          {reply.body ? <Markdown text={reply.body} /> : <p className="card-meta">No text: the runner only resolves the thread.</p>}
          {editable && (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => update({ dropped: !reply.dropped })}>
                {reply.dropped ? "Undo drop" : "Drop"}
              </button>
              {!reply.dropped && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setBody(reply.body);
                    setEditing(true);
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
