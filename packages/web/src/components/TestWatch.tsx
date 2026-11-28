import { Link } from "react-router";
import { type InProgressWatch, isCanceled, type Run, TEST_WATCH_FIRST_RUN } from "@watchtower/contract";
import { watchPath } from "../owner.ts";
import { PrLink } from "./PrLink.tsx";

// The watch of the test PR of the release checks (Watch.testPr, ADR 0027). The runner keeps it open, and makes a new
// watch when it is done.
export const TEST_WATCH_LABEL = "Release checks: test PR, keep open";

export function TestWatchBadge() {
  return <span className="badge badge-test-pr">{TEST_WATCH_LABEL}</span>;
}

// True for the first run of the test watch: it only holds the branch, and the api stops it at once as failed. Nothing
// failed. Each other failed run of the test watch is a failure.
export function holdsBranch(run: Pick<Run, "status" | "error">, testPr: boolean): boolean {
  return testPr && run.status === "failed" && run.error === TEST_WATCH_FIRST_RUN;
}

// The status of the newest run of an open test watch, when the user must see it: active, failed or waiting. The first
// run that only holds the branch, a done run and a canceled run show nothing: the stage pages do not show the test
// watch, so this line is the only place of its runs there.
function LatestRun({ watch }: { watch: InProgressWatch }) {
  const run = watch.latestRun;
  if (!run || run.status === "done" || isCanceled(run) || holdsBranch(run, watch.testPr)) return null;
  return (
    <span className={`badge badge-${run.status}`}>
      <span className="visually-hidden">Newest run </span>
      {run.kind ?? "run"} {run.status}
    </span>
  );
}

// One line above the watches of the stages: the open test watches, with no stage of their own.
export function TestWatchLine({ watches }: { watches: readonly InProgressWatch[] }) {
  const tests = watches.filter((w) => w.testPr);
  if (tests.length === 0) return null;
  return (
    <div role="group" className="card-meta test-watch-line" aria-label={TEST_WATCH_LABEL}>
      <TestWatchBadge />
      {tests.map((w) => (
        <span key={w.id}>
          <Link to={watchPath(w.id, w.team)}>{w.issue ?? "Watch"}</Link>
          {w.prUrl && (
            <>
              {" "}
              <PrLink url={w.prUrl} />
            </>
          )}{" "}
          <LatestRun watch={w} />
        </span>
      ))}
    </div>
  );
}

// The line of the watch page of the test watch.
export function TestWatchNote() {
  return (
    <p className="card-meta test-watch-note">
      <TestWatchBadge />
      <span>The runner keeps this watch open for the test PR of the release checks. When this watch is done, the runner makes a new watch.</span>
    </p>
  );
}
