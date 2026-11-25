import { ChevronRight } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useOpenQuestions } from "../openQuestions.tsx";
import { runnerDot, type RunnerDot } from "../runnerWarnings.ts";
import { useRunners, useTeams } from "../runners.tsx";
import { switchPath, useTeam } from "../team.tsx";
import { useNow } from "../useLive.ts";
import { FailedMark } from "./FailedMark.tsx";

// The words of each state of the dot, for the name of the link. unknown: before the load of the runners, after a
// failed load, which keeps an old list, and while the contract of the api is unknown.
const DOT_WORDS: Record<RunnerDot, string> = {
  online: "runner online",
  stopped: "runner stopped",
  contract: "runner stopped at a contract change",
  unknown: "runner state unknown",
};

// The shape of each state of the dot, so that the color is not the only sign of the state (WCAG 1.4.1).
const DOT_SHAPES: Record<RunnerDot, string> = {
  online: "dot",
  stopped: "ring",
  contract: "square",
  unknown: "dashed-ring",
};

const waitWords = (count: number) => (count === 1 ? "1 question waits" : `${count} questions wait`);

// The team of the pages, and a change of it: the teams of GET /runners, and the team of the page when the list does
// not have it. A button shows the links of the teams, as More of the nav does: the team changes only on a click or
// Enter on a link (WCAG 3.2.2). The links show the signals of each team apart (WT-874): the dot of the runner of each
// team, and the count of the questions that wait of each other team, from the shared load of the questions that wait
// with no team.
export function TeamSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  const runners = useTeams();
  const teams = runners.includes(team) ? runners : [...runners, team];
  const { pathname, search } = useLocation();
  const { live, contract } = useRunners();
  const questions = useOpenQuestions();
  const now = useNow();
  const known = live.data !== undefined && live.error === undefined;
  // Before the load of the questions, and after a failed load, which keeps an old list, the count is unknown.
  const countKnown = questions.data !== undefined && questions.error === undefined;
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
          {teams.map((t) => {
            const dot = known ? runnerDot(live.data!.find((r) => r.team === t), contract, now) : "unknown";
            const other = t !== team;
            const count = other && countKnown ? questions.data!.filter((q) => q.team === t).length : 0;
            const countWords = !other ? [] : !countKnown ? ["question count unknown"] : count > 0 ? [waitWords(count)] : [];
            const label = [t, ...countWords, DOT_WORDS[dot]].join(", ");
            return (
              <li key={t}>
                {/* The link of the team of the pages stays on the page. */}
                <Link
                  to={other ? switchPath(pathname, t) : pathname + search}
                  aria-current={t === team ? "true" : undefined}
                  aria-label={label}
                  title={label}
                  onClick={() => {
                    // The list and its links go away: the focus goes back to the button, not to the body (WCAG 2.4.3).
                    setOpen(false);
                    buttonRef.current?.focus();
                    onNavigate?.();
                  }}
                >
                  <span className={`runner-dot runner-dot-${dot}`} data-shape={DOT_SHAPES[dot]} aria-hidden="true" />
                  {t}
                  {count > 0 && (
                    <span className="count" aria-hidden="true">
                      {count}
                    </span>
                  )}
                  {other && questions.error && <FailedMark />}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
