import { useEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";

// How long the button says Copied, or Could not copy.
export const SHOWN_MS = 2000;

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

// quiet: the button shows only on hover and on focus of its row (a .card-meta, a .copy-row or a .title-line), so the row
// stays quiet.
// It stays a tab stop: the focus of the button is a focus in the row, so it shows.
// After a click, the status shows below the button for SHOWN_MS: Copied, or Could not copy with an X icon. While the
// status shows, a quiet button shows too.
// size: the size of the icon in px. 14 next to --text-xs (a .card-meta), 16 in the other rows.
export function CopyButton({
  text,
  label = "Copy message",
  quiet = false,
  size = 16,
}: {
  text: string;
  label?: string;
  quiet?: boolean;
  size?: 14 | 16;
}) {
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

  const Icon = state === "copied" ? Check : state === "failed" ? X : Copy;
  const classes = ["copy-button", quiet && "copy-quiet", state !== "idle" && `copy-${state}`].filter(Boolean).join(" ");
  // The status is not in the button: the children of a button are presentational, so a screen reader can skip them.
  // The status shows over the content below the button, so it does not move the row. An empty status is visually
  // hidden.
  return (
    <span className="copy-wrap">
      <button type="button" className={classes} aria-label={label} title={label} onClick={copy}>
        <Icon className="icon" size={size} aria-hidden="true" focusable="false" />
      </button>
      <span className={state === "idle" ? "visually-hidden" : `copy-status copy-status-${state}`} role="status">
        {state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : ""}
      </span>
    </span>
  );
}

// A value with its copy button. The page shows the short form, with the full value in the title. The button copies
// the full value.
export function CopyValue({ value, short = value, label, size }: { value: string; short?: string; label: string; size?: 14 | 16 }) {
  return (
    <span className="copy-value">
      <code title={value}>{short}</code>
      <CopyButton text={value} label={label} quiet size={size} />
    </span>
  );
}

// A SHA as its first 7 characters, as git shows it. The button copies the full SHA.
export function CopySha({ sha, label = "Copy SHA", size }: { sha: string; label?: string; size?: 14 | 16 }) {
  return <CopyValue value={sha} short={sha.slice(0, 7)} label={label} size={size} />;
}
