import { Heart, HeartCrack, HeartPulse, Play, Square, X } from "lucide-react";
import { type ReactNode, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  atPrLimit,
  type HandoffShape,
  isCanceled,
  type OpenPrs,
  prLimitReason,
  type Run,
  type ShapeReason,
} from "@watchtower/contract";
import { versionPath } from "../bundles.ts";
import { settingsVersionPath } from "../settings.ts";
import { useClient } from "../client.tsx";
import { CopySha, CopyValue } from "../components/CopyButton.tsx";
import { githubRepoUrl } from "../components/MergeVerdict.tsx";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { UsageLine } from "../components/UsageLine.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { floorPercent } from "../percent.ts";
import { formatDate, formatDuration, formatRelative } from "../time.ts";
import { Time } from "../components/Time.tsx";
import { useNow } from "../useLive.ts";
import { healthy } from "../stuck.ts";
import { useOpenPrs } from "../runners.tsx";
import { TeamContext, useTeam } from "../team.tsx";
import { watchPath } from "../owner.ts";

// The runner reports the stack of a worktree each 30 s (WT-158). After three missed reports, the web app does not
// trust the last one: the state of the stack is unknown.
export const STACK_REPORT_LIMIT_MS = 90_000;

// How long the copy button of the resume command says Copied.
const COPIED_MS = 1500;

type RunCardProps = {
  run: Run;
  // Gets the failed run after a stop or a cancel, and the forced run after Start now, so the page shows it before the
  // next load.
  onStopped?: (run: Run) => void;
  // The PR URL of the watch of the run. The range of a handoff run links to the compare view of its repo. A handoff run
  // opens no PR, so its own prUrl is always null.
  prUrl?: string | null;
  // The first run of the watch of the test PR of the release checks (holdsBranch): it shows as a run that holds the
  // branch, in a neutral color, not as failed.
  holdsBranch?: boolean;
};

// The error of an interrupted run is a reason, not a failure: the runner resumes the run. It shows muted. A run that the
// user canceled while it was queued shows as canceled, not failed, and its error shows muted too.
export function RunCard({ run, onStopped, prUrl = null, holdsBranch = false }: RunCardProps) {
  const kind = run.kind ?? "from status";
  const status = isCanceled(run) ? "canceled" : run.status;
  const lineId = useId();
  const errorLine = `${lineId}-error`;
  const timeLine = `${lineId}-time`;
  return (
    <article className="row" aria-label={`${run.issue ?? "No issue"} ${kind}`}>
      <p className="card-meta">
        <IssueLink issue={run.issue} withTitle />
        <span>{kind}</span>
        {holdsBranch ? <span className="badge">Holds the branch</span> : <span className={`badge badge-${status}`}>{status}</span>}
        <RunHeartbeat run={run} />
      </p>
      <RunIds run={run} />
      {!holdsBranch && <RunTime run={run} id={timeLine} />}
      <UsageLine usage={run.usage} label="Tokens" />
      <HandoffShapeLine run={run} prUrl={prUrl} />
      <HeldBy run={run} />
      <HeldByPaths run={run} />
      <WaitsForPrs run={run} />
      <WaitsForCheck run={run} />
      <RunStackLine run={run} />
      {run.error && (
        <p id={errorLine} className={run.status === "interrupted" || status === "canceled" || holdsBranch ? "run-reason" : "run-error"} tabIndex={-1}>
          {run.error}
        </p>
      )}
      <StopRun run={run} onStopped={onStopped} errorLine={errorLine} timeLine={timeLine} />
      <StartNow run={run} onStarted={onStopped} />
      <ResumeCommand run={run} />
    </article>
  );
}

