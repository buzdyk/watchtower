import { ChevronRight } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { NavLink, useMatch } from "react-router";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenChats } from "../openChats.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { useOpenWatches } from "../openWatches.tsx";
import { inStage, STAGES, type Stage } from "../stages.ts";
import { teamPath, useTeam } from "../team.tsx";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";
import { Count } from "./Count.tsx";
import { FailedMark } from "./FailedMark.tsx";

const WATCH_STAGES = Object.keys(STAGES) as Stage[];

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const team = useTeam();
  // The links and the pages of the nav are under the team.
  const to = (path: string) => teamPath(team, path);
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  const extractions = useUnfiledExtractions();
  const asks = useOpenAsks();
  const watches = useOpenWatches();
  const chats = useOpenChats();
  // The questions of the user (Question.owner) apart from the questions that the overseer answers.
  const forUser = questions.data?.filter((q) => q.owner === "user").length ?? 0;
  const forOverseer = (questions.data?.length ?? 0) - forUser;
  const stageCount = (stage: Stage) => watches.data?.filter((w) => inStage(w, stage)).length ?? 0;
  // The side menu and the mobile menu both have the nav, so the id of the title is unique to each.
  const id = useId();
  // More is closed at the start, and open when the page is one of its pages, so the current link shows.
  const onMore = [useMatch(to("/watches/done")), useMatch(to("/events")), useMatch(to("/process"))].some((m) => m !== null);
  const [moreOpen, setMoreOpen] = useState(onMore);
  useEffect(() => {
    if (onMore) setMoreOpen(true);
  }, [onMore]);
  return (
    <ul className="nav-links">
      <li>
        <span className="nav-title" id={`${id}-inbox`}>
          Inbox
        </span>
        <ul className="nav-links nav-sub" aria-labelledby={`${id}-inbox`}>
          {/* Routing always shows: an item that comes after the load moves each item below it. */}
          <li>
            <NavLink to={to("/inbox/routing")} onClick={onNavigate}>
              Routing
              <Count value={sightings.data?.length ?? 0} variant="plain" />
              {/* A failed load shows the mark, also next to the count of the last load. */}
              {sightings.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to={to("/inbox/questions")} onClick={onNavigate}>
              Questions
              {/* The counts hold only the questions that wait, as on the Watches page: the questions of the user
                  apart from the questions of the overseer (Question.owner). */}
              <Count value={forUser} variant="plain-accent" word={forUser === 1 ? "that waits for you" : "that wait for you"} />
              <Count value={forOverseer} variant="plain" word={forOverseer === 1 ? "that waits for the overseer" : "that wait for the overseer"} />
              {questions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to={to("/inbox/extractions")} onClick={onNavigate}>
              Extractions
              <Count value={extractions.data?.length ?? 0} variant="plain" />
              {extractions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to={to("/inbox/asks")} onClick={onNavigate}>
              Asks
              <Count value={asks.data?.length ?? 0} variant="plain" />
              {asks.error && <FailedMark />}
            </NavLink>
          </li>
        </ul>
      </li>
      <li>
        <span className="nav-title" id={`${id}-watches`}>
          Watches
        </span>
        <ul className="nav-links nav-sub" aria-labelledby={`${id}-watches`}>
          {WATCH_STAGES.map((stage) => (
            <li key={stage}>
              <NavLink to={to(`/watches/${stage}`)} onClick={onNavigate}>
                {STAGES[stage].title}
                <Count value={stageCount(stage)} variant="plain" />
                {watches.error && <FailedMark />}
              </NavLink>
            </li>
          ))}
        </ul>
      </li>
      {/* A chat is not a watch (ADR 0038), so it has its own item, after the stages. Its page has the start button (ADR 0019). */}
      <li>
        <NavLink to={to("/chats")} onClick={onNavigate}>
          Chats
          <Count value={chats.data?.length ?? 0} variant="plain" />
          {chats.error && <FailedMark />}
        </NavLink>
      </li>
      {/* The ops page, the metrics and the settings, not for work on an issue: they go after the work, in a quieter color. */}
      <li className="nav-minor">
        <ul className="nav-links">
          <li>
            <NavLink to={to("/ops")} onClick={onNavigate}>
              Ops
            </NavLink>
          </li>
          <li>
            <NavLink to={to("/metrics")} onClick={onNavigate}>
              Metrics
            </NavLink>
          </li>
          <li>
            <NavLink to={to("/settings")} onClick={onNavigate}>
              Settings
            </NavLink>
          </li>
        </ul>
      </li>
      {/* The pages for a look back go last. They show after a click on More, or when one of them is open. */}
      <li>
        <button
          type="button"
          className="nav-title nav-toggle"
          aria-expanded={moreOpen}
          aria-controls={`${id}-more`}
          onClick={() => setMoreOpen((open) => !open)}
        >
          More
          <ChevronRight className="nav-toggle-icon" size={16} aria-hidden="true" focusable="false" />
        </button>
        {moreOpen && (
          <ul className="nav-links nav-sub" id={`${id}-more`} aria-label="More">
            <li>
              <NavLink to={to("/watches/done")} onClick={onNavigate}>
                Done
              </NavLink>
            </li>
            <li>
              <NavLink to={to("/events")} onClick={onNavigate}>
                Events
              </NavLink>
            </li>
            <li>
              <NavLink to={to("/process")} onClick={onNavigate}>
                Process
              </NavLink>
            </li>
          </ul>
        )}
      </li>
    </ul>
  );
}
