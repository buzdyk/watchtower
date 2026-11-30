import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { CreateMessage, type Message } from "@watchtower/contract";

// send: the write of the message to the watch or the chat. doneText: the line above a message that did not go out,
// when done is true. unstartedText: the line under the field when unstarted is true.
type MessageBoxProps = {
  send: (text: string) => Promise<Message>;
  done: boolean;
  doneText?: string;
  unstarted: boolean;
  unstartedText?: string;
  onSent: (message: Message) => void;
};

// The user writes to the agent of the latest run. The agent answers in the Messages tab after its turn.
// A done watch and a closed chat have no box. The text that the user wrote and did not send stays on the page, so
// that the user can copy it. When the latest run did not start, the box tells the user that no agent
// reads the message now.
export function MessageBox({
  send,
  done,
  doneText = "The watch is done. This message did not go to the agent:",
  unstarted,
  unstartedText = "The latest run did not start, so no agent reads this message now. A new run reads it when it starts.",
  onSent,
}: MessageBoxProps) {
  const id = useId();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // The field error is about the text. The send error is about the request.
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // The disabled fieldset drops the focus while the message goes out. After the render that enables
  // the box again, the focus goes back to it for the next message.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || sending) return;
    refocus.current = false;
    textRef.current?.focus();
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldError(null);
    const parsed = CreateMessage.safeParse({ text });
    if (!parsed.success) {
      setFieldError("Write a message.");
      textRef.current?.focus();
      return;
    }
    setSending(true);
    try {
      const message = await send(text);
      setText("");
      onSent(message);
    } catch (err) {
      setError(`Could not send the message: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSending(false);
      refocus.current = true;
    }
  };

  if (done) {
    if (!text.trim()) return null;
    return (
      <section className="card message-unsent" aria-labelledby={`${id}-unsent`}>
        <p id={`${id}-unsent`} className="card-meta">
          {doneText}
        </p>
        <p className="message-text">{text.trim()}</p>
      </section>
    );
  }

  return (
    <form className="card message-form" aria-label="Send a message" onSubmit={submit} noValidate>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">Send a message</legend>
        <div className="field">
          <label htmlFor={`${id}-text`}>Message</label>
          <textarea
            ref={textRef}
            id={`${id}-text`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Write to the agent"
            rows={3}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={
              [unstarted ? `${id}-unstarted` : null, fieldError ? `${id}-text-error` : null].filter(Boolean).join(" ") ||
              undefined
            }
          />
          {unstarted && (
            <span id={`${id}-unstarted`} className="card-meta">
              {unstartedText}
            </span>
          )}
          {fieldError && (
            <span id={`${id}-text-error`} className="field-error">
              {fieldError}
            </span>
          )}
        </div>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </form>
  );
}
