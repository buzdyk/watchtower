import { useEffect, useId, useRef, useState } from "react";
import { ApiRequestError, DEV_CUTOFF, type Sighting, type SightingAction, type SightingHint } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { Blockers } from "../components/Blockers.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { formatDate } from "../time.ts";

// A request to move the focus to a card, or to the page title.
export type Focus = { target: string };

// The card leaves the inbox when the user decides, and when the sighting is not open anymore. The
// card gives its element, so that the inbox knows if the focus is in the card. When a decision with
// a message was not sent, the card asks the inbox to keep it, so that the user can copy the message.
// The card tells the inbox when it holds a message and no decision is in flight. Then a load that does
// not have the sighting does not take the card out: `open` is false, and the user closes the card.
type Props = {
  sighting: Sighting;
  open: boolean;
  focus: Focus | null;
  onDecided: (sighting: Sighting, card: HTMLElement | null) => void;
  onKeep: (sighting: Sighting) => void;
  onDraft: (sighting: Sighting, held: boolean) => void;
};

const ACTIONS: { action: SightingAction; label: string; busy: string; className: string }[] = [
  { action: "dismiss", label: "Dismiss", busy: "Dismissing…", className: "secondary" },
  { action: "reply", label: "Reply", busy: "Replying…", className: "primary" },
];

// The description of the issue, from the synced copy in the store.
type Description = { state: "loading" } | { state: "loaded"; text: string } | { state: "failed"; error: string };

// For example "dev 0.94". The probability rounds down to two decimals. Rounding to six decimals first
// removes the float error, so 0.29 shows 0.29 and not 0.28. A scoping answer never shows the cutoff.
export const hintText = ({ answer, pDev }: SightingHint) => {
  const shown = Math.floor(Math.round(pDev * 1e6) / 1e4) / 100;
  return `${answer} ${(answer === "scoping" ? Math.min(shown, DEV_CUTOFF - 0.01) : shown).toFixed(2)}`;
};

// A new issue that waits for a decision. A reply starts a watch on the issue: the message is the first
// user message of its scoping run. A dismiss takes the message as its reason, and it can have no message.
// The description of the issue opens on a click. The card reads it each time it opens.
export function SightingCard({ sighting, open, focus, onDecided, onKeep, onDraft }: Props) {
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const [message, setMessage] = useState("");
  const [reading, setReading] = useState(false);
  const [description, setDescription] = useState<Description>({ state: "loading" });
  const [pending, setPending] = useState<SightingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Why the decision with a message was not sent. Then the card offers no action that sends it again.
  const [unsent, setUnsent] = useState<string | null>(null);
  // The focus comes here after a decision on the card next to it.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  useEffect(() => {
    if (!reading) return;
    let current = true;
    setDescription({ state: "loading" });
    client.issues.get(sighting.issue).then(
      (issue) => current && setDescription({ state: "loaded", text: issue.description }),
      (err: unknown) => current && setDescription({ state: "failed", error: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      current = false;
    };
  }, [reading, client, sighting.issue]);

  const replyable = message.trim() !== "";
  // The sighting left the open list while the card held a message. No decision was sent.
  const left = !open && unsent === null;
  const closed = unsent !== null || left;
  // The note tells why Reply is disabled. The box and the Reply button refer to it.
  const needsMessage = !replyable && !closed;
  const noteId = needsMessage ? `${id}-note` : undefined;

  const decide = async (action: SightingAction) => {
    // A load that does not have the sighting takes out a card with a decision in flight.
    onDraft(sighting, false);
    setPending(action);
    setError(null);
    try {
      // The Reply button is disabled while the message is blank, so a reply always has a message.
      await client.sightings.decide(
        sighting.id,
        action === "reply" ? { action, message } : { action, message: replyable ? message : null },
      );
      onDecided(sighting, ref.current);
    } catch (err) {
      // 409: a decision in another tab came first. 404: the issue does not wait for work anymore.
      // The sighting is not open, so a retry cannot work. With no message, the card leaves the page.
      // With a message, the card stays and keeps the message, so that the user can copy it. When a load
      // took the card out first, the message is gone, so the card does not come back.
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 404)) {
        if (!replyable || ref.current === null) {
          onDecided(sighting, ref.current);
          return;
        }
        onKeep(sighting);
        setUnsent(err.status === 404 ? "does not wait for a decision anymore" : "has a decision already");
        setPending(null);
        ref.current?.focus();
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setPending(null);
      // When a load took the card out first, the message is gone, so the card does not come back.
      if (ref.current !== null) onDraft(sighting, replyable);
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
      </p>
      <Blockers blockers={sighting.issueBlockers} />
      <p className="sighting-why">New issue, not in a watch</p>
      <button
        type="button"
        className="link-button"
        aria-expanded={reading}
        aria-controls={`${id}-description`}
        onClick={() => setReading((open) => !open)}
      >
        {reading ? "Hide the issue" : "Show the issue"}
      </button>
      <section
        id={`${id}-description`}
        className="sighting-description"
        aria-label={`Description of ${sighting.issue}`}
        hidden={!reading}
      >
        {reading && description.state === "loading" && <p className="sighting-note" role="status">Loading the issue…</p>}
        {reading && description.state === "failed" && (
          <p className="state-error" role="alert">
            Could not load the issue: {description.error}
          </p>
        )}
        {reading &&
          description.state === "loaded" &&
          (description.text.trim() ? <Markdown text={description.text} /> : <p className="sighting-note">The issue has no description.</p>)}
      </section>
      <fieldset className="watch-fields" disabled={pending !== null}>
        <legend className="visually-hidden">Decide on {sighting.issue}</legend>
        <div className="field">
          <label htmlFor={`${id}-message`}>Reply</label>
          <textarea
            id={`${id}-message`}
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
              onDraft(sighting, e.target.value.trim() !== "");
            }}
            readOnly={closed}
            aria-describedby={noteId}
            placeholder="The first message of the watch, or the reason to dismiss"
            rows={2}
          />
          {needsMessage && (
            <span id={noteId} className="sighting-field-note">
              Write a message to reply.
            </span>
          )}
        </div>
        {unsent && (
          <p className="state-error" role="alert">
            Your message was not sent: {sighting.issue} {unsent}. Copy the message if you need it.
          </p>
        )}
        {left && (
          <p className="state-error" role="alert">
            {sighting.issue} does not wait for a decision anymore. Copy the message if you need it.
          </p>
        )}
        {error && (
          <p className="state-error" role="alert">
            Could not decide: {error}
          </p>
        )}
        <div className="actions sighting-actions">
          {closed ? (
            <button type="button" className="secondary" onClick={() => onDecided(sighting, ref.current)}>
              Close
            </button>
          ) : (
            ACTIONS.map(({ action, label, busy, className }) => (
              <button
                key={action}
                type="button"
                className={className}
                disabled={action === "reply" && !replyable}
                aria-describedby={action === "reply" ? noteId : undefined}
                onClick={() => decide(action)}
              >
                {pending === action ? busy : label}
              </button>
            ))
          )}
        </div>
      </fieldset>
    </article>
  );
}
