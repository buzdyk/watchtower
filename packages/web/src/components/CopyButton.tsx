import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

const SHOWN_MS = 1500;

// A plain http page has no navigator.clipboard, so the copy uses a textarea and execCommand.
async function writeText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // The select moves the focus to the textarea, so the focus goes back after the copy.
  const focused = document.activeElement;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("The browser did not copy the text.");
  } finally {
    area.remove();
    if (focused instanceof HTMLElement) focused.focus();
  }
}

export function CopyButton({ text, label = "Copy message" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    timer.current = setTimeout(() => setState("idle"), SHOWN_MS);
  };

  const Icon = state === "copied" ? Check : Copy;
  // The status is not in the button: the children of a button are presentational, so a screen reader can skip them.
  return (
    <>
      <button type="button" className="copy-button" aria-label={label} title={label} onClick={copy}>
        <Icon className="icon" size={16} aria-hidden="true" focusable="false" />
      </button>
      <span className="visually-hidden" role="status">
        {state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : ""}
      </span>
    </>
  );
}
