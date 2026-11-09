import { formatDate, formatRelative } from "../time.ts";
import { useNow } from "../useLive.ts";

// A time on the page: the time relative to now as text, the exact date and time on hover. The text changes with
// the clock of the page. Not for a duration.
export function Time({ at, id, className }: { at: string; id?: string; className?: string }) {
  const now = useNow();
  return (
    <time id={id} className={className} dateTime={at} title={formatDate(at)}>
      {formatRelative(at, now)}
    </time>
  );
}
