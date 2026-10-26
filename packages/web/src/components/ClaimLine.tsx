import { useClient } from "../client.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { REFRESH_MS, useNow, usePolling } from "../usePolling.ts";

// The runner stops claiming runs when a claimed run has no readable ID, and claims again after a wait.
// Queued runs wait until then. The line shows only while the claim is stopped: a failed load shows
// nothing, since the line of the checkout already says when the api does not answer.
export function ClaimLine() {
  const client = useClient();
  const { data } = usePolling(() => client.runner.get(), REFRESH_MS);
  const clock = useNow(REFRESH_MS);
  const stop = data?.report?.claimStop;
  if (!stop) return null;
  // The timers of the clock can stop (a hidden tab, a sleep), so the time uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const due = Date.parse(stop.retryAt) > now ? "Next try" : "Next try was due";
  return (
    <p className="checkout-state checkout-warn">
      <span role="status">The runner stopped claiming runs: {stop.reason}. Queued runs wait.</span> Stopped{" "}
      <Time iso={stop.since} now={now} />. {due} <Time iso={stop.retryAt} now={now} />.
    </p>
  );
}

function Time({ iso, now }: { iso: string; now: number }) {
  return (
    <time dateTime={iso} title={formatDate(iso)}>
      {formatRelative(iso, now)}
    </time>
  );
}
