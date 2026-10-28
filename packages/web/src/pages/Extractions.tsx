import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { DEV_CUTOFF, Team, type Extraction, type ExtractionAction, type ExtractionHint, type FileThen } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate } from "../time.ts";
import { topicsOf } from "../topics.ts";
import { useUnfiledExtractions, withChange } from "../unfiledExtractions.tsx";
import { useLive } from "../useLive.ts";

export const unfiledCount = (list: Extraction[]) => list.filter((e) => e.status === "unfiled").length;

// An extraction with the facts of its watch that the card needs.
type WatchedExtraction = { extraction: Extraction; fixable: boolean; open: boolean };

// The extractions of all the watches. The unfiled ones wait for the user: they go first. Then newest first.
// Each card links to its watch. The runs give the latest run of each watch, for "Fix here".
export function ExtractionsPage() {
  const client = useClient();
  const shared = useUnfiledExtractions();
  const state = useLive(async (): Promise<WatchedExtraction[]> => {
    const [extractions, watches, runs] = await Promise.all([client.extractions.list(), client.watches.list(), client.runs.list()]);
    const done = new Map(watches.map((w) => [w.id, w.doneAt !== null] as const));
    const merged = new Set(watches.filter((w) => w.prMergedAt).map((w) => w.id));
    // The runs are newest first, so the first run of a watch is its latest run.
    const latest = new Map<string, string | null>();
    for (const r of runs) if (!latest.has(r.watchId)) latest.set(r.watchId, r.worktree);
    return toWatched(extractions, done, latest, merged);
  }, topicsOf("allExtractions", "watches", "runs"));
  const changed = (extraction: Extraction) => {
    state.update((list) => list.map((w) => (w.extraction.id === extraction.id ? { ...w, extraction } : w)));
    shared.update((list) => withChange(list, extraction));
  };
  return (
    <PageBody title="Extractions" state={state} empty="No extractions yet.">
      {(list) => (
        <ol className="stack" aria-label="Extractions">
          {list.map(({ extraction, fixable, open }) => (
            <li key={extraction.id}>
              <ExtractionCard
                extraction={extraction}
                fixable={fixable}
                open={open}
                onChange={changed}
                links={<Link to={`/watches/${encodeURIComponent(extraction.watchId)}`}>Open the watch</Link>}
              />
            </li>
          ))}
        </ol>
      )}
    </PageBody>
  );
}

// done: true for a done watch. latest: the worktree of the latest run of each watch. merged: the watches whose PR
// merged, with no Fix here (ADR 0016). The list keeps its order on a change: a filed card stays where it is until
// the next load.
export function toWatched(
  extractions: Extraction[],
  done: Map<string, boolean>,
  latest: Map<string, string | null>,
  merged: Set<string>,
): WatchedExtraction[] {
  return extractions
    .map((extraction) => {
      // A watch that is not in the list has not loaded: it gets no action that needs an open watch.
      const open = done.get(extraction.watchId) === false;
      return { extraction, open, fixable: open && !merged.has(extraction.watchId) && Boolean(latest.get(extraction.watchId)) };
    })
    .toSorted(
      (a, b) =>
        Number(b.extraction.status === "unfiled") - Number(a.extraction.status === "unfiled") ||
        b.extraction.createdAt.localeCompare(a.extraction.createdAt),
    );
}

type ListProps = {
  extractions: Extraction[];
  // True when the latest run of the watch has a worktree: an unfiled extraction then also has "Fix here".
  fixable: boolean;
  // True when the watch has loaded and is not done: a fixing extraction then has "Back to unfiled".
  open: boolean;
  onChange: (extraction: Extraction) => void;
};

// The extractions of a watch, oldest first. Unfiled: File, Scope, Dev, Drop, and Fix here when fixable. No
// action while the runner files it. A failed filing shows the error with the actions. Filed: its issue, and a
// link to the watch that Scope or Dev started. Fixing in an open watch: "Back to unfiled". Fixed: the short
// sha. Dropped in an open watch: "File". Jev decided it: "Jev" and the probability. The merge filed it: "Watch Tower".
export function ExtractionList({ extractions, fixable, open, onChange }: ListProps) {
  if (extractions.length === 0) return <p className="state">No extractions yet.</p>;
  return (
    <ol className="stack" aria-label="Extractions">
      {extractions.map((e) => (
        <li key={e.id}>
          <ExtractionCard extraction={e} fixable={fixable} open={open} onChange={onChange} />
        </li>
      ))}
    </ol>
  );
}

type CardProps = {
  extraction: Extraction;
  fixable: boolean;
  open: boolean;
  onChange: (extraction: Extraction) => void;
  // Links under the card, for example to the watch of the extraction.
  links?: ReactNode;
};

