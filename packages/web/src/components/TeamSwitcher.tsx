import { Link, useLocation } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";
import { runnerDot, type RunnerDot } from "../runnerWarnings.ts";
import { useRunners, useTeams } from "../runners.tsx";
import { switchPath, useTeam } from "../team.tsx";
import { useNow } from "../useLive.ts";

// The words of each state of the dot, for the name of the link. unknown: before the load of the runners, and after a
// failed load, which keeps an old list.
const DOT_WORDS: Record<RunnerDot | "unknown", string> = {
  online: "runner online",
  stopped: "runner stopped",
  contract: "runner stopped at a contract change",
  unknown: "runner state unknown",
};

const waitWords = (count: number) => (count === 1 ? "1 question waits" : `${count} questions wait`);

// The team of the pages, and a change of it: the teams of GET /runners, and the team of the page when the list does
// not have it. Only the signals of the switcher cross teams (WT-874): the dot of the runner of each team, and the count
// of the questions that wait of each other team, from the shared load of the questions that wait with no team.
export function TeamSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  const runners = useTeams();
  const teams = runners.includes(team) ? runners : [...runners, team];
  const { pathname } = useLocation();
  const { live, contract } = useRunners();
  const questions = useOpenQuestions().data;
  const now = useNow();
  const known = live.data !== undefined && live.error === undefined;
  return (
    <div className="team-switcher">
      {/* The team pickers of the pages have the label Team: the name of this one tells it apart, and starts with the
          word that shows. */}
      <span className="nav-title" aria-hidden="true">
        Team
      </span>
      <ul aria-label="Team of the pages">
        {teams.map((t) => {
          const dot = known ? runnerDot(live.data!.find((r) => r.team === t), contract, now) : "unknown";
          const count = t === team ? 0 : (questions?.filter((q) => q.team === t).length ?? 0);
          const label = [t, ...(count > 0 ? [waitWords(count)] : []), DOT_WORDS[dot]].join(", ");
          return (
            <li key={t}>
              <Link
                to={switchPath(pathname, t)}
                aria-current={t === team ? "true" : undefined}
                aria-label={label}
                title={label}
                onClick={onNavigate}
              >
                <span className={`runner-dot runner-dot-${dot}`} aria-hidden="true" />
                {t}
                {count > 0 && (
                  <span className="count" aria-hidden="true">
                    {count}
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