// The values of the run that the user copies: the run ID (a UUID, shown as its first 8 characters), the branch, and the
// base SHA of a merge run. Then the bundle version that the last turn loaded (ADR 0034), with a link to it.
function RunIds({ run }: { run: Run }) {
  const team = useTeam();
  return (
    <p className="card-meta">
      <span>
        Run <CopyValue value={run.id} short={run.id.slice(0, 8)} label="Copy run ID" size={14} />
      </span>
      {run.branch && (
        <span>
          Branch <CopyValue value={run.branch} label="Copy branch" size={14} />
        </span>
      )}
      {run.baseSha && (
        <span>
          Base <CopySha sha={run.baseSha} label="Copy base SHA" size={14} />
        </span>
      )}
      {run.bundleVersion && (
        <span>
          Bundle{" "}
          <Link to={versionPath(team, run.bundleVersion.bundle, run.bundleVersion.number)}>
            {run.bundleVersion.bundle} v{run.bundleVersion.number}
          </Link>
        </span>
      )}
      {run.settingsVersion && (
        <span>
          Settings{" "}
          <Link to={settingsVersionPath(run.settingsVersion.team, run.settingsVersion.number)}>
            {run.settingsVersion.team} v{run.settingsVersion.number}
          </Link>
        </span>
      )}
    </p>
  );
}

// Why an axis of the shape took its value (ADR 0031). size names the limit that the shape recorded, and the code lines
// and the test lines when the shape has them: a shape from before WT-916 has none. review-path names the paths of the
// branch that matched the full review paths. hold-path is the rule 4 of a shape from before WT-845. merge is the skim
// review of a handoff run after a merge run whose range has only merges of the base (WT-1012): the range line of the
// shape names the commits.
const SHAPE_REASONS: Record<ShapeReason, (shape: HandoffShape) => string> = {
  jev: () => "Jev was sure",
  "jev-unsure": () => "Jev was not sure",
  "no-jev": () => "no Jev answer",
  "review-path": (shape) => `full review path${shape.reviewPaths?.length ? `: ${shape.reviewPaths.join(", ")}` : ""}`,
  "hold-path": () => "merge hold path",
  user: () => "Full handoff on the watch",
  size: ({ skimMaxLines, codeLines, testLines }) =>
    codeLines !== null && testLines !== null
      ? `small PR, ${codeLines} code lines (${testLines} test lines), at most ${skimMaxLines}`
      : `small PR, at most ${skimMaxLines} lines`,
  merge: () => "after a merge run",
};

// The shape of a handoff run (ADR 0031). Nothing for a run with no shape. prUrl is the PR URL of the watch.
export function HandoffShapeLine({ run, prUrl }: { run: Run; prUrl: string | null }) {
  const shape = run.handoffShape;
  if (!shape) return null;
  return (
    <p className="card-meta">
      <ShapeAxis
        name="Proof"
        value={shape.proof}
        reason={SHAPE_REASONS[shape.proofReason](shape)}
        unsure={shape.proofReason === "jev-unsure"}
        p={shape.pOutput}
        cheap="output proof"
        sureAt={shape.outputThreshold}
      />
      <ShapeAxis
        name="Review"
        value={shape.review}
        reason={SHAPE_REASONS[shape.reviewReason](shape)}
        unsure={shape.reviewReason === "jev-unsure"}
        p={shape.pLight}
        cheap="light review"
        sureAt={shape.lightThreshold}
      />
      {shape.model && <span>Jev model {shape.model}</span>}
      {shape.range && <ShapeRange range={shape.range} prUrl={prUrl} />}
    </p>
  );
}

// The range of a handoff run after a closed review round (ADR 0031): the review and the proof read only its commits.
// The short SHAs link to the compare view with two dots, the change from the first SHA to the second. The compare
// view also shows the commits of the base that a merge brings, so the count says "own commits": only the commits of
// the range.
function ShapeRange({ range, prUrl }: { range: NonNullable<HandoffShape["range"]>; prUrl: string | null }) {
  const repo = prUrl ? githubRepoUrl(prUrl) : null;
  const text = `${range.from.slice(0, 7)}..${range.to.slice(0, 7)}`;
  const count = range.commits.length;
  return (
    <span>
      Range {repo ? <a href={`${repo}/compare/${range.from}..${range.to}`} target="_blank" rel="noreferrer">{text}</a> : text}, {count}{" "}
      {count === 1 ? "own commit" : "own commits"}
    </span>
  );
}

