import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, CreateChat, CreateWatch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { MAIN_TEAM, pickerTeams, useRunners, useTeams } from "../runners.tsx";
import { unknownStartText } from "./startError.ts";
import { chatPath, watchPath } from "../owner.ts";

// The parent holds the prompt, "sending" and the error of the API, so that they can outlive the form. The error is the full
// text of the alert.
type Props = {
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  onSendingChange: (sending: boolean) => void;
  error: string | null;
  onErrorChange: (error: string | null) => void;
  // Gets the path of the page of the started chat or watch.
  onStarted: (path: string) => void;
};

type Errors = { prompt?: string; issue?: string };

// A start that the API does not answer in this time stops, so that "Starting…" does not stay until a reload.
export const START_TIMEOUT_MS = 30_000;

// Starts a chat without an issue key (POST /chats, ADR 0038), and a watch with a scoping run with one. The issue key is optional,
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
    const parsed = chat
      ? CreateChat.safeParse({ prompt, ...(picker && { team: picked }) })
      : CreateWatch.safeParse({ prompt, issue: issueKey });
    onErrorChange(null);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
      // CreateChat says only that the prompt is too short.
      setErrors(fieldErrors(issues.map((i) => (chat && i.path === "prompt" ? { ...i, message: "write a prompt, or give an issue key" } : i))));
      return;
    }
    setErrors({});
    // A chat is in Chats, apart from Watches in the nav.
    const place = chat ? "Chats" : "Watches";
    onSendingChange(true);
    try {
      // The page of the new item, under its team.
      const item = chat
        ? (await client.chats.start({ prompt, ...(picker && { team: picked }) }, { timeoutMs: START_TIMEOUT_MS })).chat
        : (await client.watches.create({ prompt, issue: issueKey }, { timeoutMs: START_TIMEOUT_MS })).watch;
      const path = chat ? chatPath(item.id, item.team) : watchPath(item.id, item.team);
      onPromptChange("");
      setKey("");
      onStarted(path);
    } catch (err) {
      const found = err instanceof ApiRequestError && err.status === 400 ? fieldErrors(err.body?.issues ?? []) : {};
      if (found.prompt || found.issue) setErrors(found);
      else {
        const thing = chat ? "chat" : "watch";
        onErrorChange(unknownStartText(err, place, thing) ?? `Could not start the ${thing}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      onSendingChange(false);
    }
  };

  return (
    <form className="card run-form" aria-label="New chat" onSubmit={submit} noValidate>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">New chat</legend>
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