// The button that opens the file form, and so the start after the filing.
type FileAction = "file" | FileThen;
const FILE_ACTIONS: { action: FileAction; label: string }[] = [
  { action: "scope", label: "Scope" },
  { action: "dev", label: "Dev" },
  { action: "file", label: "File" },
];

// For example "94%", as the sighting hint shows its probability: it rounds down to a whole percent, after a round
// to six decimals that removes the float error. An action that is not the answer never shows the cutoff.
export const percentText = (hint: ExtractionHint, action: ExtractionAction) => {
  const shown = Math.floor(Math.round(hint.probabilities[action] * 1e6) / 1e4);
  return `${action === hint.answer ? shown : Math.min(shown, Math.round(DEV_CUTOFF * 100) - 1)}%`;
};

// The probability that Jev gives the action, next to its label.
function HintPercent({ hint, action }: { hint: ExtractionHint | null; action: ExtractionAction }) {
  if (!hint) return null;
  return (
    <span className="hint-percent">
      <span className="visually-hidden">, Jev hint </span>
      {percentText(hint, action)}
    </span>
  );
}

// "Jev" and the probability that Jev gave the action that the API took on its answer.
function DecidedByJev({ hint }: { hint: ExtractionHint | null }) {
  return (
    <span className="decided-by">
      <span className="visually-hidden">Decided by </span>Jev
      {hint?.answer && <HintPercent hint={hint} action={hint.answer} />}
    </span>
  );
}

// "Watch Tower": the merge of the PR of the watch filed the extraction (ADR 0016).
function DecidedByWatchTower() {
  return (
    <span className="decided-by">
      <span className="visually-hidden">Decided by </span>Watch Tower
    </span>
  );
}

