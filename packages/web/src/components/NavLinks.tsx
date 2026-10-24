import { useId } from "react";
import { NavLink } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const openCount = useOpenQuestions().data?.length ?? 0;
  // The side menu and the mobile menu both have the nav, so the id of the title is unique to each.
  const id = useId();
  return (
    <ul className="nav-links">
      <li>
        <NavLink to="/" end onClick={onNavigate}>
          Inbox
          {openCount > 0 && (
            <>
              {" "}
              <span className="count">
                {openCount}
                <span className="visually-hidden"> open</span>
              </span>
            </>
          )}
        </NavLink>
      </li>
      {/* A title, not a link. Its lists are under it. */}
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
