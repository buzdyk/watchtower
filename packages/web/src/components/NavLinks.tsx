import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { NavLink, useMatch } from "react-router";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenChats } from "../openChats.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { useOpenWatches } from "../openWatches.tsx";
import { STAGES, type Stage, stageOf } from "../stages.ts";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";
import { Count } from "./Count.tsx";
import { FailedMark } from "./FailedMark.tsx";

const WATCH_STAGES = Object.keys(STAGES) as Stage[];

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  const extractions = useUnfiledExtractions();
  const asks = useOpenAsks();
  const watches = useOpenWatches();
  const chats = useOpenChats();
  const waiting = questions.data?.length ?? 0;
  const stageCount = (stage: Stage) => watches.data?.filter((w) => stageOf(w) === stage).length ?? 0;
  // Routing shows only when it needs the user: open sightings or a failed load. On its page it stays, also at 0.
  const onRouting = useMatch("/inbox/routing") !== null;
  const showRouting = (sightings.data?.length ?? 0) > 0 || sightings.error !== undefined || onRouting;
  const routingLink = useRef<HTMLAnchorElement | null>(null);
  const routingHadFocus = useRef(false);
  const questionsLink = useRef<HTMLAnchorElement>(null);
  // React lets go of the ref before it takes the link out of the page, so the focus is still on the link here.
  // NavLink gives a new ref at each render, so React lets go of the ref and sets it again with the link still in
  // the page: each set clears the mark, and only a link that goes keeps it.
  const holdRouting = useCallback((link: HTMLAnchorElement | null) => {
    routingHadFocus.current = link === null && (routingLink.current?.contains(document.activeElement) ?? false);
    routingLink.current = link;
  }, []);
  // When Routing goes while it has the focus, the focus goes to Questions in this nav, not to the body of the page.
  useEffect(() => {
    if (showRouting || !routingHadFocus.current) return;
    routingHadFocus.current = false;
    questionsLink.current?.focus();
  }, [showRouting]);
  // The side menu and the mobile menu both have the nav, so the id of the title is unique to each.
  const id = useId();
  // More is closed at the start, and open when the page is one of its pages, so the current link shows.
  const onMore = [useMatch("/watches/done"), useMatch("/events"), useMatch("/process")].some((m) => m !== null);
  const [moreOpen, setMoreOpen] = useState(onMore);
  useEffect(() => {
    if (onMore) setMoreOpen(true);
  }, [onMore]);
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
          {showRouting && (
            <li>
              <NavLink ref={holdRouting} to="/inbox/routing" onClick={onNavigate}>
                Routing
                <Count value={sightings.data?.length ?? 0} variant="plain" />
                {/* A failed load shows the mark, also next to the count of the last load. */}
                {sightings.error && <FailedMark />}
              </NavLink>
            </li>
          )}
          <li>
            <NavLink ref={questionsLink} to="/inbox/questions" onClick={onNavigate}>
              Questions
              {/* The count holds only the questions that wait, as on the Watches page. */}
              <Count value={waiting} variant="plain" word={waiting === 1 ? "that waits" : "that wait"} />
              {questions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/extractions" onClick={onNavigate}>
              Extractions
              <Count value={extractions.data?.length ?? 0} variant="plain" />
              {extractions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/asks" onClick={onNavigate}>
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
              <NavLink to={`/watches/${stage}`} onClick={onNavigate}>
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
        <NavLink to="/chats" onClick={onNavigate}>
          Chats
          <Count value={chats.data?.length ?? 0} variant="plain" />
          {chats.error && <FailedMark />}
        </NavLink>
        {/* Each open chat by its title, newest first. A long title ends in an ellipsis, and its tooltip has all of it. */}
        {(chats.data?.length ?? 0) > 0 && (
          <ul className="nav-links nav-sub nav-chats" aria-label="Titles of the open chats">
            {chats.data!.map((chat) => (
              <li key={chat.id}>
                <NavLink to={`/chats/${encodeURIComponent(chat.id)}`} title={chat.title} onClick={onNavigate}>
                  <span className="nav-chat-title">{chat.title}</span>
                </NavLink>
              </li>
            ))}
          </ul>
        )}
      </li>
      {/* The ops page, the metrics and the settings, not for work on an issue: they go after the work, in a quieter color. */}
      <li className="nav-minor">
        <ul className="nav-links">
          <li>
            <NavLink to="/ops" onClick={onNavigate}>
              Ops
            </NavLink>
          </li>
          <li>
            <NavLink to="/metrics" onClick={onNavigate}>
              Metrics
            </NavLink>
          </li>
          <li>
            <NavLink to="/settings" onClick={onNavigate}>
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
              <NavLink to="/watches/done" onClick={onNavigate}>
                Done
              </NavLink>
            </li>
            <li>
              <NavLink to="/events" onClick={onNavigate}>
                Events
              </NavLink>
            </li>
            <li>
              <NavLink to="/process" onClick={onNavigate}>
                Process
              </NavLink>
            </li>
          </ul>
        )}
      </li>
    </ul>
  );
}
