import { useId } from "react";
import { NavLink } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { Count } from "./Count.tsx";

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const sightings = useOpenSightings().data?.length ?? 0;
  const questions = useOpenQuestions().data?.length ?? 0;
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
              <Count value={sightings} />
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/questions" onClick={onNavigate}>
              Questions
              <Count value={questions} />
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
        <span className="nav-title" id={`${id}-watches`}>
          Watches
        </span>
        <ul className="nav-links nav-sub" aria-labelledby={`${id}-watches`}>
          <li>
            <NavLink to="/watches" end onClick={onNavigate}>
              In progress
            </NavLink>
          </li>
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
