import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { Question, Run, Sighting, Watch } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { NewCount } from "../components/Announce.tsx";
import { DiskHold } from "../components/DiskHold.tsx";
import { NotifyButton } from "../questionAlerts.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { PrIconLink, WatchIconLink } from "../components/IconLinks.tsx";
import { PageBody } from "../components/PageBody.tsx";
import { formatDate, formatRelative } from "../time.ts";
import { CLOCK_MS, useNow, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { type Focus, SightingCard } from "./SightingCard.tsx";

// One thing that happened in a watch, built from the runs, the questions and the watches.
type Event = {
  key: string;
  at: string;
  issue: string | null;
  text: string;
  // Open questions need the user. They go first.
  open: boolean;
  // The watch of the run. Its messages are on the watch page.
  watchId: string | null;
  prUrl: string | null;
};

// Moves the focus when a card leaves a list page. The focus goes to the next card, or to the
// previous card when the card was the last, or to the page title when no card is left. `focus`
// names the card that gets the focus, or "title" for the page title. Each move makes a new object,
// so the focus moves also when the target is the same as before.
//
// A load can change the list while an action is in flight. The next card comes from the latest
// list. The focus moves only when it is in the leaving card or on the page body: the user can be in
// another card while the action is in flight. When a load took the card out before the action
// ended, the focus does not move. Call `leave` before the card goes out of the list.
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
  // The cards with a message that was not sent. A load does not take them out: the user closes them.
  const [kept, setKept] = useState<Sighting[]>([]);
  // The cards with a message in the box and no decision in flight. When a load does not have the
  // sighting, the card stays with the message, so that the user can copy it. The user closes it.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Sighting>>(new Map());
  // The order of the last list on the page. Sightings with the same createdAt keep this order, so a
  // kept card does not move when a load does not have it. A new sighting goes first among them, as in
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

// The sightings come from the copy of the Linear issues. When every sync fails, this line stays old,
// so the user can see that the copy is stale. A failed load keeps the last time on the line. The age
// uses its own clock, so it grows also when a load does not end.
function LastSync() {
  const client = useClient();
  const { data, error } = useLive(() => client.issues.syncStatus(), topicsOf("syncStatus"));
  const now = useNow(CLOCK_MS);
  if (!data) {
    return error ? (
      <p className="last-sync" role="alert">
        Could not load the time of the last issue sync.
      </p>
    ) : null;
  }
  const at = data.lastSyncAt;
  // The timers of the clock can stop (a hidden tab, a sleep), so the age uses the later of the clock
  // and the time now.
  const age = at ? formatRelative(at, Math.max(now, Date.now())) : null;
  return (
    <p className="last-sync">
      {at ? (
        <>
          Last issue sync: <time dateTime={at} title={formatDate(at)}>{age}</time>.
        </>
      ) : (
        "No successful issue sync recorded yet."
      )}
    </p>
  );
}

// An open question with the watch of its run. Its messages are on the watch page.
type OpenQuestion = { question: Question; watchId: string | null };

// The open questions, newest first. The user answers each one in its card, or on the page of its
// watch. The list comes from the shared load of the open questions, so the page and the count in the
// nav show the same list. The runs give the watch of each question, for the link to the watch page. A
// failed load of the runs does not fail the page: a question with no loaded run shows no link to a
// watch. A question answered on the watch page leaves the page on the next load. The link says
// "chat" only for a watch without an issue.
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
      empty="No open questions."
      intro={
        <>
          <NotifyButton />
          <NewCount list={shared.data} one="question" many="questions" />
          {/* The status is in the page before the hold, so a screen reader reads the line when the hold starts.
              The hold loads the disks only while the page has an open question: with none, no answer waits. */}
          <div role="status">{shown && shown.length > 0 && <DiskHold />}</div>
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
                links={
                  watchId && (
                    <WatchIconLink
                      to={`/watches/${encodeURIComponent(watchId)}`}
                      label={question.issue ? "Open the watch" : "Open chat"}
                      chat={!question.issue}
                    />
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

// The feed: the run lines and the question lines. Open questions go first.
export function EventsPage() {
  const client = useClient();
  const state = useLive(async (): Promise<Event[]> => {
    const [runs, questions, watches] = await Promise.all([client.runs.list(), client.questions.list(), client.watches.list()]);
    return toEvents(runs, questions, watches);
  }, topicsOf("runs", "questions", "watches"));
  return (
    <PageBody title="Events" state={state} empty="Nothing happened yet.">
      {(list) => <EventList events={list} />}
    </PageBody>
  );
}

function EventList({ events }: { events: Event[] }) {
  return (
    <ul className="stack">
      {events.map((event) => (
        <li key={event.key}>
          <EventCard event={event} />
        </li>
      ))}
    </ul>
  );
}

function EventCard({ event }: { event: Event }) {
  const watchPath = event.watchId ? `/watches/${encodeURIComponent(event.watchId)}` : null;
  return (
    <article className="card event" aria-label={`${event.issue ?? "No issue"} ${event.text}`}>
      <p className="card-meta">
        <IssueLink issue={event.issue} withTitle />
        <time dateTime={event.at}>{formatDate(event.at)}</time>
        {event.open && <span className="badge badge-waiting">needs answer</span>}
        {/* A question gets a link only when the list of runs has its run. The link says "chat" only for a
            watch without an issue. An open question asks for an answer, so its link is text below. */}
        {watchPath && !event.open && (
          <WatchIconLink to={watchPath} label={event.issue ? "Open the watch" : "Open chat"} chat={!event.issue} />
        )}
        {event.prUrl && <PrIconLink url={event.prUrl} />}
      </p>
      <p className="summary">{event.text}</p>
      {watchPath && event.open && (
        <p className="run-links">
          <Link to={watchPath}>{event.issue ? "Answer in the watch" : "Answer in the chat"}</Link>
        </p>
      )}
    </article>
  );
}

export function toEvents(runs: Run[], questions: Question[], watches: Watch[]): Event[] {
  const watchFor = new Map(runs.map((r) => [r.id, r.watchId] as const));
  const events: Event[] = [];
  for (const r of runs) {
    const base = { issue: r.issue, open: false, watchId: r.watchId, prUrl: null };
    if (r.claimedAt) events.push({ ...base, key: `${r.id}-started`, at: r.claimedAt, text: "Run started." });
    if (r.status === "done") {
      events.push({ ...base, key: `${r.id}-done`, at: r.updatedAt, text: "Run done." });
    } else if (r.status === "failed") {
      const text = r.error ? `Run failed: ${r.error}` : "Run failed.";
      events.push({ ...base, key: `${r.id}-failed`, at: r.updatedAt, text });
    }
  }
  // The PR belongs to the watch.
  for (const w of watches) {
    if (!w.prUrl || !w.prOpenedAt) continue;
    const base = { issue: w.issue, open: false, watchId: w.id };
    events.push({ ...base, key: `${w.id}-pr`, at: w.prOpenedAt, text: "Pull request opened.", prUrl: w.prUrl });
  }
  for (const q of questions) {
    const base = { issue: q.issue, watchId: watchFor.get(q.runId) ?? null, prUrl: null };
    if (q.answer?.answeredBy === "agent") {
      events.push({ ...base, key: `${q.id}-decided`, at: q.answer.answeredAt, open: false, text: `Agent decided: ${q.question}` });
      continue;
    }
    const open = q.status === "open";
    events.push({ ...base, key: `${q.id}-asked`, at: q.createdAt, open, text: `Agent asks: ${q.question}` });
    if (q.answer) {
      events.push({ ...base, key: `${q.id}-answered`, at: q.answer.answeredAt, open: false, text: `Answered: ${q.question}` });
    }
  }
  return events.toSorted((a, b) => Number(b.open) - Number(a.open) || b.at.localeCompare(a.at));
}
