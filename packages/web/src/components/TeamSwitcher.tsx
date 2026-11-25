import { ChevronRight } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useTeams } from "../runners.tsx";
import { switchPath, useTeam } from "../team.tsx";

// The team of the pages, and a change of it: the teams of GET /runners, and the team of the page when the list does
// not have it. A button shows the links of the teams, as More of the nav does: the team changes only on a click or
// Enter on a link (WCAG 3.2.2).
export function TeamSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  const runners = useTeams();
  const teams = runners.includes(team) ? runners : [...runners, team];
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  // The side menu and the mobile menu both have the switcher, so the id of the list is unique to each.
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="team-switcher">
      {/* The team pickers of the pages have the label Team: the name of this one tells it apart, and starts with the
          word that shows. */}
      <button
        ref={buttonRef}
        type="button"
        className="team-switcher-button"
        aria-expanded={open}
        aria-controls={`${id}-teams`}
        aria-label={`Team of the pages: ${team}`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="team-switcher-word">Team</span>
        <span className="team-switcher-team">{team}</span>
        <ChevronRight className="nav-toggle-icon" size={16} aria-hidden="true" focusable="false" />
      </button>
      {open && (
        <ul className="nav-links nav-sub" id={`${id}-teams`} aria-label="Teams">
          {teams.map((t) => (
            <li key={t}>
              <Link
                to={switchPath(pathname, t)}
                aria-current={t === team ? "true" : undefined}
                onClick={() => {
                  // The list and its links go away: the focus goes back to the button, not to the body (WCAG 2.4.3).
                  // The mobile menu then moves it to its Menu button.
                  setOpen(false);
                  buttonRef.current?.focus();
                  onNavigate?.();
                }}
              >
                {t}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