function ShapeAxis({
  name,
  value,
  reason,
  unsure,
  p,
  cheap,
  sureAt,
}: {
  name: string;
  value: HandoffShape["proof"] | HandoffShape["review"];
  // The text of the reason of the axis, and whether the reason is jev-unsure.
  reason: string;
  unsure: boolean;
  p: number | null;
  cheap: string;
  // The threshold of the axis at the pick (ADR 0031, rule 3): Jev is sure of the cheap value at it or more. Null when
  // no Jev answer.
  sureAt: number | null;
}) {
  // floorPercent can round a value just under sureAt up to it: a jev-unsure axis under sureAt shows at most the largest
  // whole percent under sureAt, and not less than 0. The comparison uses the full value of sureAt. The 1e-9 removes
  // the float error of the multiplication, for example 0.07 * 100 = 7.000000000000001.
  const shown = p === null ? null : floorPercent(p);
  const percent =
    shown !== null && unsure && p !== null && sureAt !== null && p < sureAt
      ? Math.min(shown, Math.max(0, Math.ceil(sureAt * 100 - 1e-9) - 1))
      : shown;
  return (
    <span>
      {name} <strong>{value}</strong>, {reason}
      {percent !== null && `, ${percent}% that ${cheap} is enough`}
    </span>
  );
}

// The supervisor owns an ops run: no stop and no cancel. A running, waiting or interrupted run can stop. A queued run has
// no runner yet: it can be canceled (POST /runs/:id/cancel), and a claim that comes first gives the cancel a 409.
const endAction = (run: Run): "stop" | "cancel" | null =>
  run.kind === "ops"
    ? null
    : run.status === "running" || run.status === "waiting" || run.status === "interrupted"
      ? "stop"
      : run.status === "queued"
        ? "cancel"
        : null;

// The words of Stop and of Cancel. The button of a cancel is Cancel run and the dismiss button of its group is Keep, so
// that the name does not repeat the Cancel of a form on the same page.
const END_WORDS = {
  stop: {
    button: "Stop",
    title: "Stop the run",
    ask: "Stop this run? It ends failed and never resumes.",
    sending: "Stopping…",
    dismiss: "Cancel",
    failed: "Could not stop the run",
  },
  cancel: {
    button: "Cancel run",
    title: "Cancel the queued run",
    ask: "Cancel this queued run? It never starts.",
    sending: "Canceling…",
    dismiss: "Keep",
    failed: "Could not cancel the run",
  },
} as const;

