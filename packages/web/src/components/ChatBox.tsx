import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";

// A box of the messages of the watch: a suggestion list, a question or an agent message. The user minimizes it to one line or opens it.
export type BoxState = "min" | "open";

// The ids are global, so the key has no watch id.
export function boxKey(kind: "suggestion" | "question" | "message", id: string): string {
  return `wt.chat.box.${kind}.${id}`;
}

// Null when the store has no state for the key, or when the store throws (blocked).
function readBox(key: string): BoxState | null {
  try {
    const value = localStorage.getItem(key);
    return value === "min" || value === "open" ? value : null;
  } catch {
    return null;
  }
}

// A store that throws (blocked or full) keeps the state for the page only.
function writeBox(key: string, state: BoxState) {
  try {
    localStorage.setItem(key, state);
  } catch {
    // The page state holds the choice.
  }
}

// The box of one key: its state on this page or from the store, a write of a state that the user chose, and an open
// for this page only.
export type Box = { state: BoxState | null; set: (state: BoxState) => void; show: () => void };

// The states of this page win over the store, so a store that throws does not stop a toggle. set writes the choice of
// the user to the store. show opens the box for this page only: the page opens it, not the user, so the store keeps
// the last choice of the user. A box that the page opens then starts in that choice after a reload.
export function useChatBoxes() {
  const [chosen, setChosen] = useState<ReadonlyMap<string, BoxState>>(new Map());
  const set = (key: string, state: BoxState) => {
    writeBox(key, state);
    setChosen((map) => new Map(map).set(key, state));
  };
  const show = (key: string) => setChosen((map) => new Map(map).set(key, "open"));
  return {
    box: (key: string): Box => ({
      state: chosen.get(key) ?? readBox(key),
      set: (state) => set(key, state),
      show: () => show(key),
    }),
    show,
  };
}

// Open or not: the state of the box, else its default. show opens a minimized box, also from a callback that ends
// after a later render. show gives no page state to an open box, so a question that a load then shows as answered
// starts in its default. After the unmount, show does nothing: a box of the same key can show in its place, and the
// error of the old box does not show in it.
export function useBoxOpen(box: Box, defaultOpen: boolean, { opensLater = false } = {}) {
  // The default is the default at the start, so a change of the facts does not close a box under the user.
  // With opensLater, a default that becomes true opens the box when the user did not choose a state.
  const [start, setStart] = useState(defaultOpen);
  if (opensLater && defaultOpen && !start) setStart(true);
  const open = box.state ? box.state === "open" : start;
  const openNow = useRef(open);
  useLayoutEffect(() => {
    openNow.current = open;
  }, [open]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return {
    open,
    toggle: () => box.set(open ? "min" : "open"),
    show: () => {
      if (mounted.current && !openNow.current) box.show();
    },
  };
}

// The eye button in the top right of a box. The icon is decoration, so the button names the action. All the buttons
// have the same name, so the title of the box describes the button.
export function BoxToggle({
  open,
  controls,
  describedBy,
  onToggle,
}: {
  open: boolean;
  controls: string;
  describedBy: string;
  onToggle: () => void;
}) {
  const Icon = open ? Eye : EyeOff;
  return (
    <button
      type="button"
      className="box-toggle"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={open ? "Minimize" : "Show"}
      aria-describedby={describedBy}
      onClick={onToggle}
    >
      <Icon className="icon" size={16} aria-hidden="true" focusable="false" />
    </button>
  );
}
