import { NavLink } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const openCount = useOpenQuestions().data?.length ?? 0;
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
      <li>
        <NavLink to="/runs" onClick={onNavigate}>
          Runs
        </NavLink>
      </li>
      <li>
        <NavLink to="/decisions" onClick={onNavigate}>
          Decisions
        </NavLink>
      </li>
      <li>
        <NavLink to="/agents" onClick={onNavigate}>
          Agents
        </NavLink>
      </li>
    </ul>
  );
}