// Stop of an active run and Cancel of a queued run. A stopped run fails with "Stopped by the user." and never resumes,
// and a canceled run fails with "Canceled by the user." and never starts, so the user confirms first. The API error,
// such as a 409, shows on the row. After a stop or a cancel, the focus goes to the error line of the run. A run with no
// error line gives the focus to its time line. The chat page gives the IDs of its Close button and its title.
// inline: Stop or Cancel is an icon button in the row of the agent status, and the confirm group opens in the same row.
export function StopRun({
  run,
  onStopped,
  errorLine,
  timeLine,
  inline = false,
}: {
  run: Run;
  onStopped?: (run: Run) => void;
  errorLine: string;
  timeLine: string;
  inline?: boolean;
}) {
  const client = useClient();
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The element that gets the focus after the next render: Confirm when the group opens, Stop when it
  // closes, and the error line of the run after a stop.
  const focusNext = useRef<"confirm" | "button" | "error" | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const stopArea = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    if (target === "confirm") confirmButton.current?.focus();
    // When the run cannot be stopped, no Stop button shows, and the error line gets the focus.
    if (target === "button" && stopButton.current) stopButton.current.focus();
    else if (target === "button" || target === "error")
      (document.getElementById(errorLine) ?? document.getElementById(timeLine))?.focus();
  });

  // When the run stops, starts or becomes active again, also by a load, the confirm group closes and the old error
  // goes. When the focus is on the button or in the group, it goes to the error line of a run that ended, and to the
  // new button of a run that can still end, for example to Stop when a claim starts a queued run.
  const action = endAction(run);
  const [wasAction, setWasAction] = useState(action);
  if (action !== wasAction) {
    if (stopArea.current?.contains(document.activeElement)) focusNext.current = action ? "button" : "error";
    setWasAction(action);
    setConfirming(false);
    setError(null);
  }

  if (!action) return null;
  const words = END_WORDS[action];

  const ask = () => {
    setError(null);
    setConfirming(true);
    focusNext.current = "confirm";
  };
  const cancel = () => {
    setConfirming(false);
    focusNext.current = "button";
  };
  // True when the row can move the focus after a stop. A browser moves the focus from the disabled Confirm
  // to the body. When the user moved the focus to another element while the stop was sent, the focus stays there.
  const canMoveFocus = () => {
    const focused = document.activeElement;
    return !focused || focused === document.body || !!stopArea.current?.contains(focused);
  };
  const stop = async () => {
    setSending(true);
    setError(null);
    try {
      const stopped = action === "stop" ? await client.runs.stop(run.id) : await client.runs.cancel(run.id);
      setConfirming(false);
      if (canMoveFocus()) focusNext.current = "error";
      onStopped?.(stopped);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConfirming(false);
      if (canMoveFocus()) focusNext.current = "button";
    } finally {
      setSending(false);
    }
  };

  return (
    <div ref={stopArea} className={inline ? "run-stop-inline" : "run-stop"}>
      {confirming ? (
        <div className="watch-confirm" role="group" aria-labelledby={`${id}-confirm`}>
          <p id={`${id}-confirm`}>{words.ask}</p>
          <button ref={confirmButton} type="button" className="primary" disabled={sending} onClick={stop}>
            {sending ? words.sending : "Confirm"}
          </button>
          <button type="button" className="secondary" disabled={sending} onClick={cancel}>
            {words.dismiss}
          </button>
        </div>
      ) : inline ? (
        <button ref={stopButton} type="button" className="icon-button" aria-label={words.button} title={words.title} onClick={ask}>
          {action === "stop" ? (
            /* Filled with the color of the button, so it follows hover and disabled. */
            <Square className="icon" size={14} fill="currentColor" aria-hidden="true" focusable="false" />
          ) : (
            <X className="icon" size={14} aria-hidden="true" focusable="false" />
          )}
        </button>
      ) : (
        <button ref={stopButton} type="button" className="secondary" onClick={ask}>
          {words.button}
        </button>
      )}
      {error && (
        <p className="state-error" role="alert">
          {words.failed}: {error}
        </p>
      )}
    </div>
  );
}

