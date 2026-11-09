import { type StreamState, useStreamStatus } from "../changes.tsx";
import { formatTime } from "../time.ts";

const WORDS: Record<StreamState, string> = { live: "Live", reconnecting: "Reconnecting", offline: "Offline" };

// The state of the stream of GET /events: a dot and a word. The status holds only the word, so a screen
// reader reads a change of the state, not a new time. A hover gives the time of the last ready or change
// when live. Otherwise it gives the time the sign left live, or the time the page opened before the first ready.
export function LiveSign() {
  const { state, at } = useStreamStatus();
  const time = formatTime(new Date(at).toISOString());
  return (
    <span className={`live-sign live-${state}`} title={state === "live" ? `Last update at ${time}` : `Since ${time}`}>
      <span className="live-dot" aria-hidden="true" />
      <span role="status" aria-label="Live updates">
        {WORDS[state]}
      </span>
    </span>
  );
}
