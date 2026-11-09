import type { CheckoutReport } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";

// The runner reports each update of its primary checkout once a minute at most (ADR 0013). A report this
// old says that the runner does not check the checkout.
export const CHECKOUT_REPORT_MAX_AGE_MS = 5 * 60_000;

// Scoping runs and chats read the primary checkout. The line warns when it stays behind origin, and when
// the runner stops its reports. A failed load keeps the last report on the line. The status holds only
// the state, not the time of the check, which changes each minute.
export function CheckoutLine() {
  const client = useClient();
  const { data, error } = useLive(() => client.checkout.get(), topicsOf("checkout"));
  const clock = useNow(CLOCK_MS);
  if (!data) {
    return error ? (
      <p className="checkout-state checkout-warn" role="alert">
        Could not load the state of the checkout.
      </p>
    ) : null;
  }
  // The timers of the clock can stop (a hidden tab, a sleep), so the age uses the later of the clock
  // and the time now.
  const now = Math.max(clock, Date.now());
  const { report } = data;
  if (!report || now - Date.parse(report.reportedAt) >= CHECKOUT_REPORT_MAX_AGE_MS) {
    // A report can be old because the api does not answer. Then the line does not blame the runner.
    return (
      <p className="checkout-state checkout-warn">
        <span role="status">{error ? "Could not refresh the state of the checkout." : "No report from the runner."}</span>
        {report && (
          <>
            {" "}Last report: <ReportTime report={report} now={now} />.
          </>
        )}
      </p>
    );
  }
  // An unknown commit is words, not a commit, so it is not code.
  const commit = report.commit ? <code>{report.commit.slice(0, 7)}</code> : "an unknown commit";
  // The copy button is outside the status, so a copy does not change the text of the status.
  const copy = report.commit && <CopyButton text={report.commit} label="Copy SHA" quiet />;
  const origin = <code>origin/{report.base}</code>;
  if (report.status !== "skipped") {
    return (
      <p className="checkout-state copy-row">
        <span role="status">
          Checkout at {commit}, current with {origin}.
        </span>
        {copy}{" "}
        Checked <ReportTime report={report} now={now} />.
      </p>
    );
  }
  // A skip with no count (a failed fetch, or git could not count) does not say that the checkout is current.
  const { behind } = report;
  return (
    <p className="checkout-state checkout-warn copy-row">
      <span role="status">
        {behind ? (
          <>
            Checkout behind {origin} by {behind} commit{behind === 1 ? "" : "s"}
          </>
        ) : (
          <>
            Checkout at {commit}
            {behind === null && <>, count behind {origin} unknown</>}
          </>
        )}
        : not updated: {report.reason}.
      </span>
      {!behind && copy}{" "}
      Checked <ReportTime report={report} now={now} />.
    </p>
  );
}

// The time of a report of the runner, relative to now, with the date in the title.
export function ReportTime({ report, now }: { report: Pick<CheckoutReport, "reportedAt">; now: number }) {
  return (
    <time dateTime={report.reportedAt} title={formatDate(report.reportedAt)}>
      {formatRelative(report.reportedAt, now)}
    </time>
  );
}