// Start now on a queued run that is not an ops run: the run gets forcedAt, and the runner gives it a free slot of
// max_runs, else the forced slot. A forced run shows the note with no button. The API error shows below the button.
// inline: Start now is an icon button in the row of the agent status, and its note is the tooltip.
export function StartNow({ run, onStarted, inline = false }: { run: Run; onStarted?: (run: Run) => void; inline?: boolean }) {
  const client = useClient();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The element that gets the focus after the next render: the note after a start, the button after an error.
  const focusNext = useRef<"note" | "button" | null>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const startArea = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    if (target === "button") {
      focusNext.current = null;
      startButton.current?.focus();
    } else if (run.forcedAt) {
      // The note shows when the page has the forced run.
      focusNext.current = null;
      document.getElementById(`${id}-forced`)?.focus();
    }
  });

  if (run.status !== "queued" || run.kind === "ops") return null;
  if (run.forcedAt) {
    return (
      <p id={`${id}-forced`} tabIndex={-1} className="run-held">
        Forced <Time at={run.forcedAt} />: the run takes a free slot or the one extra slot of the team. It waits while that slot is busy.
      </p>
    );
  }
  // True when the button can move the focus after the start. A browser moves the focus from the disabled button to the
  // body. When the user moved the focus to another element while the start was sent, the focus stays there.
  const canMoveFocus = () => {
    const focused = document.activeElement;
    return !focused || focused === document.body || !!startArea.current?.contains(focused);
  };
  const start = async () => {
    setSending(true);
    setError(null);
    try {
      const started = await client.runs.startNow(run.id);
      if (canMoveFocus()) focusNext.current = "note";
      onStarted?.(started);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (canMoveFocus()) focusNext.current = "button";
    } finally {
      setSending(false);
    }
  };
  const note = "Goes past max_runs: the run takes the one extra slot of the team.";
  return (
    <div ref={startArea} className={inline ? "run-stop-inline" : "run-stop"}>
      {inline ? (
        <>
          <button
            ref={startButton}
            type="button"
            className="icon-button"
            aria-label={sending ? "Starting…" : "Start now"}
            title={`Start now. ${note}`}
            aria-describedby={`${id}-note`}
            disabled={sending}
            onClick={start}
          >
            <Play className="icon" size={14} aria-hidden="true" focusable="false" />
          </button>
          <span id={`${id}-note`} className="visually-hidden">
            {note}
          </span>
        </>
      ) : (
        <>
          <button ref={startButton} type="button" className="secondary" aria-describedby={`${id}-note`} disabled={sending} onClick={start}>
            {sending ? "Starting…" : "Start now"}
          </button>
          <p id={`${id}-note`} className="run-held">
            {note}
          </p>
        </>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not start the run now: {error}
        </p>
      )}
    </div>
  );
}

// The blockers that hold a queued dev run. The runner claims the run when no open blocker has an active dev run
// and no branch on origin, and fewer than two open blockers have a branch. Null for a run that is not held.
export function HeldBy({ run }: { run: Run }) {
  if (!isHeldBy(run)) return null;
  return (
    <p className="run-held">
      <HeldByText run={run} />
    </p>
  );
}

const isHeldBy = (run: Run) => run.status === "queued" && run.heldBy.length > 0;

function HeldByText({ run }: { run: Run }) {
  return (
    <>
      Waiting for{" "}
      {run.heldBy.map((key, i) => (
        <span key={key}>
          {i > 0 && ", "}
          <IssueLink issue={key} />
        </span>
      ))}
    </>
  );
}

// The open work of the team that changes the paths of a queued dev run (ADR 0042): "Waiting for WT-993 to merge: same
// paths docs/team-tokens.md". The runner claims the run when no open work changes its paths. A forced run does not
// wait for it. Null for a run that is not held for an overlap.
export function HeldByPaths({ run }: { run: Run }) {
  if (!isHeldByPaths(run)) return null;
  return (
    <p className="run-held">
      <HeldByPathsText run={run} />
    </p>
  );
}

const isHeldByPaths = (run: Run) => run.status === "queued" && !run.forcedAt && run.heldByPaths.length > 0;

// The paths that the line shows for one issue.
const SHOWN_PATHS = 3;

function HeldByPathsText({ run }: { run: Run }) {
  return (
    <>
      Waiting for{" "}
      {run.heldByPaths.map(({ issue, paths }, i) => (
        <span key={issue}>
          {i > 0 && "; "}
          <IssueLink issue={issue} /> to merge: same paths {pathsText(paths)}
        </span>
      ))}
    </>
  );
}

function pathsText(paths: string[]): string {
  const shown = paths.slice(0, SHOWN_PATHS).join(", ");
  return paths.length > SHOWN_PATHS ? `${shown} and ${paths.length - SHOWN_PATHS} more` : shown;
}

