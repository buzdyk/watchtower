import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";

const FOCUSABLE = "a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled)";

// A modal dialog on a backdrop, with a title and a Close button. Escape, Close and a click on the backdrop call
// onClose: the owner closes the dialog and gives the focus back to its button. On mount, the focus goes to the first
// item that matches focusFirst, else to the first item that can have the focus. Tab stays in the dialog.
export function Modal({
  title,
  onClose,
  focusFirst,
  closeRef,
  className,
  children,
}: {
  title: string;
  onClose: () => void;
  focusFirst?: string;
  closeRef?: RefObject<HTMLButtonElement | null>;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    ((focusFirst ? dialog?.querySelector<HTMLElement>(focusFirst) : null) ?? dialog?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    // Only on mount: the dialog opens when it mounts.
  }, []);

  // Escape closes the dialog. Tab stays in the dialog.
  // A click on a spot that cannot have the focus, such as the title or a disabled button, moves the focus to the dialog.
  // Then Tab goes to the first item and Shift+Tab to the last item.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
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
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        className={className ? `modal ${className}` : "modal"}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="modal-header">
          <h2 id={`${id}-title`}>{title}</h2>
          <button ref={closeRef} type="button" className="link-button" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
