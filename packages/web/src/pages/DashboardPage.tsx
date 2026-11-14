import { Link } from "react-router";
import { NewCount } from "../components/Announce.tsx";
import { RunnerRows } from "../components/RunnerRow.tsx";
import type { Live } from "../useLive.ts";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";

// A basic start page: one line for each inbox page and the events, and one row for each team runner: its repo, lease
// and version, the state of its primary checkout, the free space of its disks, and a warning when it stopped claiming
// runs.
export function DashboardPage() {
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  const extractions = useUnfiledExtractions();
  const asks = useOpenAsks();
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Dashboard
      </h1>
      <NewCount list={sightings.data} one="sighting" many="sightings" />
      <NewCount list={questions.data} one="question" many="questions" />
      <NewCount list={extractions.data} one="extraction" many="extractions" status="unfiled" />
      <NewCount list={asks.data} one="ask" many="asks" />
      <ul className="stack stack-loose dashboard">
        <li>
          <Link to="/inbox/routing">Routing</Link>
          <OpenCount state={sightings} />
        </li>
        <li>
          <Link to="/inbox/questions">Questions</Link>
          <OpenCount state={questions} />
        </li>
        <li>
          <Link to="/inbox/extractions">Extractions</Link>
          <OpenCount state={extractions} />
        </li>
        <li>
          <Link to="/inbox/asks">Asks</Link>
          <OpenCount state={asks} />
        </li>
        <li>
          <Link to="/events">Events</Link>
        </li>
      </ul>
      <RunnerRows />
    </section>
  );
}

// The number of open items, or why it is not shown. The error texts are the ones of PageBody, with no error message:
// a failed first load alerts. The status is on the page before a refresh fails, so that a screen reader reads the
// change.
function OpenCount({ state: { data, error } }: { state: Pick<Live<unknown[]>, "data" | "error"> }) {
  if (data) {
    return (
      <>
        <span className="dashboard-count"> {data.length} open</span>
        {error && " "}
        <span className="state-error" role="status">
          {error && "Could not refresh. Showing the last data."}
        </span>
      </>
    );
  }
  if (error) {
    return (
      <span className="dashboard-count state-error" role="alert">
        {" "}Could not load.
      </span>
    );
  }
  return null;
}
