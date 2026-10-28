import { useClient } from "../client.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";

// The line shows while the claim of the runner is stopped, and a line shows the Claude usage limit of the last
// report: the pause until the reset, or the reset time after it. A failed load does not look like a runner
// that claims runs: a failed first load alerts, and a failed refresh says that the line did not refresh. The
// lines then keep the last report.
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
  const limit = data.report?.usageLimit;
  if (!stop && !limit) {
    return error ? (
      <p className="checkout-state checkout-warn">
        <span role="status">Could not refresh the state of the claim of the runner.</span>
      </p>
    ) : null;
  }
  // The timers of the clock can stop (a hidden tab, a sleep), so the time uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  // The status is on the page before the refresh fails, so that a screen reader reads the change. The last
  // line has it.
  const refresh = (
    <>
      {error && " "}
      <span role="status">{error && "Could not refresh."}</span>
    </>
  );
  return (
    <>
      {limit && (
        <p className="checkout-state checkout-warn">
          {/* The runner can stop before the reset, and then no report clears the pause. The time is not relative,
              so the status does not change on each tick of the clock. */}
          <span role="status">
            {Date.parse(limit.resetsAt) > now ? (
              <>
                The runner is paused at a Claude usage limit until{" "}
                <time dateTime={limit.resetsAt}>{formatDate(limit.resetsAt)}</time>. Queued runs and answers wait.
              </>
            ) : (
              <>
                The Claude usage limit was due to reset{" "}
                <time dateTime={limit.resetsAt}>{formatDate(limit.resetsAt)}</time>.
              </>
            )}
          </span>
          {!stop && refresh}
        </p>
      )}
      {stop && (
        <p className="checkout-state checkout-warn">
          <span role="status">The runner stopped claiming runs: {stop.reason}. Queued runs wait.</span> Stopped{" "}
          <Time iso={stop.since} now={now} />. {Date.parse(stop.retryAt) > now ? "Next try" : "Next try was due"}{" "}
          <Time iso={stop.retryAt} now={now} />.{refresh}
        </p>
      )}
    </>
  );
}

function Time({ iso, now }: { iso: string; now: number }) {
  return (
    <time dateTime={iso} title={formatDate(iso)}>
      {formatRelative(iso, now)}
    </time>
  );
}
