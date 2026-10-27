import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { type IssueBlocker, IssueKey, isClosed } from "@watchtower/contract";
import { IssueLink } from "./IssueLink.tsx";

// The status of a blocker: "open", or the closed status, for example Done or Canceled. A closed blocker
// with no status name from Linear shows "closed".
export const blockerStatus = (blocker: IssueBlocker) => (isClosed(blocker) ? blocker.status || "closed" : "open");

// The issues that block the issue, each with its key and its status, also a blocker of a team that Watch
// Tower does not store. No blockers: nothing shows. Only an IssueKey has an issue page, so a key such as
// AB2-3 shows as text.
export function Blockers({ blockers }: { blockers: IssueBlocker[] }) {
  if (!blockers.length) return null;
  return (
    <div className="card-meta blockers">
      <span aria-hidden="true">Blocked by</span>
      <ul aria-label="Blocked by">
        {blockers.map((b) => (
          <li key={b.key}>
            {IssueKey.safeParse(b.key).success ? <IssueLink issue={b.key} /> : <span className="issue">{b.key}</span>}{" "}
            <span className={`badge ${isClosed(b) ? "badge-done" : "badge-waiting"}`}>{blockerStatus(b)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const FOCUSABLE = "a[href], button:not(:disabled)";

// A red Blocked badge for an issue with an open blocker. A click opens a popup with all the blockers: the open ones
// first, each with its key, its title and its status. With no open blocker, nothing shows.
export function BlockedBadge({ issue, blockers }: { issue: string; blockers: IssueBlocker[] }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const blocked = blockers.some((b) => !isClosed(b));

  useEffect(() => {
    if (open) dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
  }, [open]);

  if (!blocked) return null;
  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };
  // Escape closes the popup. Tab stays in the popup.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    const edge = event.shiftKey ? items[0] : items.at(-1);
    if (document.activeElement === edge || document.activeElement === dialogRef.current) {
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0])?.focus();
    }
  };
  const sorted = [...blockers].sort((a, b) => Number(isClosed(a)) - Number(isClosed(b)));

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="badge badge-blocked"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Blocked
      </button>
      {open && (
        <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
          <div
            ref={dialogRef}
            className="modal modal-small"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${id}-title`}
            tabIndex={-1}
            onKeyDown={onKeyDown}
          >
            <div className="modal-header">
              <h2 id={`${id}-title`}>{issue} is blocked by</h2>
              <button type="button" className="link-button" onClick={close}>
                Close
              </button>
            </div>
            <ul className="blocker-list">
              {sorted.map((b) => (
                <li key={b.key} className={isClosed(b) ? "blocker-closed" : undefined}>
                  {IssueKey.safeParse(b.key).success ? <IssueLink issue={b.key} /> : <span className="issue">{b.key}</span>}{" "}
                  <span className="blocker-title">{b.title ?? ""}</span>{" "}
                  <span className={`badge ${isClosed(b) ? "badge-done" : "badge-waiting"}`}>{blockerStatus(b)}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