// Why a queued dev run waits at the limit of the open PRs of its team (max_open_prs), from the report of the runner of
// the team while it holds the lease: "3 open PRs, the limit is 3". A forced run does not wait for the limit, and a
// held run shows its blockers or the open work that changes its paths. The runner claims the run when the count goes under the limit.
export function WaitsForPrs({ run }: { run: Run }) {
  const open = usePrLimitWait(run);
  if (!open) return null;
  return <p className="run-held">{prLimitText(open)}</p>;
}

// The open PRs of the team of a queued dev run that waits at the limit, or null when the run does not wait for it. A run
// has no team: the page of a run is under the team of its watch, so the team is the team of the page. Out of a team
// route, the run does not wait.
function usePrLimitWait(run: Run | undefined): OpenPrs | null {
  const teams = useOpenPrs();
  const team = useContext(TeamContext);
  if (!run || run.status !== "queued" || run.kind !== "dev" || run.forcedAt || run.heldBy.length > 0 || run.heldByPaths.length > 0 || !run.issue)
    return null;
  const open = teams.find((t) => t.team === team)?.open;
  return open && atPrLimit(open) ? open : null;
}

const prLimitText = (open: OpenPrs) =>
  `Waiting for an open PR to merge or close: ${prLimitReason(open)}. A dev run that runs or is interrupted and has no PR yet counts as an open PR.`;

// The command that resumes the Agent SDK session of the run in a terminal of the devcontainer. The SDK stores the
// session under ~/.claude/projects/ in a folder for the directory of the run, so the command starts in cwd. The API
// accepts any string as the session ID, so the command quotes it as it quotes cwd.
export function resumeCommand(run: Pick<Run, "cwd" | "sdkSessionId">): string | null {
  if (!run.cwd || !run.sdkSessionId) return null;
  return `cd ${quoted(run.cwd)} && claude --resume ${quoted(run.sdkSessionId)}`;
}

// A shell word for the text. A single quote in the text ends the quoted string, adds an escaped quote and starts a
// new quoted string.
function quoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

// The runner uses the session of a queued, running or interrupted run. Watch Tower also resumes the latest run of a
// watch on a chat message, a waiting run on an answer, and a reviewer or author run on a review answer or verdict.
// So the row warns on each run that shows the command.
// A page that is not on localhost or https has no Clipboard API: the command shows in a read-only field that
// the user can select, with no button.
export function ResumeCommand({ run }: { run: Run }) {
  const command = resumeCommand(run);
  if (!command || (run.status !== "done" && run.status !== "failed" && run.status !== "waiting")) return null;
  const canCopy = typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";
  return (
    <div className="run-resume">
      {canCopy ? (
        <p className="run-resume-command">
          <code>{command}</code>
          <CopyCommand command={command} />
        </p>
      ) : (
        <input
          className="run-resume-field"
          type="text"
          readOnly
          aria-label="Command that resumes the run"
          value={command}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
      <p className="run-held">
        Watch Tower can resume this session too: do not send a message or an answer here while the terminal works on it.
      </p>
    </div>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(command);
      setState("copied");
    } catch {
      setState("failed");
    }
    timer.current = setTimeout(() => setState("idle"), COPIED_MS);
  };
  return (
    <button type="button" className="link-button" aria-label="Copy the command that resumes the run" onClick={copy}>
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : "Copy"}</span>
    </button>
  );
}

// The active check run that a queued check run waits for: the claim gives one check run at a time (ADR 0027).
// Null when the run waits for no check run.
export function WaitsForCheck({ run }: { run: Run }) {
  if (!run.waitsForCheck) return null;
  return (
    <p className="run-held copy-row">
      <WaitsForCheckText wait={run.waitsForCheck} />
    </p>
  );
}

