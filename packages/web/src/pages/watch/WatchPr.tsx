import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { SetWatchPr } from "@watchtower/contract";

// The Set PR or Change PR button that opens an inline form for the PR of the watch. The form checks the URL
// with the schema of the API before it sends, and shows the error of the API as it is.
export function WatchPr({ prUrl, onSet }: { prUrl: string | null; onSet: (url: string) => Promise<void> }) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // After Save or Cancel, the form goes away. The Set PR or Change PR button gets the focus again.
  const focusButton = useRef(false);
  // The disabled field drops the focus while the PR goes out. After a failed save, the focus goes back to
  // the field when it is enabled again, for a retry.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || sending) return;
    refocus.current = false;
    input.current?.focus();
  });

  const close = () => {
    focusButton.current = true;
    setEditing(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = SetWatchPr.safeParse({ prUrl: value.trim() });
    if (!parsed.success) {
      setInvalid(parsed.error.issues[0]?.message ?? "not a GitHub pull request URL");
      input.current?.focus();
      return;
    }
    setInvalid(null);
    setSending(true);
    try {
      await onSet(parsed.data.prUrl);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      refocus.current = true;
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape" || sending) return;
    event.preventDefault();
    close();
  };

  const button = !editing && (
    <button
      type="button"
      className="secondary"
      onClick={() => {
        setValue(prUrl ?? "");
        setInvalid(null);
        setError(null);
        setEditing(true);
      }}
      ref={(el) => {
        if (el && focusButton.current) {
          focusButton.current = false;
          el.focus();
        }
      }}
    >
      {prUrl ? "Change PR" : "Set PR"}
    </button>
  );

  return (
    <>
      {/* A block, so the grid of the panel does not stretch the button. */}
      {button && <div>{button}</div>}
      {editing && (
        <form className="pr-form" aria-label="Set the PR" onSubmit={submit} onKeyDown={onKeyDown} noValidate>
          <div className="field">
            <label htmlFor={`${id}-pr`}>Pull request URL</label>
            <input
              ref={input}
              id={`${id}-pr`}
              // A text field with the URL keyboard: the value keeps the spaces of a paste, and the trim drops them.
              type="text"
              inputMode="url"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="https://github.com/owner/repo/pull/12"
              autoComplete="off"
              spellCheck={false}
              disabled={sending}
              aria-invalid={invalid ? true : undefined}
              aria-describedby={invalid ? `${id}-pr-error` : undefined}
              autoFocus
            />
            {invalid && (
              <span id={`${id}-pr-error`} className="field-error">
                {invalid}
              </span>
            )}
          </div>
          {error && (
            <p className="state-error" role="alert">
              Could not set the PR: {error}
            </p>
          )}
          <div className="actions">
            <button type="button" className="secondary" disabled={sending} onClick={close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={sending}>
              {sending ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
