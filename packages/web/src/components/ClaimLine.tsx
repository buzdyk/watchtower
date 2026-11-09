import { useClient } from "../client.tsx";
import { useNow, useLive } from "../useLive.ts";
import { Time } from "./Time.tsx";
import { topicsOf } from "../topics.ts";

// The line shows while the claim of the runner is stopped, and a line shows the Claude usage limit of the last
// report: the pause until the reset, or the reset time after it. A failed load does not look like a runner
// that claims runs: a failed first load alerts, and a failed refresh says that the line did not refresh. The
// lines then keep the last report.
export function ClaimLine() {
  const client = useClient();
  const { data, error } = useLive(() => client.runner.get(), topicsOf("runner"));
  const now = useNow();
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
  // The status is on the page before the refresh fails, so that a screen reader reads the change. The last
  // line has it.
  const refresh = (
    <>
      {error && " "}
      <span role="status">{error && "Could not refresh."}</span>
    </>
  );
  const paused = !!limit && Date.parse(limit.resetsAt) > now;
  return (
    <>
      {limit && (
        <p className="checkout-state checkout-warn">
          {/* The runner can stop before the reset, and then no report clears the pause. The time is outside the
              status, so the status does not change on each tick of the clock. */}
          <span role="status">
            {paused
              ? "The runner is paused at a Claude usage limit. Queued runs and answers wait."
              : "The Claude usage limit was due to reset."}
          </span>{" "}
          {paused ? "Resets" : "Reset"} <Time at={limit.resetsAt} />.
          {!stop && refresh}
        </p>
      )}
      {stop && (
        <p className="checkout-state checkout-warn">
          <span role="status">The runner stopped claiming runs: {stop.reason}. Queued runs wait.</span> Stopped{" "}
          <Time at={stop.since} />. {Date.parse(stop.retryAt) > now ? "Next try" : "Next try was due"}{" "}
          <Time at={stop.retryAt} />.{refresh}
        </p>
      )}
    </>
  );
}
