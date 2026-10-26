import { Link } from "react-router";
import type { CheckoutReport } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { type Polled, REFRESH_MS, useNow, usePolling } from "../usePolling.ts";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";

// A basic start page: one line for each inbox page, and the state of the primary checkout of the runner.
export function DashboardPage() {
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Dashboard
      </h1>
      <ul className="stack dashboard">
        <li>
          <Link to="/inbox/routing">Routing</Link>
          <OpenCount state={sightings} />
        </li>
        <li>
          <Link to="/inbox/questions">Questions</Link>
          <OpenCount state={questions} />
        </li>
        <li>
          <Link to="/inbox/events">Events</Link>
        </li>
      </ul>
      <CheckoutLine />
    </section>
  );
}

// The number of open items, or why it is not shown. The error text is the one of PageBody, with no error message.
function OpenCount({ state: { data, error } }: { state: Pick<Polled<unknown[]>, "data" | "error"> }) {
  if (data) {
    return (
      <>
        <span className="dashboard-count"> {data.length} open</span>
        {error && (
          <span className="state-error" role="status">
            {" "}Could not refresh. Showing the last data.
          </span>
        )}
      </>
    );
  }
  if (error) {
    return (
      <span className="dashboard-count state-error" role="status">
        {" "}Could not load.
      </span>
    );
  }
  return null;
}

// The runner reports each update of its primary checkout once a minute at most (ADR 0013). A report this
// old says that the runner does not check the checkout.
export const CHECKOUT_REPORT_MAX_AGE_MS = 5 * 60_000;

// Scoping runs and chats read the primary checkout. The line warns when it stays behind origin, and when
// the runner stops its reports. A failed load keeps the last report on the line.
function CheckoutLine() {
  const client = useClient();
  const { data, error } = usePolling(() => client.checkout.get(), REFRESH_MS);
  const clock = useNow(REFRESH_MS);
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
    return (
      <p className="checkout-state checkout-warn">
        No report from the runner.
        {report && (
          <>
            {" "}Last report: <ReportTime report={report} now={now} />.
          </>
        )}
      </p>
    );
  }
  const commit = report.commit?.slice(0, 7) ?? "an unknown commit";
  const origin = `origin/${report.base}`;
  if (report.status !== "skipped") {
    return (
      <p className="checkout-state">
        Checkout at <code>{commit}</code>, current with {origin}. Checked <ReportTime report={report} now={now} />.
      </p>
    );
  }
  const behind = report.behind ? `behind ${origin} by ${report.behind} commit${report.behind === 1 ? "" : "s"}` : null;
  return (
    <p className="checkout-state checkout-warn">
      {behind ? `Checkout ${behind}` : <>Checkout at <code>{commit}</code></>}: not updated: {report.reason}. Checked{" "}
      <ReportTime report={report} now={now} />.
    </p>
  );
}

function ReportTime({ report, now }: { report: CheckoutReport; now: number }) {
  return (
    <time dateTime={report.reportedAt} title={formatDate(report.reportedAt)}>
      {formatRelative(report.reportedAt, now)}
    </time>
  );
}
