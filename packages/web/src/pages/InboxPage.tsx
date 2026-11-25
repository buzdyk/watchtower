import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useSearchParams } from "react-router";
import { Actor, type FeedEvent, type Question, type Sighting } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { NewCount } from "../components/Announce.tsx";
import { DiskHold } from "../components/DiskHold.tsx";
import { teamOfIssue, useTeams } from "../runners.tsx";
import { NotifyButton } from "../questionAlerts.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PrIconLink, WatchIconLink } from "../components/IconLinks.tsx";
import { PageBody, PageState } from "../components/PageBody.tsx";
import { useLive } from "../useLive.ts";
import { Time } from "../components/Time.tsx";
import { topicsOf } from "../topics.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { type Focus, SightingCard } from "./SightingCard.tsx";
import { ownerPath, teamOf, watchPath } from "../owner.ts";

// Moves the focus when a row leaves a list page. The focus goes to the next row, or to the
// previous row when the row was the last, or to the page title when no row is left. `focus`
// names the row that gets the focus, or "title" for the page title. Each move makes a new object,
// so the focus moves also when the target is the same as before.
//
// A load can change the list while an action is in flight. The next row comes from the latest
// list. The focus moves only when it is in the leaving row or on the page body: the user can be in
// another row while the action is in flight. When a load took the row out before the action
// ended, the focus does not move. Call `leave` before the row goes out of the list.
function useFocusAfterLeave<T>(list: T[] | undefined, idOf: (item: T) => string) {
  const [focus, setFocus] = useState<Focus | null>(null);
  useEffect(() => {
    if (focus?.target === "title") document.getElementById("page-title")?.focus();
  }, [focus]);
  const latest = useRef(list);
  useLayoutEffect(() => {
    latest.current = list;
  }, [list]);
  const leave = (id: string, card: HTMLElement | null) => {
    const open = latest.current ?? [];
    const at = open.findIndex((item) => idOf(item) === id);
    const active = document.activeElement;
    const inCard = active === null || active === document.body || (card?.contains(active) ?? false);
    if (at !== -1 && inCard) {
      const next = open[at + 1] ?? open[at - 1];
      setFocus({ target: next ? idOf(next) : "title" });
    }
  };
  return { focus, leave };
}

