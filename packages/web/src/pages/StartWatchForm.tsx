import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, ApiTimeoutError, CreateWatch, type InProgressWatch, type StartedWatch, UnreadableBodyError } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { MAIN_TEAM, pickerTeams, useRunners, useTeams } from "../runners.tsx";

// The parent holds the prompt, "sending" and the error of the API, so that they can outlive the form. The error is the full
// text of the alert.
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
// under "Advanced ›". A chat gets the team that the user picks, WT by default, when the api has two teams or more
// (ADR 0033). The key of an issue gives the team of its watch, so a watch with a key has no picker.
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
  const teams = useTeams();
  const [team, setTeam] = useState(MAIN_TEAM);
  const picker = chat && teams.length > 1;
  // A picked team that left the list (its runner report is gone) goes back to WT.
  const picked = teams.includes(team) ? team : MAIN_TEAM;
  // After a failed first load of the runners, the form knows only WT, so it has no picker. It tells why.
  const { live } = useRunners();
  const noTeams = chat && !live.data && live.error !== undefined;

  // Moves focus to the first invalid field, so that a screen reader reads its error.
  useEffect(() => {
    if (errors.prompt) promptRef.current?.focus();
    else if (errors.issue) keyRef.current?.focus();
  }, [errors]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // With one team, the start sends no team: the api gives WT.
    const parsed = CreateWatch.safeParse({ prompt, issue: issueKey || null, ...(picker && { team: picked }) });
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
        { prompt: parsed.data.prompt, issue: parsed.data.issue, ...(parsed.data.team && { team: parsed.data.team }) },
        { timeoutMs: START_TIMEOUT_MS },
      );
      onPromptChange("");
      setKey("");
      onStarted(started);
    } catch (err) {
      const found = err instanceof ApiRequestError && err.status === 400 ? fieldErrors(err.body?.issues ?? []) : {};
      if (found.prompt || found.issue) setErrors(found);
      else if (err instanceof ApiTimeoutError)
        onErrorChange(`Could not start the watch: ${err.message}. The API can still have started the watch: look in ${place} before you start it again.`);
      // A 2xx is a start: only the body of the answer is not readable.
      else if (err instanceof UnreadableBodyError)
        onErrorChange(`The API answered ${err.status}: it started the watch. The page cannot read the body of the answer: look in ${place} for the watch.`);
      else onErrorChange(`Could not start the watch: ${err instanceof Error ? err.message : String(err)}`);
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
        {picker && (
          <div className="field">
            <label htmlFor={`${id}-team`}>Team</label>
            <select id={`${id}-team`} value={picked} onChange={(e) => setTeam(e.target.value)}>
              {pickerTeams(teams).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        )}
        {noTeams && (
          <p className="card-meta" role="status">
            Could not load the teams: the chat starts in WT.
          </p>
        )}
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
          {error}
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
