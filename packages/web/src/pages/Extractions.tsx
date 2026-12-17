import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router";
import {
  DEV_CUTOFF,
  EXTRACTION_PAGE_MAX,
  type Extraction,
  type ExtractionAction,
  type ExtractionHint,
  type ExtractionStatus,
  type FileThen,
  type Run,
  type Team,
  WORKTREE_RUN_KINDS,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { overseerWords } from "../writer.ts";
import { NewCount } from "../components/Announce.tsx";
import { CopySha } from "../components/CopyButton.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { PageState } from "../components/PageBody.tsx";
import { Time } from "../components/Time.tsx";
import { floorPercent } from "../percent.ts";
import { pickerTeams, useRunnerTeams, useRunnerTeamsFailed } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { useTeam } from "../team.tsx";
import { useUnfiledExtractions, withChange } from "../unfiledExtractions.tsx";
import { liveKey, loaded, useLive } from "../useLive.ts";
import { chatPath, ownerPath, watchPath } from "../owner.ts";

export const unfiledCount = (list: Extraction[]) => list.filter((e) => e.status === "unfiled").length;

// Where Fix here goes, or null when it is not available. now: the latest run of the watch has a worktree. next:
// the latest run gets a worktree before its agent starts: it is queued, or the runner claimed it and sets it up. The
// fix then waits for that run. An answer run does not push (ADR 0025), and a stopped run, or a done or failed run
// with no session, gets no wakeup, so the api refuses Fix here with 409.
export type FixHere = "now" | "next" | null;
export const fixesHere = (latest: Pick<Run, "kind" | "status" | "worktree" | "stoppedAt" | "sdkSessionId"> | undefined): FixHere => {
  if (!latest || latest.kind === "answer" || latest.stoppedAt) return null;
  if ((latest.status === "done" || latest.status === "failed") && !latest.sdkSessionId) return null;
  if (latest.worktree) return "now";
  const setsUp = latest.status === "queued" || (latest.status === "running" && !latest.sdkSessionId);
  return setsUp && WORKTREE_RUN_KINDS.includes(latest.kind) ? "next" : null;
};

// Why Fix here is disabled: the rule of fixesHere and of the merge (ADR 0016).
const NOT_FIXABLE =
  "Fix here needs a latest run of the watch with a worktree, not an answer run and not stopped, and a PR that did not merge. A queued run gets its worktree when it starts.";

// An extraction with the facts of its watch that the row needs.
type WatchedExtraction = { extraction: Extraction; fixable: FixHere; open: boolean };

type Tab = "open" | "processed";
const TABS: { key: Tab; label: string; status: ExtractionStatus[]; empty: string }[] = [
  { key: "open", label: "Open", status: ["unfiled", "fixing"], empty: "No open extractions." },
  { key: "processed", label: "Processed", status: ["filed", "dropped", "fixed"], empty: "No processed extractions." },
];

// The extractions of the team of the context (Extraction.team), in two tabs. Open: the unfiled and the fixing ones, which wait for the
// user. Processed: the filed, dropped and fixed ones. The api gives the order and pages of EXTRACTION_PAGE_MAX
// rows. Older loads the page after the shown one, Newer the page before it. A change of tab goes to page 1.
export function ExtractionsPage() {
  const id = useId();
  // The shared list of the unfiled extractions, for the new count. It does not change with the tab or the page.
  const unfiled = useUnfiledExtractions();
  // The drafts of the open forms, by extraction ID. They stay above the key of the cursor, so a row that
  // mounts again after a change of tab or page opens its form with its draft. They go when the page closes.
  const [drafts, setDrafts] = useState<Drafts>(() => new Map());
  const setDraft = useCallback((extraction: string, draft: FileDraft | null) => {
    setDrafts((was) => {
      if (draft === null && !was.has(extraction)) return was;
      const next = new Map(was);
      if (draft) next.set(extraction, draft);
      else next.delete(extraction);
      return next;
    });
  }, []);
  const [tab, setTab] = useState<Tab>("open");
  // The cursor of each page after page 1 that the user went to, oldest last. Empty on page 1.
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const selectTab = (next: Tab) => {
    setTab(next);
    setCursors([]);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = TABS.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    selectTab(TABS[(at + step + TABS.length) % TABS.length]!.key);
  };
  // The buttons of Older and Newer go with the old page, so the title gets the focus.
  const go = (next: string[]) => {
    flushSync(() => setCursors(next));
    document.getElementById("page-title")?.focus();
  };
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Extractions
      </h1>
      <NewCount list={loaded(unfiled)} one="extraction" many="extractions" status="unfiled" />
      <div className="tabs" role="tablist" aria-label="Extractions" onKeyDown={onKeyDown}>
        {TABS.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => tab !== t.key && selectTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {TABS.map((t) => (
        <div key={t.key} id={`${id}-${t.key}`} role="tabpanel" aria-labelledby={`${id}-${t.key}-tab`} hidden={tab !== t.key}>
          {/* A new list for each page, so the rows of the old page do not show. */}
          {tab === t.key && (
            <ExtractionPage
              key={cursor ?? ""}
              status={t.status}
              cursor={cursor}
              empty={t.empty}
              drafts={drafts}
              onDraft={setDraft}
              onOlder={(next) => go([...cursors, next])}
              onNewer={cursors.length > 0 ? () => go(cursors.slice(0, -1)) : null}
            />
          )}
        </div>
      ))}
    </section>
  );
}

type PageProps = {
  status: ExtractionStatus[];
  // The cursor of the shown page. Undefined on page 1.
  cursor: string | undefined;
  empty: string;
  drafts: Drafts;
  onDraft: (extraction: string, draft: FileDraft | null) => void;
  onOlder: (next: string) => void;
  // Null on page 1.
  onNewer: (() => void) | null;
};

// The empty text of a page after page 1. The rows of the page went to another tab, and page 1 can have rows.
const EMPTY_LATER_PAGE = "No more extractions on this page.";

// One page of a tab. Each row links to its watch. The runs give the latest run of each watch, for "Fix here".
// A live load reads the page again at its cursor, so page 1 shows a new row at once.
function ExtractionPage({ status, cursor, empty, drafts, onDraft, onOlder, onNewer }: PageProps) {
  const client = useClient();
  const team = useTeam();
  const shared = useUnfiledExtractions();
  const state = useLive(async (): Promise<{ list: WatchedExtraction[]; next: string | null; load: object }> => {
    const [page, watches, runs] = await Promise.all([
      // The extractions of the team of the context (Extraction.team). The watch of such an extraction can be of another
      // team, so the watches and the runs are of all the teams.
      client.extractions.list({ status, limit: EXTRACTION_PAGE_MAX, cursor, team }),
      client.watches.list(),
      client.runs.list(),
    ]);
    const done = new Map(watches.map((w) => [w.id, w.doneAt !== null] as const));
    const merged = new Set(watches.filter((w) => w.prMergedAt).map((w) => w.id));
    // The runs are newest first, so the first run of a watch is its latest run.
    const latest = new Map<string, FixHere>();
    for (const r of runs) if (r.watchId !== null && !latest.has(r.watchId)) latest.set(r.watchId, fixesHere(r));
    // load: a new object for each load. A change of one row keeps it.
    return { list: toWatched(page.items, done, latest, merged), next: page.next, load: {} };
  }, topicsOf("allExtractions", "watches", "runs"), liveKey("extractions", team, status.join(","), cursor));
  // The rows with an open form, each with its last known extraction. A load can push such a row off the page,
  // for example when a new extraction comes on page 1. The page then keeps the row at the end of the list until
  // the form closes, so the form keeps its text. The key of the row does not change, so React keeps its state.
  const held = useRef(new Map<string, WatchedExtraction>());
  // The held rows that another tab filed, dropped or fixed. The form of such a row closes, and the row stays
  // until the next load, with the announcement of its new state. Each entry has the load that it stays in.
  const changedElsewhere = useRef(new Set<string>());
  const released = useRef(new Map<string, { row: WatchedExtraction; load: object | undefined }>());
  const loaded = state.data?.list;
  const load = state.data?.load;
  const list = loaded && [
    ...loaded,
    ...[...held.current.values(), ...[...released.current.values()].filter((r) => r.load === load).map((r) => r.row)].filter(
      (w) => !loaded.some((l) => l.extraction.id === w.extraction.id),
    ),
  ];
  const shownList = useRef<WatchedExtraction[]>([]);
  shownList.current = list ?? [];
  const loadRef = useRef(load);
  loadRef.current = load;
  // The number of changes of the held rows. A change renders the page: a held row that left the page goes at
  // once, and the focus effect runs.
  const [heldChanges, setHeldChanges] = useState(0);
  const onEdit = useCallback((extraction: string, open: boolean) => {
    const row = shownList.current.find((w) => w.extraction.id === extraction);
    if (open && row) {
      held.current.set(extraction, row);
      return;
    }
    const was = held.current.get(extraction);
    if (!was) return;
    held.current.delete(extraction);
    if (changedElsewhere.current.delete(extraction)) released.current.set(extraction, { row: was, load: loadRef.current });
    setHeldChanges((n) => n + 1);
  }, []);
  // The shared unfiled list covers all the pages. A held row that is unfiled here, and filing or not in that
  // list, changed in another tab. The page gives the row its new extraction, so the row closes its form. When
  // the read of the extraction fails, the page stops holding the row.
  useEffect(() => {
    const unfiled = shared.data;
    if (!unfiled) return;
    const give = (row: Extraction) => {
      const was = held.current.get(row.id);
      if (!was) return;
      held.current.set(row.id, { ...was, extraction: row });
      setHeldChanges((n) => n + 1);
    };
    for (const [id, w] of held.current) {
      if (w.extraction.status !== "unfiled" || w.extraction.filing || changedElsewhere.current.has(id)) continue;
      if (loaded?.some((l) => l.extraction.id === id)) continue;
      const now = unfiled.find((e) => e.id === id);
      if (now && !now.filing) continue;
      changedElsewhere.current.add(id);
      if (now) give(now);
      else
        client.extractions.get(id).then(give, () => {
          changedElsewhere.current.delete(id);
          if (held.current.delete(id)) setHeldChanges((n) => n + 1);
        });
    }
  }, [shared.data, loaded, client]);
  // The extraction that left the page for another team, and the team. The status element of the page announces it.
  const [left, setLeft] = useState<{ title: string; team: Team } | null>(null);
  // An extraction that the user files into another team leaves the page: the page lists the team of the context only.
  // The row goes, so the status of the page, not of the row, says where the extraction went.
  const changed = (extraction: Extraction) => {
    const stays = extraction.team === team;
    state.update((page) => ({
      ...page,
      list: stays
        ? page.list.map((w) => (w.extraction.id === extraction.id ? { ...w, extraction } : w))
        : page.list.filter((w) => w.extraction.id !== extraction.id),
    }));
    const row = held.current.get(extraction.id);
    if (row && stays) held.current.set(extraction.id, { ...row, extraction });
    if (!stays) {
      held.current.delete(extraction.id);
      released.current.delete(extraction.id);
      changedElsewhere.current.delete(extraction.id);
      setLeft({ title: extraction.title, team: extraction.team });
    }
    shared.update((list) => withChange(list, extraction, team));
  };
  const next = state.data?.next ?? null;
  // The focused element and the ID of its row. When a render removes it, the focus goes to the heading of the
  // next row, else of the row before it, else to the page title. A blur with no new target comes from a
  // removed element or from a click on empty space. Only after the click is the element still in the page,
  // so only then the page forgets it.
  const focused = useRef<{ element: Element; card: string | null } | null>(null);
  const onFocus = (event: FocusEvent) => {
    const card = event.target.closest<HTMLElement>("[data-extraction]");
    focused.current = { element: event.target, card: card?.dataset.extraction ?? null };
  };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const left = event.target;
    if (event.relatedTarget) {
      if (!event.currentTarget.contains(event.relatedTarget)) focused.current = null;
      return;
    }
    queueMicrotask(() => {
      if (focused.current?.element === left && left.isConnected && document.activeElement !== left) focused.current = null;
    });
  };
  const container = useRef<HTMLDivElement>(null);
  // The IDs of the shown rows after the last run of the effect, in their order.
  const shownIds = useRef<string[]>([]);
  useLayoutEffect(() => {
    const before = shownIds.current;
    const ids = shownList.current.map((w) => w.extraction.id);
    shownIds.current = ids;
    for (const w of loaded ?? []) if (held.current.has(w.extraction.id)) held.current.set(w.extraction.id, w);
    for (const [id, r] of released.current) if (r.load !== load) released.current.delete(id);
    const was = focused.current;
    if (!was || was.element.isConnected) return;
    focused.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const at = was.card === null ? -1 : before.indexOf(was.card);
    const target = ids.includes(was.card ?? "")
      ? was.card
      : at < 0
        ? undefined
        : (before.slice(at + 1).find((c) => ids.includes(c)) ?? before.slice(0, at).findLast((c) => ids.includes(c)));
    const card = [...(container.current?.querySelectorAll<HTMLElement>("[data-extraction]") ?? [])].find(
      (c) => c.dataset.extraction === target,
    );
    (card?.querySelector<HTMLElement>(".card-title") ?? document.getElementById("page-title"))?.focus();
  }, [state.data, heldChanges]);
  return (
    <div ref={container} onFocus={onFocus} onBlur={onBlur}>
      <p className="visually-hidden" role="status">
        {left && `${left.title} is filing into ${left.team}.`}
      </p>
      <PageState state={{ ...state, data: list }} empty={cursor === undefined ? empty : EMPTY_LATER_PAGE}>
        {(list) => (
          <ol className="stack" aria-label="Extractions">
            {list.map(({ extraction, fixable, open }) => (
              <li key={extraction.id} data-extraction={extraction.id}>
                <ExtractionCard
                  extraction={extraction}
                  fixable={fixable}
                  open={open}
                  onChange={changed}
                  onEdit={onEdit}
                  draft={drafts.get(extraction.id)}
                  onDraft={onDraft}
                  links={
                    extraction.chatId ? (
                      <WatchIconLink to={ownerPath(extraction)!} label="Go to the chat" size={14} />
                    ) : (
                      <WatchIconLink to={ownerPath(extraction)!} label="Open the watch" size={14} />
                    )
                  }
                />
              </li>
            ))}
          </ol>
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
    </div>
  );
}

// done: true for a done watch. latest: where Fix here goes in the watch (fixesHere).
// merged: the watches whose PR merged, with no Fix here (ADR 0016). The list keeps the order of the api, also on a
// change: a filed row stays where it is until the next load.
export function toWatched(
  extractions: Extraction[],
  done: Map<string, boolean>,
  latest: Map<string, FixHere>,
  merged: Set<string>,
): WatchedExtraction[] {
  return extractions.map((extraction) => {
    // A watch that is not in the list has not loaded: it gets no action that needs an open watch. A chat keeps its
    // unfiled extractions also when it is closed, and has no Fix here (ADR 0038).
    if (extraction.watchId === null) return { extraction, open: true, fixable: null };
    const open = done.get(extraction.watchId) === false;
    return { extraction, open, fixable: open && !merged.has(extraction.watchId) ? (latest.get(extraction.watchId) ?? null) : null };
  });
}

type ListProps = {
  extractions: Extraction[];
  // Where Fix here goes in the watch (fixesHere): when not null, an unfiled extraction also has "Fix here".
  fixable: FixHere;
  // True when the watch has loaded and is not done: a fixing extraction then has "Back to unfiled".
  open: boolean;
  onChange: (extraction: Extraction) => void;
};

// The extractions of a watch, oldest first. Unfiled: File, Scope, Dev, Drop, Fix here when fixable, and Chat.
// Filing: only Chat. A failed filing shows the error with the actions. After Chat, each status has "Open chat".
// Filed: its issue, and a link to the watch that Scope or Dev started. Fixing in an open watch: "Back to unfiled".
// Fixed: the short sha. Dropped in an open watch: "File". Jev decided it: "Jev" and the probability. The merge
// filed it: "Watch Tower".
export function ExtractionList({ extractions, fixable, open, onChange }: ListProps) {
  if (extractions.length === 0) return <p className="state">No extractions yet.</p>;
  return (
    <ol className="stack" aria-label="Extractions">
      {extractions.map((e) => (
        <li key={e.id}>
          <ExtractionCard extraction={e} fixable={fixable} open={open} onChange={onChange} />
        </li>
      ))}
    </ol>
  );
}

type CardProps = {
  extraction: Extraction;
  fixable: FixHere;
  open: boolean;
  onChange: (extraction: Extraction) => void;
  // Icon links at the end of the header line, for example to the watch of the extraction.
  links?: ReactNode;
  // Called with true when a form of the row opens, and with false when it closes.
  onEdit?: (extraction: string, open: boolean) => void;
  // The draft of the open form, and its setter. With no setter, the row keeps its form only while it mounts.
  draft?: FileDraft;
  onDraft?: (extraction: string, draft: FileDraft | null) => void;
};

// The button that opens the file form, and so the start after the filing.
type FileAction = "file" | FileThen;
// The open form of a row: its action and the fields as the user edited them.
type DraftFields = { action: FileAction; title: string; body: string; team: Team };
// openedOn: the status of the row when the form opened. sending: the send of the form while the api has not
// answered. error: the error of the last send. A row that mounts again during the send shows the send, and its
// result.
type FileDraft = DraftFields & { openedOn: string; sending: Promise<Extraction> | null; error: string | null };
type Drafts = Map<string, FileDraft>;
const FILE_ACTIONS: { action: FileAction; label: string }[] = [
  { action: "scope", label: "Scope" },
  { action: "dev", label: "Dev" },
  { action: "file", label: "File" },
];

// For example "94%", rounded down to a whole percent. An action that is not the answer never shows the cutoff.
export const percentText = (hint: ExtractionHint, action: ExtractionAction) => {
  const shown = floorPercent(hint.probabilities[action]);
  return `${action === hint.answer ? shown : Math.min(shown, Math.round(DEV_CUTOFF * 100) - 1)}%`;
};

// The probability that Jev gives the action, next to its label.
function HintPercent({ hint, action }: { hint: ExtractionHint | null; action: ExtractionAction }) {
  if (!hint) return null;
  return (
    <span className="hint-percent">
      <span className="visually-hidden">, Jev hint </span>
      {percentText(hint, action)}
    </span>
  );
}

// "Jev" and the probability that Jev gave the action that the API took on its answer.
function DecidedByJev({ hint }: { hint: ExtractionHint | null }) {
  return (
    <span className="decided-by">
      <span className="visually-hidden">Decided by </span>Jev
      {hint?.answer && <HintPercent hint={hint} action={hint.answer} />}
    </span>
  );
}

// "Watch Tower": the merge of the PR of the watch filed the extraction (ADR 0016).
function DecidedByWatchTower() {
  return (
    <span className="decided-by">
      <span className="visually-hidden">Decided by </span>Watch Tower
    </span>
  );
}

// A decision that the overseer sent (ADR 0040): "by the overseer", or "by the user, via the overseer".
function DecidedByOverseer({ extraction }: { extraction: Extraction }) {
  const words = overseerWords(extraction.decidedBy, extraction.decidedVia);
  if (!words) return null;
  return (
    <span className="decided-by">
      <span className="visually-hidden">Decided </span>
      {words}
    </span>
  );
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function ExtractionCard({ extraction: e, fixable, open, onChange, links, onEdit, draft, onDraft }: CardProps) {
  const client = useClient();
  const navigate = useNavigate();
  const id = useId();
  const status = e.filing ? "filing" : e.status;
  const fileable = e.status === "unfiled" && !e.filing;
  // File on a dropped extraction undoes the drop. The api files only in a watch that is not done.
  const refileable = e.status === "dropped" && open;
  const canFile = fileable || refileable;
  // The action whose form is open. Null when no form is open. A row that mounts with a draft opens its form
  // when it can still file and its status is the one that the form opened on. Else no form opens, the draft
  // goes away, and the focus stays where it is, as for a form of a draft.
  const [editing, setEditing] = useState<FileAction | null>(() =>
    draft && canFile && status === draft.openedOn ? draft.action : null,
  );
  // True while the form is the one of the draft. That form does not take the focus: the focus stays on the
  // control that changed the tab or the page.
  const [fromDraft, setFromDraft] = useState(editing !== null);
  const [sendingHere, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Chat changes nothing on the extraction, so its error has its own text.
  const [chatError, setChatError] = useState<string | null>(null);
  const sending = sendingHere || Boolean(draft?.sending);
  const shownError = error ?? draft?.error ?? null;
  // The new state after File, Drop, Fix here or Back to unfiled. The status element announces it.
  const [announcement, setAnnouncement] = useState("");
  // After File, Drop, Fix here or Back to unfiled, the button goes away. The heading gets the focus.
  const heading = useRef<HTMLHeadingElement>(null);
  const card = useRef<HTMLElement>(null);
  // After Cancel, the form goes away. The button that opened it gets the focus again.
  const focusFile = useRef<FileAction | null>(null);
  // The status of the row when the form opened: unfiled, or dropped for File that undoes the drop.
  const openedOn = useRef<string | null>(editing && draft ? draft.openedOn : null);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The api can answer, or a load can come, when the user is on another control, for example after a change of
  // tab or page, or in the form of another row. Only a focus in the row, or on no control, goes to the heading.
  const focusHeading = () => {
    const active = document.activeElement;
    if (active === null || active === document.body || card.current?.contains(active)) heading.current?.focus();
  };
  const sent = (changed: Extraction) => {
    onChange(changed);
    setEditing(null);
    setChatError(null);
    setAnnouncement(`The extraction is ${changed.filing ? "filing" : changed.status}.`);
    focusHeading();
  };
  const send = async (action: () => Promise<Extraction>) => {
    setSending(true);
    setError(null);
    setChatError(null);
    try {
      sent(await action());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  // The send of a form with a draft. The draft keeps the send until the api answers: a success removes the
  // draft, a failure keeps it with the error. This runs also when a change of tab or page unmounted the row.
  const sendDraft = (request: Promise<Extraction>, was: FileDraft, set: NonNullable<CardProps["onDraft"]>) => {
    setError(null);
    setChatError(null);
    set(e.id, { ...was, sending: request, error: null });
    request.then(
      () => set(e.id, null),
      (err) => set(e.id, { ...was, sending: null, error: errorText(err) }),
    );
  };
  // The row that started the send, or a row that mounted during it, shows the result while it mounts.
  const pending = draft?.sending ?? null;
  const watched = useRef<Promise<Extraction> | null>(null);
  useEffect(() => {
    if (!pending || watched.current === pending) return;
    watched.current = pending;
    pending.then(
      (changed) => mounted.current && sent(changed),
      (err) => mounted.current && setError(errorText(err)),
    );
  }, [pending]);

  // Chat starts a chat about the extraction and goes to its page. The extraction stays as it is. An unfiled
  // extraction gets Chat, also while the runner files it, until it has a chat.
  const chattable = e.status === "unfiled" && !e.startedChatId;
  // The api can answer after the user went to another page. Then the row is gone, and Chat does not go to the chat.
  const startChat = async () => {
    setSending(true);
    setError(null);
    setChatError(null);
    try {
      const { chat } = await client.extractions.chat(e.id);
      if (mounted.current) navigate(chatPath(chat.id, chat.team));
    } catch (err) {
      if (!mounted.current) return;
      setChatError(errorText(err));
      setSending(false);
    }
  };
  const chatButton = chattable && (
    <button type="button" className="secondary" disabled={sending} onClick={startChat}>
      Chat
    </button>
  );

  // A decided row shows the time of the decision, the order of the Processed tab. Another row shows the
  // time of its creation.
  const at = e.decidedAt ?? e.createdAt;
  // The action that the Jev hint names is the primary one. Without an answer, File is. Fix here is an answer
  // only when the row has it.
  const answer = e.hint?.answer === "fix" && !fixable ? null : (e.hint?.answer ?? null);
  const primary: ExtractionAction = answer ?? "file";
  const kind = (action: ExtractionAction) => (action === primary ? "primary" : "secondary");
  const openForm = (action: FileAction) => {
    openedOn.current = status;
    setEditing(action);
    setFromDraft(false);
    onDraft?.(e.id, { action, title: e.title, body: e.body, team: e.team, openedOn: status, sending: null, error: null });
  };
  // A row with no open form has no draft: after Cancel, the close below, or a mount where it cannot file or has
  // a new status. The draft of a send stays until the api answers.
  useEffect(() => {
    if (draft && !draft.sending && !editing) onDraft?.(e.id, null);
  }, [draft, editing, e.id, onDraft]);
  // A load can show that Jev, the merge filing or another tab changed the status of the extraction, or that the
  // watch is done. Then the form closes, and the status element announces the new state. The heading gets the
  // focus only from the row or from no control. While this tab sends, the effect waits: sent closes the form
  // when the api answers.
  const decidedBy = e.decidedBy;
  const decidedVia = e.decidedVia;
  useEffect(() => {
    if (!editing || sending || (canFile && status === openedOn.current)) return;
    setEditing(null);
    if (status === openedOn.current) {
      // The status did not change: the watch is done, and the api files no dropped extraction in a done watch.
      setAnnouncement("The watch is done.");
    } else {
      const by = decidedBy === "jev" ? "by Jev" : decidedBy === "watchtower" ? "by Watch Tower" : (overseerWords(decidedBy, decidedVia) ?? "in another tab");
      setAnnouncement(`The extraction is ${status} ${by}.`);
    }
    focusHeading();
  }, [editing, canFile, sending, status, decidedBy, decidedVia]);
  const formOpen = editing !== null;
  useEffect(() => {
    if (!formOpen) return;
    onEdit?.(e.id, true);
    return () => onEdit?.(e.id, false);
  }, [formOpen, e.id, onEdit]);
  // A load can show that the runner stopped the filing. The status element announces the error.
  const wasFiling = useRef(e.filing);
  useEffect(() => {
    if (wasFiling.current && fileable && e.error) setAnnouncement(`The filing failed: ${e.error}`);
    wasFiling.current = e.filing;
  }, [e.filing, e.error, fileable]);
  return (
    <article ref={card} className="row" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${status}`}>{status}</span>
        <span>{e.team}</span>
        {e.decidedBy === "jev" && <DecidedByJev hint={e.hint} />}
        {e.decidedBy === "watchtower" && <DecidedByWatchTower />}
        <DecidedByOverseer extraction={e} />
        {e.issue && <IssueLink issue={e.issue} withTitle cardTitle={e.title} />}
        {e.status === "filed" && e.startedWatchId && (
          <WatchIconLink
            to={watchPath(e.startedWatchId)}
            label={`Open the watch of ${e.issue}`}
            kind="started"
            size={14}
          />
        )}
        {e.status === "fixed" && e.sha && <CopySha sha={e.sha} size={14} />}
        <Time at={at} />
        {links}
      </p>
      <h2 id={`${id}-title`} ref={heading} className="card-title" tabIndex={-1}>
        {e.title}
      </h2>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {editing && canFile ? (
        <FileForm
          extraction={e}
          action={editing}
          draft={draft}
          autoFocus={!fromDraft}
          onDraft={
            onDraft && ((next) => onDraft(e.id, { openedOn: openedOn.current ?? status, sending: null, error: null, ...draft, ...next }))
          }
          sending={sending}
          onCancel={() => {
            focusFile.current = editing;
            setEditing(null);
          }}
          onSubmit={(input) => {
            const request = () => client.extractions.file(e.id, editing === "file" ? input : { ...input, then: editing });
            if (draft && onDraft) sendDraft(request(), draft, onDraft);
            else send(request);
          }}
        />
      ) : (
        <>
          {/* The body is Markdown. Filing makes it the description of the Linear issue. */}
          {e.body && <Markdown text={e.body} />}
          {fileable && e.error && <p className="state-error">The runner could not file it: {e.error}</p>}
          {fileable && (
            <div className="actions extraction-actions">
              <button type="button" className={kind("drop")} disabled={sending} onClick={() => send(() => client.extractions.drop(e.id))}>
                Drop
                <HintPercent hint={e.hint} action="drop" />
              </button>
              {/* Fix here shows also when the latest run of the watch cannot take the fix, disabled, so the Jev
                  percent of fix stays in view. The note says why. A chat has no Fix here (ADR 0038). */}
              {!e.chatId && (
                <button
                  type="button"
                  className={kind("fix")}
                  disabled={sending || !fixable}
                  aria-describedby={fixable === "next" ? `${id}-fix-next` : fixable ? undefined : `${id}-fix`}
                  title={fixable ? undefined : NOT_FIXABLE}
                  onClick={() => send(() => client.extractions.fixHere(e.id))}
                >
                  Fix here
                  <HintPercent hint={e.hint} action="fix" />
                </button>
              )}
              {!fixable && !e.chatId && (
                <span id={`${id}-fix`} className="visually-hidden">
                  {NOT_FIXABLE}
                </span>
              )}
              {FILE_ACTIONS.map(({ action, label }) => (
                <button
                  key={action}
                  type="button"
                  className={kind(action)}
                  disabled={sending}
                  onClick={() => openForm(action)}
                  ref={(button) => {
                    if (button && focusFile.current === action) {
                      focusFile.current = null;
                      button.focus();
                    }
                  }}
                >
                  {label}
                  <HintPercent hint={e.hint} action={action} />
                </button>
              ))}
              {chatButton}
            </div>
          )}
          {e.filing && chatButton && <div className="actions">{chatButton}</div>}
          {e.startedChatId && (
            <p className="run-links">
              <Link to={chatPath(e.startedChatId)}>Open chat</Link>
            </p>
          )}
          {fileable && fixable === "next" && (
            <p id={`${id}-fix-next`} className="fix-next-note">
              The latest run of the watch has no worktree yet. Fix here goes to the next run.
            </p>
          )}
          {refileable && (
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={sending}
                onClick={() => openForm("file")}
                ref={(button) => {
                  if (button && focusFile.current === "file") {
                    focusFile.current = null;
                    button.focus();
                  }
                }}
              >
                File
              </button>
            </div>
          )}
          {e.status === "fixing" && open && (
            <div className="actions">
              <button type="button" className="secondary" disabled={sending} onClick={() => send(() => client.extractions.unfix(e.id))}>
                Back to unfiled
              </button>
            </div>
          )}
        </>
      )}
      {shownError && (
        <p className="state-error" role="alert">
          Could not change the extraction: {shownError}
        </p>
      )}
      {chatError && (
        <p className="state-error" role="alert">
          Could not start the chat: {chatError}
        </p>
      )}
    </article>
  );
}

type FormProps = {
  extraction: Extraction;
  action: FileAction;
  // The fields of the form start from the draft, else from the extraction. Each edit goes to onDraft.
  draft: FileDraft | undefined;
  autoFocus: boolean;
  onDraft: ((draft: DraftFields) => void) | undefined;
  sending: boolean;
  onCancel: () => void;
  onSubmit: (input: { title: string; body: string; team: Team }) => void;
};

// The label of the submit button for each action.
const SUBMIT: Record<FileAction, string> = { file: "File to Linear", scope: "File and scope", dev: "File and dev" };

// The user can change the title, the body and the team before the runner files the extraction. Scope and
// Dev use the same form.
function FileForm({ extraction, action, draft, autoFocus, onDraft, sending, onCancel, onSubmit }: FormProps) {
  const id = useId();
  const [fields, setFields] = useState(() => ({
    title: draft?.title ?? extraction.title,
    body: draft?.body ?? extraction.body,
    team: draft?.team ?? extraction.team,
  }));
  const { title, body, team } = fields;
  // The teams of GET /runners, WT first (ADR 0033), not of GET /teams: a file to a team with no runner gets 400. The team
  // of the extraction stays in the list after its runner report is gone, so the select still shows it.
  const runners = pickerTeams(useRunnerTeams());
  const teams = runners.includes(team) ? runners : [...runners, team];
  const failed = useRunnerTeamsFailed();
  const edit = (change: Partial<typeof fields>) => {
    const next = { ...fields, ...change };
    setFields(next);
    onDraft?.({ action, ...next });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    onSubmit({ title: title.trim(), body, team });
  };

  return (
    <form onSubmit={submit}>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">File to Linear</legend>
        <div className="field">
          <label htmlFor={`${id}-title`}>Title</label>
          <input id={`${id}-title`} value={title} onChange={(e) => edit({ title: e.target.value })} autoFocus={autoFocus} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-body`}>Body</label>
          <textarea id={`${id}-body`} value={body} rows={4} onChange={(e) => edit({ body: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-team`}>Team</label>
          <select id={`${id}-team`} value={team} onChange={(e) => edit({ team: e.target.value })}>
            {teams.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          {failed && (
            <p className="card-meta" role="status">
              Could not load the teams: the list has only WT and the team of the extraction.
            </p>
          )}
        </div>
      </fieldset>
      <div className="actions">
        <button type="button" className="secondary" disabled={sending} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={sending || !title.trim()}>
          {sending ? "Filing…" : SUBMIT[action]}
        </button>
      </div>
    </form>
  );
}
