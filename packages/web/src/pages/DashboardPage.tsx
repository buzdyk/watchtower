import { Link } from "react-router";
import { NewCount } from "../components/Announce.tsx";
import { CheckoutLine } from "../components/CheckoutLine.tsx";
import { ClaimLine } from "../components/ClaimLine.tsx";
import { DiskLine } from "../components/DiskLine.tsx";
import { LiveScene } from "../components/LiveScene.tsx";
import type { Live } from "../useLive.ts";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";

// A basic start page: the scene of the live work, one line for each inbox page and the events, the state of the
// primary checkout of the runner, the free space of its disks, and a warning when the runner stopped claiming runs.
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
      <LiveScene />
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
      <CheckoutLine />
      <DiskLine />
      <ClaimLine />
    </section>
  );
}

// The number of open items, or why it is not shown. The error text is the one of PageBody, with no error message.
function OpenCount({ state: { data, error } }: { state: Pick<Live<unknown[]>, "data" | "error"> }) {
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
