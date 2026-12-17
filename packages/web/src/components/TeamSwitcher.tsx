import { ChevronRight } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useClient } from "../client.tsx";
import { runnerDot, type RunnerDot } from "../runnerWarnings.ts";
import { useRunners, useTeams } from "../runners.tsx";
import { switchPath, useTeam } from "../team.tsx";
import { topicsOf } from "../topics.ts";
import { liveKey, useLive, useNow } from "../useLive.ts";
import { FailedMark } from "./FailedMark.tsx";
import { Modal } from "./Modal.tsx";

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

// The words of a team with no runner report: a new team before the first report of its runner. It is not a stopped
// runner.
export const NO_RUNNER = "no runner yet";

const waitWords = (count: number) => (count === 1 ? "1 question waits" : `${count} questions wait`);

// The name of the closed button: the team, then the summary of the other teams, so that their signals show while the
// dialog is closed (WT-874). Nothing is in the summary when no question of another team is open and each other
// runner is online.
export const switcherName = (team: string, questions: number, stopped: number): string => {
  const parts = [
    ...(questions > 0 ? [questions === 1 ? "1 open question" : `${questions} open questions`] : []),
    ...(stopped > 0 ? [stopped === 1 ? "1 stopped runner" : `${stopped} stopped runners`] : []),
  ];
  return parts.length === 0 ? `Team ${team}` : `Team ${team}. ${parts.join(" and ")} in other teams`;
};

// The team of the pages, and a change of it: the teams of GET /teams, and the team of the page when the list does
// not have it. A team with no runner report shows "no runner yet" in place of the dot. A button opens a modal dialog
// with the links of the teams: the team changes only on a click or Enter on a link (WCAG 3.2.2). The links show the
// signals of each team apart: the dot of the runner of each team, and the count of the questions that wait of each
// other team, from a load of the questions that wait with no team. The shared load of the questions that wait has
// only the team of the pages, so the switcher has its own load.
export function TeamSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  const rows = useTeams();
  const teams = rows.includes(team) ? rows : [...rows, team];
  const { pathname, search } = useLocation();
  const { live, contract } = useRunners();
  const client = useClient();
  const questions = useLive(() => client.questions.list({ waits: true }), topicsOf("questions"), liveKey("waitingQuestions"));
  const now = useNow();
  const known = live.data !== undefined && live.error === undefined;
  // After a failed load, which keeps an old list, the count is unknown. It is unknown also before the load on a first
  // mount. On a later mount, the saved list (useLive) gives the count until the load ends.
  const countKnown = questions.data !== undefined && questions.error === undefined;
  const dotOf = (t: string): RunnerDot => (known ? runnerDot(live.data!.find((r) => r.team === t), contract, now) : "unknown");
  // A team of GET /teams that GET /runners does not list, after a load with no error: no runner report yet. The team of
  // the page with no row, for example of the watch of a deleted team, stays a stopped runner.
  const noRunner = (t: string) => known && rows.includes(t) && !live.data!.some((r) => r.team === t);
  const others = teams.filter((t) => t !== team);
  // The summary of the closed button. It counts only what loaded: before a load and after a failed load, it has no part
  // of that load. Each runner that is not online counts as stopped, the unknown state of a known contract included. A
  // team with no runner report does not count.
  const otherQuestions = countKnown ? questions.data!.filter((q) => q.team !== team).length : 0;
  const stoppedRunners = known ? others.filter((t) => !noRunner(t) && dotOf(t) !== "online").length : 0;
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The dialog and its links go away: the focus goes back to the button, not to the body (WCAG 2.4.3).
  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);
  return (
    <div className="team-switcher">
      {/* The name starts with the words that show, the word Team and the team, then the summary of the other teams. */}
      <button
        ref={buttonRef}
        type="button"
        className="team-switcher-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={switcherName(team, otherQuestions, stoppedRunners)}
        onClick={() => setOpen(true)}
      >
        <span className="team-switcher-word">Team</span>
        <span className="team-switcher-team">{team}</span>
        {otherQuestions > 0 && (
          <span className="count" aria-hidden="true">
            {otherQuestions}
          </span>
        )}
        {stoppedRunners > 0 && <span className="runner-dot runner-dot-stopped" data-shape="ring" aria-hidden="true" />}
        <ChevronRight className="nav-toggle-icon" size={16} aria-hidden="true" focusable="false" />
      </button>
      {open && (
        <Modal title="Teams" onClose={close} focusFirst='a[aria-current="true"]' className="modal-small team-dialog">
          <ul className="nav-links">
            {teams.map((t) => {
              const dot = dotOf(t);
              const none = noRunner(t);
              const other = t !== team;
              const count = other && countKnown ? questions.data!.filter((q) => q.team === t).length : 0;
              const countWords = !other ? [] : !countKnown ? ["question count unknown"] : count > 0 ? [waitWords(count)] : [];
              const label = [t, ...countWords, none ? NO_RUNNER : DOT_WORDS[dot]].join(", ");
              return (
                <li key={t}>
                  {/* The link of the team of the pages stays on the page. */}
                  <Link
                    to={other ? switchPath(pathname, t) : pathname + search}
                    aria-current={t === team ? "true" : undefined}
                    aria-label={label}
                    title={label}
                    onClick={() => {
                      close();
                      onNavigate?.();
                    }}
                  >
                    {none ? (
                      <span className="runner-dot" aria-hidden="true" />
                    ) : (
                      <span className={`runner-dot runner-dot-${dot}`} data-shape={DOT_SHAPES[dot]} aria-hidden="true" />
                    )}
                    {t}
                    {none && (
                      <span className="team-switcher-none" aria-hidden="true">
                        {NO_RUNNER}
                      </span>
                    )}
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
        </Modal>
      )}
    </div>
  );
}
