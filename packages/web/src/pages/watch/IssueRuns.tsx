import { useId, useState, type FormEvent } from "react";
import { DEV_STATUSES, type StartKind, type Run, type Watch, type WatchWithRuns } from "@watchtower/contract";
import { useClient } from "../../client.tsx";
import { isActive } from "./runs.ts";

// The runs that work on the issue of the watch. A handoff, a merge or an answer run works on the PR of the watch.
// A branch with no open PR, or with an open PR that is not the PR of the watch, fails the run, and the run
// row shows why.
const ISSUE_RUNS = [
  // handoff: the steps of the shape that the runner picks, on the PR (ADR 0009, ADR 0031).
  { kind: "handoff", label: "Hand off", noun: "the handoff" },
  // merge: merges main into the branch of the PR, and pushes it (ADR 0013).
  { kind: "merge", label: "Merge main", noun: "the merge" },
  // answer: /answer-pr on the PR. It saves the draft replies to the review threads, and pushes nothing (ADR 0025).
  { kind: "answer", label: "Answer review", noun: "the answer" },
] as const satisfies readonly { kind: StartKind; label: string; noun: string }[];

// The write that IssueRuns has in flight: the start of a run of a kind, or the Full handoff box.
type Sending = StartKind | "full-handoff" | null;

// IssueRuns keeps one sending state for the run starts and the Full handoff box. While one write is in flight,
// the run buttons, the dev run form and the box are disabled. So a run does not start before the flag that
// it reads is set. The box keeps its focus during its own write: it is aria-disabled then, not disabled.
export function IssueRuns({
  watch,
  onStarted,
  onChange,
  onFullHandoffSending,
}: {
  watch: WatchWithRuns;
  onStarted: (run: Run) => void;
  onChange: (watch: Watch) => void;
  onFullHandoffSending: (sending: boolean) => void;
}) {
  const client = useClient();
  const id = useId();
  const [sending, setSendingState] = useState<Sending>(null);
  const setSending = (next: Sending) => {
    setSendingState(next);
    onFullHandoffSending(next === "full-handoff");
  };
  const [error, setError] = useState<{ noun: string; message: string } | null>(null);
  // An ops or a check watch has no issue, and takes no other run (ADR 0017, ADR 0024).
  if (!watch.issue || watch.doneAt) return null;
  const running = watch.runs.some(isActive);

  const start = async (kind: StartKind, noun: string) => {
    setSending(kind);
    setError(null);
    try {
      onStarted(await client.runs.create({ watchId: watch.id, kind }));
    } catch (err) {
      setError({ noun, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(null);
    }
  };

  return (
    <>
      {!running && DEV_STATUSES.includes(watch.issueStatus ?? "") && (
        <StartDevRun watchId={watch.id} sending={sending} onSending={setSending} onStarted={onStarted} />
      )}
      <div className="watch-end">
        {running && (
          <span id={`${id}-run`} className="visually-hidden">
            A run of the watch is queued, running, waiting or interrupted.
          </span>
        )}
        {ISSUE_RUNS.map(({ kind, label, noun }) => (
          <button
            key={kind}
            type="button"
            className="secondary"
            disabled={sending !== null || running}
            aria-describedby={running ? `${id}-run` : undefined}
            onClick={() => start(kind, noun)}
          >
            {sending === kind ? "Starting…" : label}
          </button>
        ))}
        <FullHandoff watch={watch} sending={sending} onSending={setSending} onChange={onChange} />
        {error && (
          <p className="state-error" role="alert">
            Could not start {error.noun}: {error.message}
          </p>
        )}
      </div>
    </>
  );
}

// The fullHandoff flag of the watch (ADR 0031): each next handoff run gets shots and full, with no Jev call. A change
// does not touch a run that has its shape.
function FullHandoff({
  watch,
  sending,
  onSending,
  onChange,
}: {
  watch: Watch;
  sending: Sending;
  onSending: (sending: Sending) => void;
  onChange: (watch: Watch) => void;
}) {
  const client = useClient();
  const id = useId();
  const [error, setError] = useState<string | null>(null);

  const set = async (fullHandoff: boolean) => {
    onSending("full-handoff");
    setError(null);
    try {
      onChange(await client.watches.setFullHandoff(watch.id, { fullHandoff }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      onSending(null);
    }
  };

  return (
    <>
      <label className="full-handoff">
        <input
          type="checkbox"
          checked={watch.fullHandoff}
          disabled={sending !== null && sending !== "full-handoff"}
          aria-disabled={sending !== null || undefined}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            if (sending === null) void set(e.target.checked);
          }}
        />
        Full handoff
      </label>
      <p id={`${id}-hint`} className="full-handoff-hint">
        Each next handoff run gets the full proof and the full review, with no Jev call.
      </p>
      {error && (
        <p className="state-error" role="alert">
          Could not set Full handoff: {error}
        </p>
      )}
    </>
  );
}

// A dev run on the issue, after the scoping run or a failed dev run: the issue is in DEV_STATUSES
// and no run of the watch is active. The message is optional: it is the first user message of the run. The
// new run hides the form. IssueRuns keeps the sending state, so a start of any run or a write of the Full handoff
// box disables the form and the run buttons.
function StartDevRun({
  watchId,
  sending,
  onSending,
  onStarted,
}: {
  watchId: string;
  sending: Sending;
  onSending: (sending: Sending) => void;
  onStarted: (run: Run) => void;
}) {
  const client = useClient();
  const id = useId();
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    onSending("dev");
    setError(null);
    try {
      onStarted(await client.watches.startRun(watchId, { kind: "dev", prompt }));
      // The form goes from the page with its button, so the heading of the issue gets the focus.
      document.getElementById("page-title")?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      onSending(null);
    }
  };

  return (
    <form className="start-dev" aria-label="Start dev run" onSubmit={submit}>
      <fieldset className="watch-fields" disabled={sending !== null}>
        <legend className="visually-hidden">Start dev run</legend>
        <div className="field">
          <label htmlFor={`${id}-prompt`}>Message (optional)</label>
          <textarea id={`${id}-prompt`} rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          Could not start the dev run: {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending !== null}>
          {sending === "dev" ? "Starting…" : "Start dev run"}
        </button>
      </div>
    </form>
  );
}