// The release shows as its short SHA with a copy button, as on the ops page, or as its id before the release has a SHA.
// The line around it is a .copy-row, so the button shows on hover and on focus of the line.
function WaitsForCheckText({ wait }: { wait: NonNullable<Run["waitsForCheck"]> }) {
  const { release } = wait;
  return (
    <>
      Waiting for the check run of{" "}
      {release ? (
        <>
          release {release.sha ? <CopySha sha={release.sha} /> : <code title={release.id}>{release.id}</code>}
        </>
      ) : (
        "another release"
      )}
      .{" "}
      <WatchIconLink to={watchPath(wait.watchId)} label="Open the watch of the check run" />
    </>
  );
}

// True when the report is too old to show its state: the state of the stack is unknown (ADR 0010). Each view of a
// report checks this before it shows the state.
export function stackIsOld(stack: NonNullable<Run["stack"]>, now: number): boolean {
  return now - new Date(stack.reportedAt).getTime() > STACK_REPORT_LIMIT_MS;
}

// The last stack report of the run, read-only (ADR 0010). Null before the first report. The line is not a live
// region: a screen reader does not announce a change of the stack that the user did not cause.
export function RunStackLine({ run }: { run: Run }) {
  const now = useNow();
  const stack = run.stack;
  if (!stack) return null;
  const at = stack.reportedAt;
  if (stackIsOld(stack, now)) {
    return (
      <p className="run-held">
        Stack unknown, last report <Time at={at} />
      </p>
    );
  }
  return (
    <>
      <p className="run-held">
        {stackState(stack)}, reported <Time at={at} />
      </p>
      {stack.worktreeRunnerPid !== null && <p className="run-held">A runner runs in this worktree</p>}
    </>
  );
}

// The state of a stack report that is not old: the caller checks stackIsOld first.
export function stackState(stack: NonNullable<Run["stack"]>): string {
  if (stack.services === null) return `Could not read the stack: ${stack.error ?? "no error given"}`;
  const notRunning = stack.services.filter((s) => s.state !== "running");
  if (stack.services.length === 0 || notRunning.length === stack.services.length) return "Stack down";
  if (notRunning.length === 0) return "Stack up";
  return `Stack partly up: ${notRunning.map((s) => `${s.name} ${s.state}`).join(", ")}`;
}

// The heartbeat icon of a running or waiting run. Null for another status, or before the first heartbeat.
export function RunHeartbeat({ run }: { run: Run }) {
  if ((run.status !== "running" && run.status !== "waiting") || run.lastHeartbeatAt === null) return null;
  return <Heartbeat at={run.lastHeartbeatAt} waiting={run.status === "waiting"} />;
}

// The icon is 14 px, because it goes next to --text-xs. It renders again on each tick of the clock of the page, so
// the health and the age change also when no heartbeat comes.
function Heartbeat({ at, waiting }: { at: string; waiting: boolean }) {
  const now = useNow();
  const isHealthy = healthy(at, now);
  const state = waiting ? "waiting" : isHealthy ? "healthy" : "unhealthy";
  const label = `${waiting ? "Waiting for an answer" : isHealthy ? "Healthy" : "Unhealthy"}, last heartbeat ${formatRelative(at, now)}`;
  const Icon = waiting ? Heart : isHealthy ? HeartPulse : HeartCrack;
  return (
    <span role="img" aria-label={label} title={`${label} (${formatDate(at)})`} className={`heartbeat heartbeat-${state}`}>
      <Icon size={14} aria-hidden="true" focusable="false" />
    </span>
  );
}

