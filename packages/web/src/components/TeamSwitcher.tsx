import { useLocation, useNavigate } from "react-router";
import { useTeams } from "../runners.tsx";
import { switchPath, useTeam } from "../team.tsx";

// The team of the pages, and a change of it: the teams of GET /runners, and the team of the page when the list does
// not have it.
export function TeamSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  const runners = useTeams();
  const teams = runners.includes(team) ? runners : [...runners, team];
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <div className="team-switcher">
      {/* The team pickers of the pages have the label Team: the name of this one tells it apart, and starts with the
          word that shows. */}
      <span aria-hidden="true">Team</span>
      <select
        aria-label="Team of the pages"
        value={team}
        onChange={(e) => {
          void navigate(switchPath(pathname, e.target.value));
          onNavigate?.();
        }}
      >
        {teams.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </div>
  );
}