function ExtractionCard({ extraction: e, fixable, open, onChange, links }: CardProps) {
  const client = useClient();
  const id = useId();
  // The action whose form is open. Null when no form is open.
  const [editing, setEditing] = useState<FileAction | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The new state after File, Drop, Fix here or Back to unfiled. The status element announces it.
  const [announcement, setAnnouncement] = useState("");
  // After File, Drop, Fix here or Back to unfiled, the button goes away. The heading gets the focus.
  const heading = useRef<HTMLHeadingElement>(null);
  // After Cancel, the form goes away. The button that opened it gets the focus again.
  const focusFile = useRef<FileAction | null>(null);
  // The status of the card when the form opened: unfiled, or dropped for File that undoes the drop.
  const openedOn = useRef<string | null>(null);

  const send = async (action: () => Promise<Extraction>) => {
    setSending(true);
    setError(null);
    try {
      const changed = await action();
      onChange(changed);
      setEditing(null);
      setAnnouncement(`The extraction is ${changed.filing ? "filing" : changed.status}.`);
      heading.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const status = e.filing ? "filing" : e.status;
  // The action that the Jev hint names is the primary one. Without an answer, File is. Fix here is an answer
  // only when the card has it.
  const answer = e.hint?.answer === "fix" && !fixable ? null : (e.hint?.answer ?? null);
  const primary: ExtractionAction = answer ?? "file";
  const kind = (action: ExtractionAction) => (action === primary ? "primary" : "secondary");
  const fileable = e.status === "unfiled" && !e.filing;
  // File on a dropped extraction undoes the drop. The api files only in a watch that is not done.
  const refileable = e.status === "dropped" && open;
  const canFile = fileable || refileable;
  const openForm = (action: FileAction) => {
    openedOn.current = status;
    setEditing(action);
  };
  // A load can show that Jev, the merge filing or another tab changed the status of the extraction, or that the
  // watch is done. Then the form closes, the status element announces the new state, and the heading gets the
  // focus. While this tab sends, send does these steps.
  const decidedBy = e.decidedBy;
  useEffect(() => {
    if (!editing || sending || (canFile && status === openedOn.current)) return;
    setEditing(null);
    if (status === openedOn.current) {
      // The status did not change: the watch is done, and the api files no dropped extraction in a done watch.
      setAnnouncement("The watch is done.");
    } else {
      const by = decidedBy === "jev" ? "by Jev" : decidedBy === "watchtower" ? "by Watch Tower" : "in another tab";
      setAnnouncement(`The extraction is ${status} ${by}.`);
    }
    heading.current?.focus();
  }, [editing, canFile, sending, status, decidedBy]);
  // A load can show that the runner stopped the filing. The status element announces the error.
  const wasFiling = useRef(e.filing);
  useEffect(() => {
    if (wasFiling.current && fileable && e.error) setAnnouncement(`The filing failed: ${e.error}`);
    wasFiling.current = e.filing;
  }, [e.filing, e.error, fileable]);
  return (
    <article className="card" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${status}`}>{status}</span>
        <span>{e.team}</span>
        {e.decidedBy === "jev" && <DecidedByJev hint={e.hint} />}
        {e.decidedBy === "watchtower" && <DecidedByWatchTower />}
        {e.issue && <IssueLink issue={e.issue} withTitle cardTitle={e.title} />}
        {e.status === "filed" && e.startedWatchId && (
          <Link to={`/watches/${encodeURIComponent(e.startedWatchId)}`}>Open the watch of {e.issue}</Link>
        )}
        {e.status === "fixed" && e.sha && <code title={e.sha}>{e.sha.slice(0, 7)}</code>}
        <time dateTime={e.createdAt}>{formatDate(e.createdAt)}</time>
      </p>
      <h2 id={`${id}-title`} ref={heading} className="card-title" tabIndex={-1}>
        {e.title}
      </h2>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {editing && canFile ? (
        <FileForm
          extraction={e}
          action={editing}
          sending={sending}
          onCancel={() => {
            focusFile.current = editing;
            setEditing(null);
          }}
          onSubmit={(input) =>
            send(() => client.extractions.file(e.id, editing === "file" ? input : { ...input, then: editing }))
          }
        />
      ) : (
        <>
          {e.body && <p className="message-text">{e.body}</p>}
          {fileable && e.error && <p className="state-error">The runner could not file it: {e.error}</p>}
          {fileable && (
            <div className="actions extraction-actions">
              <button type="button" className={kind("drop")} disabled={sending} onClick={() => send(() => client.extractions.drop(e.id))}>
                Drop
                <HintPercent hint={e.hint} action="drop" />
              </button>
              {fixable && (
                <button
                  type="button"
                  className={kind("fix")}
                  disabled={sending}
                  onClick={() => send(() => client.extractions.fixHere(e.id))}
                >
                  Fix here
                  <HintPercent hint={e.hint} action="fix" />
                </button>
              )}
              {FILE_ACTIONS.map(({ action, label }) => (
                <button
                  key={action}
                  type="button"
                  className={kind(action)}
                  disabled={sending}
                  onClick={() => openForm(action)}
                  ref={(button) => {
                    if (button && focusFile.current === action) {
                      focusFile.current = null;
                      button.focus();
                    }
                  }}
                >
                  {label}
                  <HintPercent hint={e.hint} action={action} />
                </button>
              ))}
            </div>
          )}
          {refileable && (
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={sending}
                onClick={() => openForm("file")}
                ref={(button) => {
                  if (button && focusFile.current === "file") {
                    focusFile.current = null;
                    button.focus();
                  }
                }}
              >
                File
              </button>
            </div>
          )}
          {e.status === "fixing" && open && (
            <div className="actions">
              <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.extractions.unfix(e.id))}>
                Back to unfiled
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not change the extraction: {error}
        </p>
      )}
      {links && <p className="run-links">{links}</p>}
    </article>
  );
}

type FormProps = {
  extraction: Extraction;
  action: FileAction;
  sending: boolean;
  onCancel: () => void;
  onSubmit: (input: { title: string; body: string; team: Team }) => void;
};

// The label of the submit button for each action.
const SUBMIT: Record<FileAction, string> = { file: "File to Linear", scope: "File and scope", dev: "File and dev" };

// The user can change the title, the body and the team before the runner files the extraction. Scope and
// Dev use the same form.
function FileForm({ extraction, action, sending, onCancel, onSubmit }: FormProps) {
  const id = useId();
  const [title, setTitle] = useState(extraction.title);
  const [body, setBody] = useState(extraction.body);
  const [team, setTeam] = useState<Team>(extraction.team);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    onSubmit({ title: title.trim(), body, team });
  };

  return (
    <form onSubmit={submit}>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">File to Linear</legend>
        <div className="field">
          <label htmlFor={`${id}-title`}>Title</label>
          <input id={`${id}-title`} value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </div>
        <div className="field">
          <label htmlFor={`${id}-body`}>Body</label>
          <textarea id={`${id}-body`} value={body} rows={4} onChange={(e) => setBody(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-team`}>Team</label>
          <select id={`${id}-team`} value={team} onChange={(e) => setTeam(Team.parse(e.target.value))}>
            {Team.options.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </fieldset>
      <div className="actions">
        <button type="button" className="secondary" disabled={sending} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={sending || !title.trim()}>
          {sending ? "Filing…" : SUBMIT[action]}
        </button>
      </div>
    </form>
  );
}
