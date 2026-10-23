import { useId, useState, type FormEvent } from "react";
import { IssueKey, type Run, type RunKind, type RunMode } from "@watchtower/contract";
import { useClient } from "../client.tsx";

type Props = { onStarted: (run: Run) => void };

export function StartRunForm({ onStarted }: Props) {
  const client = useClient();
  const id = useId();
  const [key, setKey] = useState("");
  const [kind, setKind] = useState<RunKind | "">("");
  const [mode, setMode] = useState<RunMode | "">("");
  const [keyError, setKeyError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const issue = key.trim().toUpperCase();
    const parsed = IssueKey.safeParse(issue);
    setError(null);
    if (!parsed.success) {
      setKeyError(parsed.error.issues[0]?.message ?? "Not a Linear issue key");
      return;
    }
    setKeyError(null);
    setSending(true);
    try {
      const run = await client.runs.create({ issue, kind: kind || null, mode: mode || null });
      setKey("");
      onStarted(run);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <form className="card run-form" aria-label="Start a run" onSubmit={submit} noValidate>
      <fieldset className="run-fields" disabled={sending}>
        <legend className="visually-hidden">Start a run</legend>
        <div className="field">
          <label htmlFor={`${id}-key`}>Issue key</label>
          <input
            id={`${id}-key`}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="WT-12"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={keyError ? true : undefined}
            aria-describedby={keyError ? `${id}-key-error` : undefined}
          />
          {keyError && (
            <span id={`${id}-key-error`} className="field-error">
              {keyError}
            </span>
          )}
        </div>
        <label className="field">
          <span>Kind</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as RunKind | "")}>
            <option value="">From status</option>
            <option value="scoping">Scoping</option>
            <option value="implementation">Implementation</option>
          </select>
        </label>
        <label className="field">
          <span>Mode</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as RunMode | "")}>
            <option value="">From kind</option>
            <option value="autonomous">Autonomous</option>
            <option value="interactive">Interactive</option>
          </select>
        </label>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          Could not start the run: {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending}>
          {sending ? "Starting…" : "Start run"}
        </button>
      </div>
    </form>
  );
}
