import { Wrench } from "lucide-react";
import { useCallback, useEffect, useId, useRef } from "react";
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
import { StartWatchDialog } from "./StartWatchDialog.tsx";

const WATCH_STAGES = Object.keys(STAGES) as Stage[];

export function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  const extractions = useUnfiledExtractions();
  const asks = useOpenAsks();
  const watches = useOpenWatches();
  const chats = useOpenChats();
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
                <Count value={sightings.data?.length ?? 0} />
                {/* A failed load shows the mark, also next to the count of the last load. */}
                {sightings.error && <FailedMark />}
              </NavLink>
            </li>
          )}
          <li>
            <NavLink ref={questionsLink} to="/inbox/questions" onClick={onNavigate}>
              Questions
              <Count value={questions.data?.length ?? 0} />
              {questions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/extractions" onClick={onNavigate}>
              Extractions
              <Count value={extractions.data?.length ?? 0} />
              {extractions.error && <FailedMark />}
            </NavLink>
          </li>
          <li>
            <NavLink to="/inbox/asks" onClick={onNavigate}>
              Asks
              <Count value={asks.data?.length ?? 0} />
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
                {/* The counts of the watches are information, not alerts: plain numbers, not the bubble of the inbox. */}
                <Count value={stageCount(stage)} variant="plain" />
                {watches.error && <FailedMark />}
              </NavLink>
            </li>
          ))}
        </ul>
      </li>
      {/* A chat is not a watch, so it has its own item, with the start button (ADR 0038). */}
      <li className="nav-link-row">
        <NavLink to="/chats" onClick={onNavigate}>
          Chats
          <Count value={chats.data?.length ?? 0} variant="plain" />
          {chats.error && <FailedMark />}
        </NavLink>
        <StartWatchDialog onNavigate={onNavigate} />
      </li>
      {/* The pages for a look back and the ops page, not for work on an issue: they go last, in a quieter color. */}
      <li className="nav-minor">
        <ul className="nav-links">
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
          <li>
            <NavLink to="/bundles" onClick={onNavigate}>
              Bundles
            </NavLink>
          </li>
          <li>
            <NavLink to="/settings" onClick={onNavigate}>
              Settings
            </NavLink>
          </li>
          <li>
            <NavLink to="/ops" onClick={onNavigate}>
              <span className="nav-icon-label">
                <Wrench size={16} aria-hidden="true" focusable="false" />
                Ops
              </span>
            </NavLink>
          </li>
        </ul>
      </li>
    </ul>
  );
}
