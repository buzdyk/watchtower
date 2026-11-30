import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Plus } from "lucide-react";
import { StartWatchForm } from "../pages/StartWatchForm.tsx";
import { useStartDraft } from "../startDraft.tsx";
import { Modal } from "./Modal.tsx";

// A New chat card: one button that opens a popup with the start form. A started chat or watch opens its page. A typed
// prompt stays after the popup closes, and after the user goes to another page.
export function StartWatchDialog() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { prompt, setPrompt, sending, setSending, error, setError } = useStartDraft();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  // When the watch starts, the fields and Start watch become disabled, and a browser moves the focus to the page.
  // Then the popup does not get Escape and Tab, so the focus goes to Close.
  useEffect(() => {
    if (open && sending) closeRef.current?.focus();
  }, [open, sending]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="start-card"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Plus className="icon" size={16} aria-hidden="true" focusable="false" />
        New chat
      </button>
      {open && (
        // The focus goes to the prompt box. While the watch starts, the prompt box is disabled, so the focus goes to Close.
        <Modal title="New chat" onClose={close} focusFirst="textarea:not(:disabled)" closeRef={closeRef}>
          <StartWatchForm
            prompt={prompt}
            onPromptChange={setPrompt}
            sending={sending}
            onSendingChange={setSending}
            error={error}
            onErrorChange={setError}
            onStarted={(path) => {
              setOpen(false);
              navigate(path);
            }}
          />
        </Modal>
      )}
    </>
  );
}
