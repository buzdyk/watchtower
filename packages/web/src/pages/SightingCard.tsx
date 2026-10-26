import { useEffect, useId, useRef, useState } from "react";
import { ApiRequestError, DEV_CUTOFF, type Sighting, type SightingAction, type SightingHint } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { formatDate } from "../time.ts";

// A request to move the focus to a card, or to the page title.
export type Focus = { target: string };

// The card leaves the inbox when the user decides, and when the sighting is not open anymore. The
// card gives its element, so that the inbox knows if the focus is in the card.
type Props = {
  sighting: Sighting;
  focus: Focus | null;
  onDecided: (sighting: Sighting, card: HTMLElement | null) => void;
};

const ACTIONS: { action: SightingAction; label: string; busy: string; className: string }[] = [
  { action: "dismiss", label: "Dismiss", busy: "Dismissing…", className: "secondary" },
  { action: "scoping", label: "Start scoping", busy: "Starting…", className: "secondary" },
  { action: "implementation", label: "Start dev run", busy: "Starting…", className: "primary" },
];

// For example "dev 0.94". The probability rounds down to two decimals. Rounding to six decimals first
// removes the float error, so 0.29 shows 0.29 and not 0.28. A scoping answer never shows the cutoff.
export const hintText = ({ answer, pDev }: SightingHint) => {
  const shown = Math.floor(Math.round(pDev * 1e6) / 1e4) / 100;
  return `${answer} ${(answer === "scoping" ? Math.min(shown, DEV_CUTOFF - 0.01) : shown).toFixed(2)}`;
};

// A new issue that waits for a decision. The message is the first user message of the run, or the
// reason for a dismiss. The message box opens on a click. A closed box keeps its text for the decision.
export function SightingCard({ sighting, focus, onDecided }: Props) {
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [message, setMessage] = useState("");
  const [writing, setWriting] = useState(false);
  const [pending, setPending] = useState<SightingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The focus comes here after a decision on the card next to it.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  // The box gets the focus when the user opens it.
  useEffect(() => {
    if (writing) box.current?.focus();
  }, [writing]);

  const decide = async (action: SightingAction) => {
    setPending(action);
    setError(null);
    try {
      await client.sightings.decide(sighting.id, { action, message: message.trim() ? message : null });
      onDecided(sighting, ref.current);
    } catch (err) {
      // 409: a decision in another tab came first. 404: the issue does not wait for work anymore.
      // The sighting is not open, so a retry cannot work.
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 404)) {
        onDecided(sighting, ref.current);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPending(null);
    }
  };

  return (
    <article ref={ref} className="card event" aria-label={`${sighting.issue} New issue`} tabIndex={-1}>
      <p className="card-meta">
        <IssueLink issue={sighting.issue} />
        {/* With no row for the issue in the store, the card shows only the key. */}
        {sighting.issueTitle && <span className="sighting-title">{sighting.issueTitle}</span>}
        {sighting.issueStatus && <span>{sighting.issueStatus}</span>}
        <time dateTime={sighting.createdAt}>{formatDate(sighting.createdAt)}</time>
        {sighting.hint && (
          <span className="badge sighting-hint">
            <span className="visually-hidden">Jev hint: </span>
            {hintText(sighting.hint)}
            <span className="visually-hidden"> (dev only when P(dev) is {DEV_CUTOFF} or more)</span>
          </span>
        )}
        <span className="badge badge-waiting">needs decision</span>
      </p>
      <fieldset className="watch-fields" disabled={pending !== null}>
        <legend className="visually-hidden">Decide on {sighting.issue}</legend>
        <div id={`${id}-box`} className="field" hidden={!writing}>
          <label htmlFor={`${id}-message`}>Message</label>
          <textarea
            ref={box}
            id={`${id}-message`}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Optional: the first message of the run, or the reason to dismiss"
            rows={2}
          />
        </div>
        {error && (
          <p className="state-error" role="alert">
            Could not decide: {error}
          </p>
        )}
        <div className="actions sighting-actions">
          {ACTIONS.map(({ action, label, busy, className }) => (
            <button key={action} type="button" className={className} onClick={() => decide(action)}>
              {pending === action ? busy : label}
            </button>
          ))}
          <button
            type="button"
            className="link-button"
            aria-expanded={writing}
            aria-controls={`${id}-box`}
            onClick={() => setWriting((open) => !open)}
          >
            {writing ? "Close the message" : message.trim() ? "Edit the message" : "Add a message"}
          </button>
        </div>
      </fieldset>
    </article>
  );
}
