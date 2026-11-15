import { Link } from "react-router";
import { NewCount } from "../components/Announce.tsx";
import { RunnerRows } from "../components/RunnerRow.tsx";
import type { Live } from "../useLive.ts";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";

// The start page: the count of the items of each inbox page that need the user, a link to Events, and the runner row of each team.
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
      <NewCount list={questions.data} one="question" many="questions" words={["question that waits", "questions that wait"]} />
      <NewCount list={extractions.data} one="extraction" many="extractions" status="unfiled" />
      <NewCount list={asks.data} one="ask" many="asks" />
      <ul className="stack stack-loose dashboard">
        <li>
          <Link to="/inbox/routing">Routing</Link>
          <OpenCount name="Routing" state={sightings} />
        </li>
        <li>
          <Link to="/inbox/questions">Questions</Link>
          <OpenCount name="Questions" state={questions} words={["that waits", "that wait"]} />
        </li>
        <li>
          <Link to="/inbox/extractions">Extractions</Link>
          <OpenCount name="Extractions" state={extractions} />
        </li>
        <li>
          <Link to="/inbox/asks">Asks</Link>
          <OpenCount name="Asks" state={asks} />
        </li>
        <li>
          <Link to="/events">Events</Link>
        </li>
      </ul>
      <RunnerRows />
    </section>
  );
}

// The number of open items, or why it is not shown. The words after the number are for one item and for many:
// "open" when not given. The error texts are the ones of PageBody, with no error message:
// a failed first load alerts. The status is on the page before a refresh fails, so that a screen reader reads the
// change. The live regions start with the name of the line, so that a screen reader says which count failed.
function OpenCount({
  name,
  state: { data, error },
  words = ["open", "open"],
}: {
  name: string;
  state: Pick<Live<unknown[]>, "data" | "error">;
  words?: [one: string, many: string];
}) {
  if (data) {
    return (
      <>
        <span className="dashboard-count">
          {" "}
          {data.length} {words[data.length === 1 ? 0 : 1]}
        </span>
        {error && " "}
        <span className="state-error" role="status">
          {error && (
            <>
              <span className="visually-hidden">{name}: </span>Could not refresh. Showing the last data.
            </>
          )}
        </span>
      </>
    );
  }
  if (error) {
    return (
      <span className="dashboard-count state-error" role="alert">
        {" "}
        <span className="visually-hidden">{name}: </span>Could not load.
      </span>
    );
  }
  return null;
}
