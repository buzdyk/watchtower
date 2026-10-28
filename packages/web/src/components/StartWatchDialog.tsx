import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useLocation, useNavigate } from "react-router";
import { StartWatchForm } from "../pages/StartWatchForm.tsx";
import { useStartDraft } from "../startDraft.tsx";

const FOCUSABLE = "a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled)";

// The + next to the Watches title. It opens a popup with the start form. A started watch opens its page.
// A typed prompt stays after the popup closes.
// The popup is not in a portal: in the mobile menu, a click in a portal is outside the menu and closes it.
export function StartWatchDialog({ onNavigate }: { onNavigate?: () => void }) {
  const id = useId();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const { prompt, setPrompt, sending, setSending, error, setError, chatConflict, setChatConflict } = useStartDraft();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  // The focus goes to the prompt box. While the watch starts, the prompt box is disabled, so the focus goes to Close.
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    (dialog?.querySelector<HTMLElement>("textarea:not(:disabled)") ?? dialog?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
  }, [open]);

  // When the watch starts, the fields and Start watch become disabled, and a browser moves the focus to the page.
  // Then the popup does not get Escape and Tab, so the focus goes to Close.
  useEffect(() => {
    if (open && sending) closeRef.current?.focus();
  }, [open, sending]);

  // A new page closes the popup. A watch that starts from the other menu opens its page, and this popup must not stay open.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Escape closes the popup only, not the mobile menu around it. Tab stays in the popup.
  // A click on a spot that cannot have the focus, such as the title or a disabled button, moves the focus to the popup.
  // Then Tab goes to the first item and Shift+Tab to the last item.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((e) => !e.closest("[hidden]"));
    const first = items[0];
    const last = items.at(-1);
    if (document.activeElement === dialogRef.current) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="nav-add"
        aria-label="Start a watch"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        +
      </button>
      {open && (
        <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
          <div
            ref={dialogRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${id}-title`}
            tabIndex={-1}
            onKeyDown={onKeyDown}
          >
            <div className="modal-header">
              <h2 id={`${id}-title`}>Start a watch</h2>
              <button ref={closeRef} type="button" className="link-button" onClick={close}>
                Close
              </button>
            </div>
            <StartWatchForm
              prompt={prompt}
              onPromptChange={setPrompt}
              sending={sending}
              onSendingChange={setSending}
              error={error}
              onErrorChange={setError}
              chatConflict={chatConflict}
              onChatConflictChange={setChatConflict}
              onStarted={(s) => {
                setOpen(false);
                onNavigate?.();
                navigate(`/watches/${encodeURIComponent(s.watch.id)}`);
              }}
              onLinkClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
