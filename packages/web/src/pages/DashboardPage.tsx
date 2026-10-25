import { Link } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";

// A basic start page: one line for each inbox page.
export function DashboardPage() {
  const sightings = useOpenSightings().data;
  const questions = useOpenQuestions().data;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Dashboard
      </h1>
      <ul className="stack dashboard">
        <li>
          <Link to="/inbox/routing">Routing</Link>
          {sightings && <span className="dashboard-count"> {sightings.length} open</span>}
        </li>
        <li>
          <Link to="/inbox/questions">Questions</Link>
          {questions && <span className="dashboard-count"> {questions.length} open</span>}
        </li>
        <li>
          <Link to="/inbox/events">Events</Link>
        </li>
      </ul>
    </section>
  );
}