// The open sightings wait for a decision of the user.
export function RoutingPage() {
  const state = useOpenSightings();
  // The rows with a message that was not sent. A load does not take them out: the user closes them.
  const [kept, setKept] = useState<Sighting[]>([]);
  // The rows with a message in the box and no decision in flight. When a load does not have the
  // sighting, the row stays with the message, so that the user can copy it. The user closes it.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Sighting>>(new Map());
  // The order of the last list on the page. Sightings with the same createdAt keep this order, so a
  // kept row does not move when a load does not have it. A new sighting goes first among them, as in
  // the api.
  const order = useRef<string[]>([]);
  const place = (s: Sighting) => order.current.indexOf(s.id);
  const open = new Set(state.data?.map((s) => s.id));
  const shown = state.data && [
    ...state.data,
    ...[...kept, ...drafts.values()].filter((k, at, all) => !open.has(k.id) && all.findIndex((o) => o.id === k.id) === at),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || place(a) - place(b));
  useLayoutEffect(() => {
    if (shown) order.current = shown.map((s) => s.id);
  });
  const { focus, leave } = useFocusAfterLeave(shown, (s) => s.id);
  const draft = (sighting: Sighting, held: boolean) =>
    setDrafts((map) => {
      if (map.has(sighting.id) === held) return map;
      const next = new Map(map);
      if (held) next.set(sighting.id, sighting);
      else next.delete(sighting.id);
      return next;
    });
  // A decided sighting leaves the page at once. A watch it started shows on the next load.
  const decided = (sighting: Sighting, card: HTMLElement | null) => {
    leave(sighting.id, card);
    setKept((list) => list.filter((s) => s.id !== sighting.id));
    draft(sighting, false);
    state.update((sightings) => sightings.filter((s) => s.id !== sighting.id));
  };
  const keep = (sighting: Sighting) => setKept((list) => [...list.filter((s) => s.id !== sighting.id), sighting]);
  return (
    <PageBody
      title="Routing"
      state={{ ...state, data: shown }}
      empty="No open sightings."
      intro={
        <>
          <LastSync />
          <NewCount list={state.data} one="sighting" many="sightings" />
        </>
      }
    >
      {(list) => (
        <ul className="stack">
          {list.map((s) => (
            <li key={s.id}>
              <SightingCard
                sighting={s}
                open={open.has(s.id)}
                focus={focus?.target === s.id ? focus : null}
                onDecided={decided}
                onKeep={keep}
                onDraft={draft}
              />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

// The sightings come from the copy of the Linear issues. The runner of each team syncs the issues of its team, and the
// page lists the sightings of each team: so each team of GET /runners has its line, with the name of the team. When
// every sync of a team fails, its line stays old, so the user can see that the copy of that team is stale.
function LastSync() {
  const teams = useTeams();
  return (
    <div className="last-syncs">
      {teams.map((team) => (
        <TeamSync key={team} team={team} />
      ))}
    </div>
  );
}

// The last sync of one team. A failed load keeps the last time on the line. The age grows with the clock of the page,
// also when a load does not end.
function TeamSync({ team }: { team: string }) {
  const client = useClient();
  const { data, error } = useLive(() => client.issues.syncStatus({ team }), topicsOf("syncStatus"));
  if (!data) {
    return error ? (
      <p className="last-sync" role="alert">
        Could not load the time of the last issue sync of {team}.
      </p>
    ) : null;
  }
  const at = data.lastSyncAt;
  return (
    <p className="last-sync">
      {at ? (
        <>
          Last issue sync of {team}: <Time at={at} />.
        </>
      ) : (
        `No successful issue sync of ${team} recorded yet.`
      )}
    </p>
  );
}

// A question that waits, with the watch of its run. Its messages are on the watch page.
type OpenQuestion = { question: Question; watchId: string | null };

// The questions that wait, newest first. The user answers each one in its row, or on the page of its
// watch. The list comes from the shared load of the questions that wait, so the page and the count in the
// nav show the same list. The runs give the watch of each question, for the link to the watch page. A
// failed load of the runs does not fail the page: a question with no loaded run shows no link to a
// watch. A question answered on the watch page leaves the page on the next load.
export function QuestionsPage() {
  const client = useClient();
  const shared = useOpenQuestions();
  const runs = useLive(() => client.runs.list(), topicsOf("runs"));
  const watchFor = new Map(runs.data?.map((r) => [r.id, r.watchId] as const));
  const shown = shared.data
    ?.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((question): OpenQuestion => ({ question, watchId: watchFor.get(question.runId) ?? null }));
  const { focus, leave } = useFocusAfterLeave(shown, (q) => q.question.id);
  // An answered question leaves the page at once. So does a 409: the question is already answered.
  const gone = (question: Question, card: HTMLElement | null) => {
    leave(question.id, card);
    shared.update((list) => list.filter((q) => q.id !== question.id));
  };
  return (
    <PageBody
      title="Questions"
      state={{ ...shared, data: shown }}
      empty="No questions that wait."
      intro={
        <>
          <NotifyButton />
          <NewCount list={shared.data} one="question" many="questions" words={["question that waits", "questions that wait"]} />
          {/* The status is in the page before the holds, so a screen reader reads a line when its hold starts.
              A hold loads the disks of its team only while the team has a question that waits: with none, no answer of
              the team waits. */}
          <div role="status">{shown && <QuestionHolds shown={shown} />}</div>
        </>
      }
    >
      {(list) => (
        <ul className="stack">
          {list.map(({ question, watchId }) => (
            <li key={question.id}>
              <QuestionCard
                question={question}
                withTime
                onAnswered={gone}
                onGone={gone}
                focus={focus?.target === question.id ? focus : null}
                // A question with no issue has its "Watch" text link to the same page, so it gets no icon.
                links={
                  watchId &&
                  question.issue && (
                    <WatchIconLink to={watchPath(watchId, teamOf(question.issue))} label="Open the watch" size={14} />
                  )
                }
              />
            </li>
          ))}
        </ul>
      )}
    </PageBody>
  );
}

// The team of each loaded watch, or "failed" after a failed load of the watches.
type WatchTeams = Map<string, string> | "failed";

// The disk hold of each team that has an open question: an answer waits on the disks of the runner of the team of its
// watch (ADR 0033). The key of a question gives its team. A question with no issue is of an ops or a check run, so the
// page loads the watches for its team, only while such a question is open. The holds stay in one place, so the start or
// the end of the watches load does not remove a line and show it again.
function QuestionHolds({ shown }: { shown: OpenQuestion[] }) {
  const [watchTeams, setWatchTeams] = useState<WatchTeams | null>(null);
  const noIssue = shown.some((q) => !q.question.issue);
  return (
    <>
      {noIssue && <WatchTeamsLoad onLoad={setWatchTeams} />}
      <Holds shown={shown} watchTeams={watchTeams} />
    </>
  );
}

// The load ends with the last question with no issue, and its teams go: a new such question waits for a new load.
function WatchTeamsLoad({ onLoad }: { onLoad: (teams: WatchTeams | null) => void }) {
  const client = useClient();
  const { data, error } = useLive(() => client.watches.list(), topicsOf("watches"));
  useEffect(() => {
    if (data) onLoad(new Map(data.map((w) => [w.id, w.team] as const)));
    else if (error) onLoad("failed");
  }, [data, error, onLoad]);
  useEffect(() => () => onLoad(null), [onLoad]);
  return null;
}

// The teams in the order of the teams of the runners. Only the loaded watches give the team of a question with no issue:
// an ops watch can be of each team (ADR 0033). Before the first load of the watches, after a failed load, and for a
// watch that is not in the list, the question has no team and gets no line.
function Holds({ shown, watchTeams }: { shown: OpenQuestion[]; watchTeams: WatchTeams | null }) {
  const teams = useTeams();
  const of = new Set(
    shown.flatMap(({ question }) => {
      if (question.issue) return [teamOfIssue(question.issue)];
      if (watchTeams === null || watchTeams === "failed" || question.watchId === null) return [];
      const team = watchTeams.get(question.watchId);
      return team ? [team] : [];
    }),
  );
  return [...teams.filter((t) => of.has(t)), ...[...of].filter((t) => !teams.includes(t))].map((team) => (
    <DiskHold key={team} team={team} named />
  ));
}

const ACTOR_FILTERS: { key: Actor | null; label: string }[] = [
  { key: null, label: "All" },
  { key: "user", label: "User" },
  { key: "agent", label: "Agent" },
  { key: "watchtower", label: "Watchtower" },
  { key: "overseer", label: "Overseer" },
];

const ACTOR_LABELS: Record<Actor, string> = { user: "User", agent: "Agent", watchtower: "Watchtower", overseer: "Overseer" };

// The key of a page of the feed: its actor filter and the cursors of the pages that the user went through to it.
const pageKey = (actor: Actor | null, cursors: string[]) => JSON.stringify([actor, cursors]);

// The feed of GET /feed, one page at a time: the questions that wait first, then the other events, newest first. The
// actor filter and the cursors of the page are in the URL: actor, and one before for each page after page 1 that
// the user went to, oldest last. Older loads the page after the shown one, Newer the page before it. A change of
// filter goes to page 1.
export function EventsPage() {
  const [params, setParams] = useSearchParams();
  const parsed = Actor.safeParse(params.get("actor"));
  const actor = parsed.success ? parsed.data : null;
  const cursors = params.getAll("before");
  // The IDs of the events that each page showed, by pageKey. The feed is live, so a later page can give an event
  // of an earlier page again: the later page does not show it.
  const seen = useRef(new Map<string, ReadonlySet<string>>());
  const earlier = new Set(cursors.flatMap((_, at) => [...(seen.current.get(pageKey(actor, cursors.slice(0, at))) ?? [])]));
  const key = pageKey(actor, cursors);
  const go = (nextActor: Actor | null, nextCursors: string[]) =>
    setParams(() => {
      const to = new URLSearchParams();
      if (nextActor) to.set("actor", nextActor);
      for (const cursor of nextCursors) to.append("before", cursor);
      return to;
    });
  // The buttons of Older and Newer go with the old page, so the title gets the focus.
  const page = (nextCursors: string[]) => {
    flushSync(() => go(actor, nextCursors));
    document.getElementById("page-title")?.focus();
  };
  const filter = ACTOR_FILTERS.find((f) => f.key === actor)!;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Events
      </h1>
      <div className="filters" role="group" aria-label="Actor">
        {ACTOR_FILTERS.map((f) => (
          <button
            key={f.label}
            type="button"
            className="filter"
            aria-pressed={f.key === actor}
            onClick={() => f.key !== actor && go(f.key, [])}
          >
            {f.label}
          </button>
        ))}
      </div>
      {/* A new list for each page, so the events of the old page do not show. */}
      <EventPage
        key={key}
        actor={actor}
        cursor={cursors.at(-1)}
        earlier={earlier}
        empty={cursors.length > 0 ? "No more events on this page." : actor ? `No events of the actor ${filter.label}.` : "Nothing happened yet."}
        onSeen={(ids) => seen.current.set(key, ids)}
        onOlder={(next) => page([...cursors, next])}
        onNewer={cursors.length > 0 ? () => page(cursors.slice(0, -1)) : null}
      />
    </section>
  );
}

type EventPageProps = {
  actor: Actor | null;
  // The cursor of the shown page. Undefined on page 1.
  cursor: string | undefined;
  // The IDs of the events of the pages before this one.
  earlier: ReadonlySet<string>;
  empty: string;
  onSeen: (ids: ReadonlySet<string>) => void;
  onOlder: (next: string) => void;
  // Null on page 1.
  onNewer: (() => void) | null;
};

// One page of the feed. A live load reads the page again at its cursor, so page 1 shows a new event at once. An
// event that is two times in the page, or on a page before it, shows one time.
function EventPage({ actor, cursor, earlier, empty, onSeen, onOlder, onNewer }: EventPageProps) {
  const client = useClient();
  const state = useLive(() => client.feed({ before: cursor, actor: actor ?? undefined }), topicsOf("feed"));
  const page = state.data;
  const events = page?.events.filter((e, at, all) => !earlier.has(e.id) && all.findIndex((o) => o.id === e.id) === at);
  useEffect(() => {
    if (events) onSeen(new Set(events.map((e) => e.id)));
    // The events change only with a load.
  }, [page]);
  const next = page?.next ?? null;
  return (
    <>
      <PageState state={{ ...state, data: events }} empty={empty}>
        {(list) => (
          <ul className="stack">
            {list.map((event) => (
              <li key={event.id}>
                <EventCard event={event} />
              </li>
            ))}
          </ul>
        )}
      </PageState>
      {(onNewer || next) && (
        <nav className="actions" aria-label="Pages">
          {onNewer && (
            <button type="button" className="secondary" onClick={onNewer}>
              Newer
            </button>
          )}
          {next && (
            <button type="button" className="secondary" onClick={() => onOlder(next)}>
              Older
            </button>
          )}
        </nav>
      )}
    </>
  );
}

function EventCard({ event }: { event: FeedEvent }) {
  // The page of the watch or the chat of the event (ADR 0038).
  const watchLink = ownerPath(event, teamOf(event.issue));
  return (
    <article className="row event" aria-label={event.watchTitle ? `${event.watchTitle}: ${event.text}` : event.text}>
      <p className="card-meta">
        {event.actor && (
          <span className={`badge badge-actor-${event.actor}`}>
            <span className="visually-hidden">Actor </span>
            {ACTOR_LABELS[event.actor]}
          </span>
        )}
        {/* A write that the overseer sent on behalf of the user (ADR 0040). The badge of the overseer says the rest. */}
        {event.actor !== "overseer" && event.via === "overseer" && <span className="via">via the overseer</span>}
        {event.issue && <IssueLink issue={event.issue} />}
        <Time at={event.at} />
        {event.waiting && <span className="badge badge-waiting">needs answer</span>}
        {/* The title links the watch, so the line has no watch icon. */}
        {event.prUrl && <PrIconLink url={event.prUrl} size={14} />}
      </p>
      {/* An event with no watch has an empty watchTitle. */}
      {event.watchTitle && (
        <h2 className="card-title event-title">{watchLink ? <Link to={watchLink}>{event.watchTitle}</Link> : event.watchTitle}</h2>
      )}
      <p className="summary">{event.text}</p>
      {event.detail && <p className="event-detail">{event.detail}</p>}
      {/* An open question asks for an answer, so its link is text. */}
      {event.waiting && watchLink && (
        <p className="run-links">
          <Link to={watchLink}>{event.chatId ? "Answer in the chat" : "Answer in the watch"}</Link>
        </p>
      )}
    </article>
  );
}
