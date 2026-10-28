import { useClient } from "../client.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";

// The line shows while the claim of the runner is stopped. A failed load does not look like a runner
// that claims runs: a failed first load alerts, and a failed refresh says that the line did not refresh.
// The line then keeps the last stop.
export function ClaimLine() {
  const client = useClient();
  const { data, error } = useLive(() => client.runner.get(), topicsOf("runner"));
  const clock = useNow(CLOCK_MS);
  if (!data) {
    return error ? (
      <p className="checkout-state checkout-warn" role="alert">
        Could not load the state of the claim of the runner.
      </p>
    ) : null;
  }
  const stop = data.report?.claimStop;
  if (!stop) {
    return error ? (
      <p className="checkout-state checkout-warn">
        <span role="status">Could not refresh the state of the claim of the runner.</span>
      </p>
    ) : null;
  }
  // The timers of the clock can stop (a hidden tab, a sleep), so the time uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const due = Date.parse(stop.retryAt) > now ? "Next try" : "Next try was due";
  return (
    <p className="checkout-state checkout-warn">
      <span role="status">The runner stopped claiming runs: {stop.reason}. Queued runs wait.</span> Stopped{" "}
      <Time iso={stop.since} now={now} />. {due} <Time iso={stop.retryAt} now={now} />.{error && " "}
      {/* The status is on the page before the refresh fails, so that a screen reader reads the change. */}
      <span role="status">{error && "Could not refresh."}</span>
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
