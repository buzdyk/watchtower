import { useEffect, useId, useRef, useState } from "react";
import {
  ApiRequestError,
  DEV_CUTOFF,
  SIGHTING_DEV_STATUSES,
  type Sighting,
  type SightingAction,
  type SightingHint,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { BlockedBadge } from "../components/Blockers.tsx";
import { IssueIconLink } from "../components/IconLinks.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { RepoOf } from "../components/RunnerRow.tsx";
import { Time } from "../components/Time.tsx";
import { floorPercent } from "../percent.ts";

// A request to move the focus to a row, or to the page title.
export type Focus = { target: string };

// The row leaves the inbox when the user decides, and when the sighting is not open anymore. The
// row gives its element, so that the inbox knows if the focus is in the row. When a decision with
// a message was not sent, the row asks the inbox to keep it, so that the user can copy the message.
// The row tells the inbox when it holds a message and no decision is in flight. Then a load that does
// not have the sighting does not take the row out: `open` is false, and the user closes the row.
type Props = {
  sighting: Sighting;
  open: boolean;
  focus: Focus | null;
  onDecided: (sighting: Sighting, card: HTMLElement | null) => void;
  onKeep: (sighting: Sighting) => void;
  onDraft: (sighting: Sighting, held: boolean) => void;
};

const ACTIONS: { action: SightingAction; label: string; busy: string }[] = [
  { action: "dismiss", label: "Dismiss", busy: "Dismissing…" },
  { action: "scope", label: "Scope", busy: "Starting scoping…" },
  { action: "dev", label: "Dev", busy: "Starting dev…" },
];

// A description longer than this shows clamped, with a toggle to show all of it.
const LONG_LINES = 6;
const LONG_CHARS = 480;
const isLong = (text: string) => text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;

// Each spec starts with its What section, so the row drops that first heading: the text under it is the summary.
export const withoutWhat = (text: string) => text.replace(/^\s*(?:#{1,6}\s*)?What\s*:?\s*\n+/i, "");

// The percent that the Jev hint gives an action, as the buttons of an extraction show it: P(dev) for Dev, and
// 1 - P(dev) for Scope. It rounds down to a whole percent. Dev never shows the cutoff when the answer is scoping.
export const percentText = ({ answer, pDev }: SightingHint, action: "scope" | "dev") => {
  const shown = floorPercent(action === "dev" ? pDev : 1 - pDev);
  return `${action === "dev" && answer !== "dev" ? Math.min(shown, Math.round(DEV_CUTOFF * 100) - 1) : shown}%`;
};

// A new issue that waits for a decision. Scope starts a watch on the issue with a scoping run, and dev with a
// dev run. Dev is off for an issue that is not in SIGHTING_DEV_STATUSES. The message is optional: it is the first
// user message of the run, or the reason for a dismiss. The action that the Jev hint names is the primary one.
export function SightingCard({ sighting, open, focus, onDecided, onKeep, onDraft }: Props) {
  const client = useClient();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const [message, setMessage] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<SightingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Why the decision with a message was not sent. Then the row offers no action that sends it again.
  const [unsent, setUnsent] = useState<string | null>(null);
  // The focus comes here after a decision on the row next to it.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);

  const hasMessage = message.trim() !== "";
  // The sighting left the open list while the row held a message. No decision was sent.
  const left = !open && unsent === null;
  const closed = unsent !== null || left;
  const devable = SIGHTING_DEV_STATUSES.includes(sighting.issueStatus ?? "");
  const primary: SightingAction = devable && sighting.hint?.answer === "dev" ? "dev" : "scope";
  const description = withoutWhat(sighting.issueDescription?.trim() ?? "").trim();
  const long = isLong(description);

  const decide = async (action: SightingAction) => {
    // A load that does not have the sighting takes out a row with a decision in flight.
    onDraft(sighting, false);
    setPending(action);
    setError(null);
    try {
      await client.sightings.decide(sighting.id, {
        action,
        message: hasMessage ? message : null,
      });
      onDecided(sighting, ref.current);
    } catch (err) {
      // 409: a decision in another tab came first. 404: the issue does not wait for work anymore.
      // The sighting is not open, so a retry cannot work. With no message, the row leaves the page.
      // With a message, the row stays and keeps the message, so that the user can copy it. When a load
      // took the row out first, the message is gone, so the row does not come back.
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 404)) {
        if (!hasMessage || ref.current === null) {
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
      // When a load took the row out first, the message is gone, so the row does not come back.
      if (ref.current !== null) onDraft(sighting, hasMessage);
    }
  };

  return (
    <article ref={ref} className="row event sighting" aria-label={`${sighting.issue} New issue`} tabIndex={-1}>
      {/* The title names the issue, so the key is an icon link at the end of the line. With no title, the key stays
          as text. */}
      <p className="card-meta">
        {!sighting.issueTitle && <IssueLink issue={sighting.issue} team={sighting.team} />}
        {sighting.issueStatus && <span>{sighting.issueStatus}</span>}
        {/* The runner of the team of the sighting syncs the issue and claims the runs of its watch (ADR 0033). The team
            is of the row, not the prefix of the key: team NS can sync DEV-n issues. */}
        <span>Team {sighting.team}</span>
        <RepoOf team={sighting.team} />
        <Time at={sighting.createdAt} />
        <BlockedBadge issue={sighting.issue} blockers={sighting.issueBlockers} />
        {sighting.issueTitle && <IssueIconLink issue={sighting.issue} size={14} team={sighting.team} />}
      </p>
      {/* With no record of the issue in the store, the row shows only the key. */}
      {sighting.issueTitle && <h2 className="card-title">{sighting.issueTitle}</h2>}
      {description ? (
        <section
          id={`${id}-description`}
          className={`sighting-description${long && !expanded ? " clamped" : ""}`}
          aria-label={`Description of ${sighting.issue}`}
          // The clamp hides the end of the description, and a link or a box that scrolls there can take the focus
          // (WCAG 2.4.11). The card does not measure which part is hidden, so a focus in any part opens it.
          // React's onFocus is a focusin: it bubbles from the element with the focus.
          onFocus={long ? () => setExpanded(true) : undefined}
        >
          <Markdown text={description} top={sighting.issueTitle ? 3 : 2} />
        </section>
      ) : (
        sighting.issueTitle && <p className="sighting-note">No description.</p>
      )}
      {long && (
        <button
          type="button"
          className="link-button"
          aria-expanded={expanded}
          aria-controls={`${id}-description`}
          onClick={() => setExpanded((on) => !on)}
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
      <fieldset className="watch-fields sighting-decide" disabled={pending !== null}>
        <legend className="visually-hidden">Decide on {sighting.issue}</legend>
        <textarea
          className="sighting-message"
          aria-label="Message"
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            onDraft(sighting, e.target.value.trim() !== "");
          }}
          readOnly={closed}
          placeholder="Message (optional)"
          title="The first message of the run, or the reason to dismiss"
          rows={1}
        />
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
            // Dev on an issue that is not in SIGHTING_DEV_STATUSES stays in the row, off, with the reason.
            ACTIONS.map(({ action, label, busy }) => (
              <button
                key={action}
                type="button"
                className={action === primary ? "primary" : "secondary"}
                disabled={action === "dev" && !devable}
                title={
                  action === "dev" && !devable
                    ? `${sighting.issue} is in ${sighting.issueStatus ?? "no known status"}: Dev needs ${SIGHTING_DEV_STATUSES.join(" or ")}`
                    : undefined
                }
                onClick={() => decide(action)}
              >
                {pending === action ? busy : label}
                {sighting.hint && action !== "dismiss" && pending !== action && (
                  <span className="hint-percent">
                    <span className="visually-hidden">, Jev hint </span>
                    {percentText(sighting.hint, action)}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </fieldset>
    </article>
  );
}
