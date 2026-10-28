import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { ApiRequestError, ApiTimeoutError, CreateWatch, type InProgressWatch, type StartedWatch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

// The parent holds the prompt, "sending" and the error of the API, so that they can outlive the form.
type Props = {
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  onSendingChange: (sending: boolean) => void;
  error: string | null;
  onErrorChange: (error: string | null) => void;
  // True after the API refused a second chat. The error then links to the open chat.
  chatConflict: boolean;
  onChatConflictChange: (chatConflict: boolean) => void;
  onStarted: (started: StartedWatch) => void;
  // A click on a link to the open chat. The popup and the mobile menu close.
  onLinkClick?: () => void;
};

type Errors = { prompt?: string; issue?: string };

// A start that the API does not answer in this time stops, so that "Starting…" does not stay until a reload.
export const START_TIMEOUT_MS = 30_000;

// A watch whose latest run is a chat run is a chat (ADR 0011). A chat takes only chat runs.
export const isChatWatch = (watch: InProgressWatch) => watch.latestRun?.kind === "chat";

// Starts a chat without an issue key, and a watch with a scoping run with one. The issue key is optional,
// under "Advanced ›". One chat at a time is open, so the form links to the open chat.
export function StartWatchForm({
  prompt,
  onPromptChange,
  sending,
  onSendingChange,
  error,
  onErrorChange,
  chatConflict,
  onChatConflictChange,
  onStarted,
  onLinkClick,
}: Props) {
  const client = useClient();
  const id = useId();
  const [key, setKey] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  // The open chat, or null. The form loads again on a change, as the pages do, so the link goes away when the
  // chat is marked done. A failed first load shows no link: the API still refuses a second chat.
  const watches = useLive(() => client.inProgress.list(), topicsOf("inProgress"));
  const openChat = watches.data?.find(isChatWatch) ?? null;
  const latestList = useRef(watches.data);
  latestList.current = watches.data;
  // The list when the API refused a second chat. A newer list without an open chat clears the error, as the
  // chat is done. A form that opens again has no list of the refusal, so its first list can clear the error.
  const conflictList = useRef<InProgressWatch[] | undefined>(undefined);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  // A closed "Advanced ›" sends no issue key.
  const issueKey = advanced ? key.trim().toUpperCase() : "";
  const chat = issueKey === "";

  useEffect(() => {
    if (!chatConflict || watches.data === undefined || watches.data === conflictList.current || openChat) return;
    onChatConflictChange(false);
    onErrorChange(null);
  }, [chatConflict, watches.data, openChat, onChatConflictChange, onErrorChange]);

  // Moves focus to the first invalid field, so that a screen reader reads its error.
  useEffect(() => {
    if (errors.prompt) promptRef.current?.focus();
    else if (errors.issue) keyRef.current?.focus();
  }, [errors]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = CreateWatch.safeParse({ prompt, issue: issueKey || null });
    onErrorChange(null);
    onChatConflictChange(false);
    if (!parsed.success) {
      const found = fieldErrors(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      setErrors(found);
      return;
    }
    setErrors({});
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
      else if (chat && err instanceof ApiRequestError && err.status === 409) {
        conflictList.current = latestList.current;
        // An empty change drops the loads that started before the refusal. The chat can be newer than them.
        // The change gets the list of a load that ended but did not render yet.
        watches.update((list) => (conflictList.current = list));
        onChatConflictChange(true);
        // The chat can be newer than the last load.
        void client.inProgress.list().then(
          (list) => watches.update(() => list),
          () => {},
        );
        onErrorChange(err.message);
      } else if (err instanceof ApiTimeoutError)
        onErrorChange(`${err.message}. The API can still have started the watch: look in Watches before you start it again.`);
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
          {chatConflict && openChat && (
            <>
              {" "}
              <Link to={chatPath(openChat)} onClick={onLinkClick}>
                Open the chat
              </Link>
            </>
          )}
        </p>
      )}
      {openChat && !chatConflict && (
        <p className="form-hint">
          A chat is open:{" "}
          <Link to={chatPath(openChat)} onClick={onLinkClick}>
            {openChat.prompt.trim() || openChat.issue || "Open the chat"}
          </Link>
          . Mark it done to start a new chat.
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

const chatPath = (watch: InProgressWatch) => `/watches/${encodeURIComponent(watch.id)}`;

function fieldErrors(issues: { path: string; message: string }[]): Errors {
  const errors: Errors = {};
  for (const i of issues) {
    if (i.path === "prompt") errors.prompt ??= i.message;
    if (i.path === "issue") errors.issue ??= i.message;
  }
  return errors;
}
