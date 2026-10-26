import { useId } from "react";
import { NavLink } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { STAGES, type Stage } from "../pages/WatchesPage.tsx";
import { Count } from "./Count.tsx";
import { FailedMark } from "./FailedMark.tsx";
import { StartWatchDialog } from "./StartWatchDialog.tsx";

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  // The side menu and the mobile menu both have the nav, so the id of the title is unique to each.
  const id = useId();
  return (
    <ul className="nav-links">
      <li>
        <NavLink to="/" end onClick={onNavigate}>
          Dashboard
        </NavLink>
      </li>
      <li>
        <span className="nav-title" id={`${id}-inbox`}>
          Inbox
        </span>
        <ul className="nav-links nav-sub" aria-labelledby={`${id}-inbox`}>
          <li>
            <NavLink to="/inbox/routing" onClick={onNavigate}>
              Routing
              <Count value={sightings.data?.length ?? 0} />
              {/* A failed load shows the mark, also next to the count of the last load. */}
              {sightings.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/questions" onClick={onNavigate}>
              Questions
              <Count value={questions.data?.length ?? 0} />
              {questions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/events" onClick={onNavigate}>
              Events
            </NavLink>
          </li>
        </ul>
      </li>
      <li>
        <div className="nav-title-row">
          <span className="nav-title" id={`${id}-watches`}>
            Watches
          </span>
          <StartWatchDialog onNavigate={onNavigate} />
        </div>
        <ul className="nav-links nav-sub" aria-labelledby={`${id}-watches`}>
          {(Object.keys(STAGES) as Stage[]).map((stage) => (
            <li key={stage}>
              <NavLink to={`/watches/${stage}`} onClick={onNavigate}>
                {STAGES[stage].title}
              </NavLink>
            </li>
          ))}
          <li>
            <NavLink to="/watches/done" onClick={onNavigate}>
              Done
            </NavLink>
          </li>
        </ul>
      </li>
    </ul>
  );
}
