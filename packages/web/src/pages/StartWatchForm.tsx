import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, ApiTimeoutError, CreateWatch, type InProgressWatch, type StartedWatch } from "@watchtower/contract";
import { useClient } from "../client.tsx";

// The parent holds the prompt, "sending" and the error of the API, so that they can outlive the form.
type Props = {
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  onSendingChange: (sending: boolean) => void;
  error: string | null;
  onErrorChange: (error: string | null) => void;
  onStarted: (started: StartedWatch) => void;
};

type Errors = { prompt?: string; issue?: string };

// A start that the API does not answer in this time stops, so that "Starting…" does not stay until a reload.
export const START_TIMEOUT_MS = 30_000;

// A watch whose latest run is a chat run is a chat (ADR 0011). A chat takes only chat runs.
export const isChatWatch = (watch: InProgressWatch) => watch.latestRun?.kind === "chat";

// Starts a chat without an issue key, and a watch with a scoping run with one. The issue key is optional,
// under "Advanced ›".
export function StartWatchForm({ prompt, onPromptChange, sending, onSendingChange, error, onErrorChange, onStarted }: Props) {
  const client = useClient();
  const id = useId();
  const [key, setKey] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  // A closed "Advanced ›" sends no issue key.
  const issueKey = advanced ? key.trim().toUpperCase() : "";
  const chat = issueKey === "";

  // Moves focus to the first invalid field, so that a screen reader reads its error.
  useEffect(() => {
    if (errors.prompt) promptRef.current?.focus();
    else if (errors.issue) keyRef.current?.focus();
  }, [errors]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = CreateWatch.safeParse({ prompt, issue: issueKey || null });
    onErrorChange(null);
    if (!parsed.success) {
      const found = fieldErrors(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      setErrors(found);
      return;
    }
    setErrors({});
    // A chat is in Chats, apart from Watches in the nav.
    const place = parsed.data.issue ? "Watches" : "Chats";
    onSendingChange(true);
    try {
      const started = await client.watches.create(
        { prompt: parsed.data.prompt, issue: parsed.data.issue },
        { timeoutMs: START_TIMEOUT_MS },
      );
      onPromptChange("");
      setKey("");
      onStarted(started);
    } catch (err) {
      const found = err instanceof ApiRequestError && err.status === 400 ? fieldErrors(err.body?.issues ?? []) : {};
      if (found.prompt || found.issue) setErrors(found);
      else if (err instanceof ApiTimeoutError)
        onErrorChange(`${err.message}. The API can still have started the watch: look in ${place} before you start it again.`);
      else onErrorChange(err instanceof Error ? err.message : String(err));
    } finally {
      onSendingChange(false);
    }
  };

  return (
    <form className="card run-form" aria-label="Start a watch" onSubmit={submit} noValidate>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">Start a watch</legend>
        <div className="field">
          <label htmlFor={`${id}-prompt`}>Prompt</label>
          <textarea
            ref={promptRef}
            id={`${id}-prompt`}
            value={prompt}
            onChange={(e) => onPromptChange(e.target.value)}
            placeholder="What should the agent look into?"
            rows={3}
            aria-invalid={errors.prompt ? true : undefined}
            aria-describedby={errors.prompt ? `${id}-prompt-error` : undefined}
          />
          {errors.prompt && (
            <span id={`${id}-prompt-error`} className="field-error">
              {errors.prompt}
            </span>
          )}
        </div>
        <button
          type="button"
          className="link-button"
          aria-expanded={advanced}
          aria-controls={`${id}-advanced`}
          onClick={() => setAdvanced((open) => !open)}
        >
          Advanced ›
        </button>
        <div id={`${id}-advanced`} hidden={!advanced}>
          <div className="field">
            <label htmlFor={`${id}-key`}>Issue key</label>
            <input
              ref={keyRef}
              id={`${id}-key`}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="WT-12"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={errors.issue ? true : undefined}
              aria-describedby={errors.issue ? `${id}-key-error` : undefined}
            />
            {errors.issue && (
              <span id={`${id}-key-error`} className="field-error">
                {errors.issue}
              </span>
            )}
          </div>
        </div>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          Could not start the watch: {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending}>
          {sending ? "Starting…" : chat ? "Start chat" : "Start watch"}
        </button>
      </div>
    </form>
  );
}

function fieldErrors(issues: { path: string; message: string }[]): Errors {
  const errors: Errors = {};
  for (const i of issues) {
    if (i.path === "prompt") errors.prompt ??= i.message;
    if (i.path === "issue") errors.issue ??= i.message;
  }
  return errors;
}
