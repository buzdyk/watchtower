import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ApiRequestError, DONE_WAITS, StartKind, type Extraction, type Run, type Watch, type WatchWithRuns } from "@watchtower/contract";
import { useClient } from "../../client.tsx";
import { isActive } from "./runs.ts";

type MarkDoneProps = {
  watch: WatchWithRuns;
  // The ID of the first open question of the runs of the watch. Null when no question is open.
  openQuestion: string | null;
  questionLink: (questionId: string) => string;
  onShowQuestion: (questionId: string) => void;
  // Null until a load gives the extractions: while the first load is in flight, and after failed loads.
  extractions: Extraction[] | null;
  // True when the last load of the extractions failed.
  extractionsFailed: boolean;
  extractionsTab: string;
  onShowExtractions: () => void;
  // The ID of the done line in the header.
  doneLine: string;
  onChange: (watch: Watch) => void;
  onStarted: (run: Run) => void;
  // True while a write of the Full handoff box is in flight. Run again is disabled until it ends.
  fullHandoffSending: boolean;
  // The number of the load that gave the watch, and the number of the newest load that started.
  watchLoad: number;
  latestLoad: () => number;
};

// The flag of the watch that shows the wait of a 409 of Mark done. Null for another error.
const waitOf = (error: string) =>
  (Object.keys(DONE_WAITS) as (keyof typeof DONE_WAITS)[]).find((wait) => DONE_WAITS[wait] === error) ?? null;

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// "a", "a and b", "a, b and c".
const list = (items: string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

// The user ends the watch after a confirm. The button is disabled while a run is active, a question is open, a
// message or an answer waits for the agent or an extraction is unfiled, and until the extractions
// load. One line next to the button tells why, with links to the open question and the Inbox tab. A done
// watch shows Resume, which opens the watch again. The header tells when the watch was done.
export function MarkDone({
  watch,
  openQuestion,
  questionLink,
  onShowQuestion,
  extractions,
  extractionsFailed,
  extractionsTab,
  onShowExtractions,
  doneLine,
  onChange,
  onStarted,
  fullHandoffSending,
  watchLoad,
  latestLoad,
}: MarkDoneProps) {
  const client = useClient();
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The element that gets the focus after the next render: the Confirm button, the Mark done button,
  // the reasons, or the done line in the header.
  const focusNext = useRef<"confirm" | "button" | "reason" | "done" | null>(null);
  const confirmGroup = useRef<HTMLDivElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const markButton = useRef<HTMLButtonElement>(null);
  const reasonsLine = useRef<HTMLParagraphElement>(null);
  // When the watch goes done or opens again, also by a poll, the confirm group closes and the old error goes.
  // In the render, so the commit that moves the focus has the Mark done button.
  const done = Boolean(watch.doneAt);
  const [wasDone, setWasDone] = useState(done);
  if (done !== wasDone) {
    setWasDone(done);
    setConfirming(false);
    setError(null);
  }

  // A run that waits only for the publish of its draft does not block: Mark done ends it.
  const running = watch.runs.some((r) => isActive(r) && r.id !== watch.draftWaitRunId);
  const { messageWaits, answerWaits } = watch;
  // The latest run did not start, so a new run reads the message that waits. Null when the page cannot
  // start a run of that kind.
  const latest = watch.runs.at(-1);
  const again = watch.messageWaits && watch.latestRunUnstarted && !running ? startKind(latest) : null;
  // An unfiled extraction waits for the user, or for the runner when the user filed it.
  const toFile = extractions?.filter((e) => e.status === "unfiled" && !e.filing).length ?? 0;
  const filing = extractions?.filter((e) => e.status === "unfiled" && e.filing).length ?? 0;
  const reasons = [
    running && "run",
    openQuestion && "question",
    messageWaits && "message",
    answerWaits && "answer",
    extractions === null && "load",
    (toFile > 0 || filing > 0) && "extractions",
  ].filter((r): r is string => Boolean(r));
  const blocked = reasons.length > 0;
  // What Mark done waits for, in the order of the reasons.
  const waits = [
    running && "a run to end",
    openQuestion && "an answer to the open question",
    messageWaits && (watch.latestRunUnstarted ? "a new run to read the message" : "the reply to the message"),
    answerWaits && "the run to read the answer",
    extractions === null && "the extractions to load",
    toFile > 0 && `${plural(toFile, "unfiled extraction", "unfiled extractions")} to be filed or dropped`,
    filing > 0 && `the runner to file ${plural(filing, "extraction", "extractions")}`,
  ].filter((w): w is string => Boolean(w));
  const cannotStart = messageWaits && watch.latestRunUnstarted && !running && !again && Boolean(latest?.kind);
  const disabled = sending || blocked;
  // The reasons change when a run ends or an extraction is filed. The error of the last Mark done is
  // then old, so it goes away.
  const reasonKey = `${reasons.join(" ")}|${toFile}|${filing}`;
  useEffect(() => {
    setError(null);
  }, [reasonKey]);
  // A 409 for a wait that the page did not show. The wait can end before a load shows it, and then the
  // reasons do not change. A load that started after the error and shows no wait makes the error go.
  const [errorWait, setErrorWait] = useState<{ wait: keyof typeof DONE_WAITS; after: number } | null>(null);
  if (errorWait && watchLoad > errorWait.after && !watch[errorWait.wait]) {
    setErrorWait(null);
    setError(null);
  }
  // A Confirm button that is shown while the button is disabled would send a request that fails.
  // When the group closes with the focus in it, or the button is disabled with the focus on it, the
  // reasons get the focus. The disabled button cannot keep the focus. A layout effect, so it
  // runs before the effect below that moves the focus.
  useLayoutEffect(() => {
    if (!disabled || sending) return;
    if (confirming) {
      if (confirmGroup.current?.contains(document.activeElement)) focusNext.current = "reason";
      setConfirming(false);
    } else if (markButton.current === document.activeElement) {
      focusNext.current = "reason";
    }
  }, [disabled, sending, confirming]);

  // In the commit of the render, so the focus moves before the next paint and does not wait for a
  // timer.
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    if (target === "confirm") confirmButton.current?.focus();
    if (target === "button") markButton.current?.focus();
    if (target === "reason") reasonsLine.current?.focus();
    if (target === "done") document.getElementById(doneLine)?.focus();
  });

  if (watch.doneAt) {
    const resume = async () => {
      setSending(true);
      setError(null);
      try {
        const changed = await client.watches.reopen(watch.id);
        focusNext.current = "button";
        onChange(changed);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSending(false);
      }
    };
    return (
      <div className="watch-end">
        <button type="button" className="secondary" disabled={sending} onClick={resume}>
          {sending ? "Resuming…" : "Resume"}
        </button>
        {error && (
          <p className="state-error" role="alert">
            Could not resume the watch: {error}
          </p>
        )}
      </div>
    );
  }

  const ask = () => {
    setError(null);
    setConfirming(true);
    focusNext.current = "confirm";
  };
  const cancel = () => {
    setConfirming(false);
    focusNext.current = "button";
  };
  const markDone = async () => {
    setSending(true);
    setError(null);
    setErrorWait(null);
    try {
      const changed = await client.watches.done(watch.id);
      focusNext.current = "done";
      onChange(changed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      const wait = err instanceof ApiRequestError && err.status === 409 ? waitOf(err.message) : null;
      if (wait) setErrorWait({ wait, after: latestLoad() });
      setConfirming(false);
      focusNext.current = "button";
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="watch-end">
      {blocked && (
        <p ref={reasonsLine} className="watch-blocked" tabIndex={-1}>
          {/* The description of the button. The links stay out of it. */}
          <span id={`${id}-reasons`}>
            Mark done waits for {list(waits)}.
            {cannotStart && ` This page cannot start a ${latest?.kind} run again.`}
            {extractions === null && extractionsFailed && " The last load of the extractions failed."}
          </span>
          {openQuestion && (
            <>
              {" "}
              <a
                href={questionLink(openQuestion)}
                onClick={(event) => {
                  event.preventDefault();
                  onShowQuestion(openQuestion);
                }}
              >
                Open the question
              </a>
            </>
          )}
          {(toFile > 0 || filing > 0) && (
            <>
              {" "}
              <a
                href={extractionsTab}
                onClick={(event) => {
                  event.preventDefault();
                  onShowExtractions();
                }}
              >
                Open the Inbox tab
              </a>
            </>
          )}
        </p>
      )}
      {again && (
        <RunAgain
          watch={watch}
          kind={again}
          blocked={fullHandoffSending}
          onStarted={(run) => {
            // The button goes away when the run shows, so the reasons get the focus.
            focusNext.current = "reason";
            onStarted(run);
          }}
        />
      )}
      {confirming ? (
        <div ref={confirmGroup} className="watch-confirm" role="group" aria-labelledby={`${id}-confirm`}>
          <p id={`${id}-confirm`}>Mark this watch done? Resume opens it again.</p>
          <button ref={confirmButton} type="button" className="primary" disabled={sending} onClick={markDone}>
            {sending ? "Marking done…" : "Confirm"}
          </button>
          <button type="button" className="secondary" disabled={sending} onClick={cancel}>
            Cancel
          </button>
        </div>
      ) : (
        <button
          ref={markButton}
          type="button"
          className="primary"
          disabled={disabled}
          aria-describedby={blocked ? `${id}-reasons` : undefined}
          onClick={ask}
        >
          Mark done
        </button>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not mark the watch done: {error}
        </p>
      )}
    </div>
  );
}

// The kind of a new run that does the work of the run. A run from before the kind was stored is a
// dev run when it has a branch, as in the runner. Null for a kind that the page cannot start.
function startKind(run: Run | undefined): StartKind | null {
  if (!run) return null;
  const kind = StartKind.safeParse(run.kind ?? (run.branch ? "dev" : "scoping"));
  return kind.success ? kind.data : null;
}

// The latest run ended before its agent started, so no agent reads the message that waits. A new run of the same kind,
// with the same prompt, reads it when its agent gets a session. The button is disabled while a write of the Full
// handoff box is in flight, so a handoff run does not start before the flag that it reads is set.
function RunAgain({
  watch,
  kind,
  blocked,
  onStarted,
}: {
  watch: WatchWithRuns;
  kind: StartKind;
  blocked: boolean;
  onStarted: (run: Run) => void;
}) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompt = watch.runs.at(-1)?.prompt ?? "";

  const start = async () => {
    setSending(true);
    setError(null);
    try {
      onStarted(await client.runs.create({ watchId: watch.id, kind, prompt }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <button type="button" className="secondary" disabled={sending || blocked} onClick={start}>
        {sending ? "Starting…" : "Run again"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not start the run: {error}
        </p>
      )}
    </>
  );
}