// The row is outside the message log, so a screen reader does not announce each new heartbeat age.
// One line: the agent, the status, the heartbeat icon and its age, a short text for a state that the icon does not
// show, then the controls of the run (children), for example Stop or Start now as icon buttons.
// withWaiting: the row shows also for a waiting run.
// With children, the row stays in the page, hidden, for a run that it does not show: Stop then still moves the focus
// after the run stops.
export function AgentWorking({ run, withWaiting = false, children }: { run: Run | undefined; withWaiting?: boolean; children?: ReactNode }) {
  const now = useNow();
  const prLimit = usePrLimitWait(run);
  if (!run) return null;
  const shown =
    run.status === "queued" || run.status === "running" || run.status === "interrupted" || (withWaiting && run.status === "waiting");
  if (!shown && children === undefined) return null;
  const agent = run.sdkSessionId ? (
    <span title={run.sdkSessionId}>
      Agent <code>{run.sdkSessionId.slice(0, 8)}</code>
    </span>
  ) : (
    <span>Agent</span>
  );
  const text =
    run.status === "queued" && run.waitsForCheck ? (
      <span className="working-text copy-row">
        Queued. <WaitsForCheckText wait={run.waitsForCheck} />
      </span>
    ) : isHeldBy(run) ? (
      <span className="working-text">
        Queued. <HeldByText run={run} />
      </span>
    ) : isHeldByPaths(run) ? (
      <span className="working-text">
        Queued. <HeldByPathsText run={run} />
      </span>
    ) : prLimit ? (
      <span className="working-text">Queued. {prLimitText(prLimit)}</span>
    ) : (
      workingText(run, now) && <span className="working-text">{workingText(run, now)}</span>
    );
  return (
    <aside className="row message message-working" aria-label="Agent status" hidden={!shown}>
      <div className="card-meta">
        {shown && agent}
        {shown && <span className={`badge badge-${run.status}`}>{run.status}</span>}
        {shown && (run.status === "running" || run.status === "waiting") && run.lastHeartbeatAt !== null && (
          <span className="working-heartbeat">
            <RunHeartbeat run={run} />
            <Time at={run.lastHeartbeatAt} />
          </span>
        )}
        {shown && text}
        {children}
      </div>
    </aside>
  );
}

// The text for a state that the heartbeat icon does not show. Null for a healthy running run and a waiting run,
// because the icon gives their state, and for a status that the row does not show.
function workingText(run: Run, now: number): string | null {
  if (run.status !== "queued" && run.status !== "running" && run.status !== "interrupted") return null;
  if (run.status === "queued") return "Queued. No runner has claimed the run yet.";
  if (run.status === "interrupted") return "Interrupted. The runner resumes the run.";
  if (run.lastHeartbeatAt === null) return "Starting. No heartbeat yet.";
  return healthy(run.lastHeartbeatAt, now) ? null : "No heartbeat for more than 2 minutes.";
}

// The time line of the row. It reads the clock of the page, so the time of a queued or running run grows also when
// no load ends.
function RunTime({ run, id }: { run: Run; id: string }) {
  const now = useNow();
  return (
    <p id={id} className="run-time" tabIndex={-1}>
      {elapsed(run, now)}
    </p>
  );
}

// Runs from the claim (or the creation while queued) to now, or to the end once finished: the stop of a stopped run,
// else the last change of status. A later write to the run does not move the end.
// A waiting run shows no time: no field of the run tells when it started to wait. A canceled run never started: its time
// is the time in the queue, from the creation to the cancel.
function elapsed(run: Run, now: number): string {
  if (isCanceled(run)) return `Canceled after ${formatDuration(run.createdAt, run.stoppedAt ?? run.statusAt)} in the queue`;
  const from = run.claimedAt ?? run.createdAt;
  switch (run.status) {
    case "queued":
      return `Queued for ${formatDuration(from, now)}`;
    case "running":
      return `Running for ${formatDuration(from, now)}`;
    case "waiting":
      return "Waiting for an answer";
    case "interrupted":
      return "Interrupted. The runner resumes it.";
    case "done":
      return `Ran for ${formatDuration(from, run.statusAt)}`;
    case "failed":
      return `Failed after ${formatDuration(from, run.stoppedAt ?? run.statusAt)}`;
  }
}
