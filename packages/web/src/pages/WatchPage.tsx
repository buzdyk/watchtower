import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Check, X } from "lucide-react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import {
  ApiRequestError,
  CreateMessage,
  DEV_STATUSES,
  DONE_WAITS,
  SetWatchPr,
  StartKind,
  type Actor,
  type Via,
  type Ask,
  type Exchange,
  type ExchangeLabel,
  type Extraction,
  type LabelValue,
  type Message,
  type MessageSubagent,
  type Question,
  type ReplyRound,
  type Run,
  type Suggestion,
  type Watch,
  type WatchWithRuns,
} from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { BoxToggle, boxKey, useBoxOpen, useChatBoxes, type Box } from "../components/ChatBox.tsx";
import { useAdded } from "../components/Announce.tsx";
import { DiskHold } from "../components/DiskHold.tsx";
import { RepoOf } from "../components/RunnerRow.tsx";
import { FailedMark } from "../components/FailedMark.tsx";
import { IssueHeader } from "../components/IssueHeader.tsx";
import { holdsBranch, TestWatchNote } from "../components/TestWatch.tsx";
import { UsageLine } from "../components/UsageLine.tsx";
import { MergeVerdict } from "../components/MergeVerdict.tsx";
import { LivePath } from "../components/WatchPath.tsx";
import { PrMergedBadge } from "../components/PrMergedBadge.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { CopyButton, CopyValue } from "../components/CopyButton.tsx";
import { PrIconLink } from "../components/IconLinks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { errorText } from "../errorText.ts";
import { Time } from "../components/Time.tsx";
import { useLive, type Live } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { openCount, useOpenAsks, withAskChange } from "../openAsks.tsx";
import { useUnfiledExtractions, withChange } from "../unfiledExtractions.tsx";
import { ActivityList } from "./Activity.tsx";
import { DraftPanel, loadDraft } from "./Draft.tsx";
import { AskList } from "./Asks.tsx";
import { CheckList } from "./Checks.tsx";
import { DocumentList } from "./Documents.tsx";
import { SearchList } from "./Searches.tsx";
import { ExtractionList, fixesHere, unfiledCount } from "./Extractions.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { RepliesPanel } from "./Replies.tsx";
import { openBlockers, prOf, ReviewList } from "./Reviews.tsx";
import { AgentWorking, RunCard } from "./RunCard.tsx";
import { loadPickFacts, SuggestionList, type PickFacts } from "./Suggestions.tsx";
import { chatPath, ownerPath, teamOf } from "../owner.ts";
import { overseerWords } from "../writer.ts";
import { MAIN_TEAM } from "../runners.tsx";
import { teamPath, useTeam } from "../team.tsx";
import { ToTeamOfItem } from "../teamRoutes.tsx";

// The prompt of a run is the first user message of the run.
export type Entry =
  | { kind: "prompt"; run: Run }
  | { kind: "message"; message: Message }
  | { kind: "question"; question: Question }
  | { kind: "suggestion"; suggestion: Suggestion };

// facts: for the rows of the suggestions. Null when the watch has no suggestion, or no load gave facts for each
// key of the rows. A failed load keeps the last facts when they have each key. factsFailed: the last load of the
// facts failed. Only a watch with a suggestion loads them. watchLoad: the number of the load that gave the watch.
type Chat = { watch: WatchWithRuns; entries: Entry[]; facts: PickFacts | null; factsFailed: boolean; watchLoad: number };

// The messages of one subagent, newest first.
type SubagentGroup = { kind: "subagent"; subagent: MessageSubagent; messages: Message[] };

// One watch in tabs. Messages: the prompts of its runs, the messages of the user and of the agent,
// and the issue lists of the agent, newest first, below the message box. A done watch and an ops watch have no message box.
// Inbox: what waits for the user. The questions of its runs, the work without a ticket that its agents recorded
// (extractions), and the actions that its agents left to the user (asks). Searches: the searches
// of the web of its runs, only on a watch with searches. Activity: the tool calls and the subagents of its runs, newest
// first. Draft: the spec drafts of the epic of its issue;
// a watch without an issue has no draft. Actions: the controls of the watch.
// The key gives each watch a new WatchChat, so no state of one watch shows on the next watch.
export function WatchPage() {
  const watchId = useParams().id ?? "";
  return <WatchChat key={watchId} watchId={watchId} />;
}

// Sends an old run link to the page of its watch.
export function RunRedirect() {
  const runId = useParams().id ?? "";
  return <RunRedirectTo key={runId} runId={runId} />;
}

function RunRedirectTo({ runId }: { runId: string }) {
  const client = useClient();
  const watches = teamPath(useTeam(), "/watches");
  const { data, error } = useLive(() => client.runs.get(runId));
  // A run with no issue gives the page with no team: it loads the watch or the chat and goes on to its team.
  if (data) return <Navigate to={ownerPath(data, teamOf(data.issue)) ?? watches} replace />;
  // A run that is gone has no watch to go to: the watches list is the next best page.
  if (error instanceof ApiRequestError && error.status === 404) return <Navigate to={watches} replace />;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Run</h1>
      {error ? (
        <p className="state state-error" role="alert">
          Could not load: {error.message}. <Link to={watches}>Go to the watches</Link>
        </p>
      ) : (
        <p className="state" role="status">
          Loading…
        </p>
      )}
    </section>
  );
}

// Goes to the page of the chat with the id, or shows the 404 of the watch when no chat has it. Another error of the
// chat read shows as it is: the watch can be a chat that did not load.
function MovedChat({ id }: { id: string }) {
  const client = useClient();
  const team = useTeam();
  const { data, error } = useLive(() => client.chats.get(id));
  if (data) return <Navigate to={chatPath(id, data.team)} replace />;
  const notFound = error instanceof ApiRequestError && error.status === 404;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Watch</h1>
      {error ? (
        <p className="state state-error" role="alert">
          Could not load: {notFound ? "watch not found" : error.message}. <Link to={teamPath(team, "/watches")}>Go to the watches</Link>
        </p>
      ) : (
        <p className="state" role="status">
          Loading…
        </p>
      )}
    </section>
  );
}

type Tab = "messages" | "runs" | "path" | "review" | "inbox" | "checks" | "searches" | "activity" | "draft" | "actions";

function WatchChat({ watchId }: { watchId: string }) {
  const team = useTeam();
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const unfiledExtractions = useUnfiledExtractions();
  const openAsks = useOpenAsks();
  const id = useId();
  // The facts on the page. A load reads them when it ends, so loads that overlap keep the newest facts.
  const facts = useRef<PickFacts | null>(null);
  // Each load of the watch gets a number when it starts: the loads of the page and the one-off loads after an action.
  // A one-off load that ends after a newer load is dropped, so it does not put an older watch on the page.
  const watchLoads = useRef(0);
  // Each direct write of the watch on the page. A one-off load that started before a write is dropped, so it
  // does not put the watch from before the write on the page.
  const watchWrites = useRef(0);
  const state = useLive(() => {
    const load = ++watchLoads.current;
    return loadChat(client, watchId, () => facts.current).then((chat) => ({ ...chat, watchLoad: load }));
  }, topicsOf("watch", "messages", "questions"));
  const reloadWatch = () => {
    const load = ++watchLoads.current;
    const writes = watchWrites.current;
    client.watches.get(watchId).then(
      (watch) =>
        state.update((chat) =>
          load < chat.watchLoad || writes !== watchWrites.current ? chat : { ...chat, watch, watchLoad: load },
        ),
      () => {},
    );
  };
  useEffect(() => {
    facts.current = state.data?.facts ?? null;
  });
  const extractions = useLive(() => client.watches.extractions(watchId), topicsOf("extractions"));
  const asks = useLive(() => client.watches.asks(watchId), topicsOf("asks"));
  // The release checks and their check runs are of WT only (ADR 0033): a watch of another team loads none.
  const checks = useLive(() => (team === MAIN_TEAM ? client.watches.checks(watchId) : Promise.resolve([])), topicsOf("checks"));
  const documents = useLive(() => client.watches.documents(watchId), topicsOf("documents"));
  const activity = useLive(() => client.watches.activity(watchId), topicsOf("activity"));
  const rounds = useLive(() => client.watches.replyRounds(watchId), topicsOf("replyRounds"));
  const path = useLive(() => client.watches.path(watchId), topicsOf("path"));
  // The closed exchanges of the runs of the watch and their labels, for the mark controls. The key loads them
  // again for a new run.
  const runIds = state.data?.watch.runs.map((r) => r.id) ?? [];
  const exchanges = useLive(() => loadExchanges(client, runIds), topicsOf("labels"), runIds.join(","));
  const marks = state.data && exchanges.data ? markTargets(state.data.entries, exchanges.data) : undefined;
  // A press on the current value clears the mark. The labels of the page take the result of the write.
  const mark = async (exchangeId: string, value: LabelValue | null) => {
    const label = value === null ? await client.exchanges.clearMark(exchangeId) : await client.exchanges.putMark(exchangeId, { value });
    const others = (l: ExchangeLabel) => l.exchangeId !== exchangeId || l.source !== "mark";
    exchanges.update((data) => ({ ...data, labels: [...data.labels.filter(others), ...(label ? [label] : [])] }));
  };
  // The review rounds of the PR of the watch, newest first. A watch with no PR reads none. The key drops the rounds of
  // an old PR.
  const pr = state.data?.watch.prUrl ? prOf(state.data.watch.prUrl) : null;
  const reviews = useLive(
    () => (pr ? client.reviews.list({ repo: pr.repo, pr: pr.pr }) : Promise.resolve([])),
    topicsOf("reviews"),
    pr ? `${pr.repo}#${pr.pr}` : "",
  );
  // #path in the URL opens the Path tab.
  const { hash } = useLocation();
  const [tab, setTab] = useState<Tab>(hash === "#path" ? "path" : "messages");
  // True when the draft could not load and no earlier load gave a draft.
  const [draftFailed, setDraftFailed] = useState(false);
  // The question that the user answered last. Its row gets the focus.
  const [focusId, setFocusId] = useState<string | null>(null);
  // True while a write of the Full handoff box is in flight. Run again waits for it, as Hand off does.
  const [fullHandoffSending, setFullHandoffSending] = useState(false);
  // The minimized or open state of each action box of the messages.
  const boxes = useChatBoxes();
  // An answer can make Mark done wait for the run. The watch tells if it does, as after a sent message.
  const answered = (q: Question) => {
    state.update((chat) => ({
      ...chat,
      entries: chat.entries.map((e) => (e.kind === "question" && e.question.id === q.id ? { ...e, question: q } : e)),
    }));
    openQuestions.update((list) => list.filter((o) => o.id !== q.id));
    setFocusId(q.id);
    reloadWatch();
  };
  // A 409: the question has an answer from another place. The row shows it as answered. When the
  // get fails, the row stays disabled until the next load.
  const gone = (q: Question) => {
    client.questions.get(q.id).then(answered, () => {});
  };
  // Fix here writes a user message, so Mark done can wait for the agent. Back to unfiled can withdraw that
  // message, so Mark done can stop waiting. The watch tells if it waits, as after a sent message.
  const changed = (extraction: Extraction) => {
    extractions.update((list) => list.map((e) => (e.id === extraction.id ? extraction : e)));
    unfiledExtractions.update((list) => withChange(list, extraction, team));
    if (extraction.status !== "fixing" && extraction.status !== "unfiled") return;
    reloadWatch();
  };
  const askChanged = (ask: Ask) => {
    asks.update((list) => list.map((a) => (a.id === ask.id ? ask : a)));
    openAsks.update((list) => withAskChange(list, ask));
  };
  const questions = state.data?.entries.flatMap((e) => (e.kind === "question" ? [e.question] : [])) ?? [];
  const unfiled = extractions.data ? unfiledCount(extractions.data) : 0;
  const open = asks.data ? openCount(asks.data) : 0;
  // The badge of the Inbox tab: the questions that wait, the unfiled extractions and the open asks. The open question
  // of a stopped run or a done watch does not wait (Question.waits).
  const waiting = questions.filter((q) => q.waits).length + unfiled + open;
  const tabs: { key: Tab; label: ReactNode }[] = [
    { key: "messages", label: "Messages" },
    {
      key: "runs",
      label: (
        <>
          Runs
          {/* With no rounds, the runs look the same as runs with no reply round. */}
          {!rounds.data && rounds.error && <FailedMark />}
        </>
      ),
    },
    {
      key: "path",
      label: (
        <>
          Path
          {!path.data && path.error && <FailedMark />}
        </>
      ),
    },
    // Only the PR of a watch with review rounds, or whose list did not load, has the tab.
    ...(pr && (reviews.data?.length || (!reviews.data && reviews.error))
      ? [
          {
            key: "review" as const,
            label: (
              <>
                Review
                {reviews.data && openBlockers(reviews.data) > 0 && (
                  <>
                    {" "}
                    <span className="count">
                      {openBlockers(reviews.data)}
                      <span className="visually-hidden"> open blocking</span>
                    </span>
                  </>
                )}
                {!reviews.data && reviews.error && <FailedMark />}
              </>
            ),
          },
        ]
      : []),
    {
      key: "inbox",
      label: (
        <>
          Inbox
          {waiting > 0 && (
            <>
              {" "}
              <span className="count">
                {waiting}
                <span className="visually-hidden"> waiting</span>
              </span>
            </>
          )}
          {/* With no count, the tab looks the same as a watch with nothing that waits. */}
          {((!extractions.data && extractions.error) || (!asks.data && asks.error)) && <FailedMark />}
        </>
      ),
    },
    // Only a watch of WT with release checks, or whose list did not load, has the tab (ADR 0024).
    ...(checks.data?.length || (!checks.data && checks.error)
      ? [
          {
            key: "checks" as const,
            label: (
              <>
                Checks
                {!checks.data && checks.error && <FailedMark />}
              </>
            ),
          },
        ]
      : []),
    // Only a watch with searches has the tab. The searches come in the watch read, so the panel has no load state of its own.
    ...(state.data?.watch.searches.length ? [{ key: "searches" as const, label: "Searches" }] : []),
    {
      key: "activity",
      label: (
        <>
          Activity
          {!activity.data && activity.error && <FailedMark />}
        </>
      ),
    },
  ];
  const issue = state.data?.watch.issue ?? null;
  if (issue) {
    tabs.push({
      key: "draft",
      label: (
        <>
          Draft
          {draftFailed && <FailedMark />}
        </>
      ),
    });
  }
  tabs.push({ key: "actions", label: "Actions" });
  const selectTab = (next: Tab) => {
    setTab(next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // The Inbox panel shows before the focus moves, because a hidden element cannot take the focus. The question
  // opens, so the user sees the full question. It opens for this page only: the link is not a choice of the user for
  // the box, so an answered question does not start open after a reload.
  const showQuestion = (questionId: string) => {
    flushSync(() => {
      setTab("inbox");
      boxes.show(boxKey("question", questionId));
    });
    document.getElementById(`${id}-question-${questionId}`)?.focus();
  };
  // The open question that Mark done waits for. The open question of a stopped run does not hold Mark done: its
  // answer resumes no run (doneBlocker in the api).
  const stopped = new Set(state.data?.watch.runs.filter((r) => r.stoppedAt).map((r) => r.id));
  const openQuestion =
    state.data?.entries.find((e) => e.kind === "question" && e.question.status === "open" && !stopped.has(e.question.runId)) ??
    null;
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = tabs.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    selectTab(tabs[(at + step + tabs.length) % tabs.length]!.key);
  };
  // A watch started from a row shows on each row of its issue at once, and a load that started before it is dropped.
  const started = (watch: Watch) =>
    state.update((chat) => {
      if (!chat.facts || !watch.issue) return chat;
      const facts = chat.facts;
      return {
        ...chat,
        facts: {
          ...facts,
          openWatches: new Map(facts.openWatches).set(watch.issue, watch),
          watchedIssues: new Set(facts.watchedIssues).add(watch.issue),
        },
      };
    });
  const changeWatch = (watch: Watch) => {
    watchWrites.current += 1;
    state.update((chat) => ({ ...chat, watch: { ...chat.watch, ...watch } }));
  };
  // The new run shows at once. The watch then tells what waits, as after a sent message.
  const runStarted = (run: Run) => {
    watchWrites.current += 1;
    state.update((chat) => ({ ...chat, watch: { ...chat.watch, runs: [...chat.watch.runs, run], latestRunUnstarted: false } }));
    reloadWatch();
  };
  // The stopped run shows failed at once. The watch then tells what waits, as after a new run.
  const runStopped = (run: Run) => {
    watchWrites.current += 1;
    state.update((chat) => ({ ...chat, watch: { ...chat.watch, runs: chat.watch.runs.map((r) => (r.id === run.id ? run : r)) } }));
    reloadWatch();
  };
  // The new run shows at once and hides Start dev run, and disables Hand off, Merge main and Mark done, so the page does not wait for the next load.
  const handedOff = (r: Run) => {
    watchWrites.current += 1;
    state.update((chat) => ({ ...chat, watch: { ...chat.watch, runs: [...chat.watch.runs, r] } }));
  };
  // A sent message can make Mark done wait for the agent. The watch tells if it does, so the page
  // does not wait for the next load. A failed load keeps the last watch until that load.
  const sent = (message: Message) => {
    state.update((chat) => ({ ...chat, entries: [{ kind: "message", message }, ...chat.entries] }));
    reloadWatch();
  };
  // The PR of the watch shows in the header as an icon link, not on its run rows.
  const prUrl = state.data?.watch.prUrl ?? null;
  // A watch can stay open after the merge of its PR. A done watch shows the done line instead.
  const prMerged = Boolean(state.data?.watch.prMergedAt && !state.data.watch.doneAt);
  // Mark done and Resume are in the Actions tab, so the header tells on each tab that the watch is done.
  // The line gets the focus after Mark done.
  const doneAt = state.data?.watch.doneAt ?? null;
  const doneLine = doneAt && (
    <p id={`${id}-done`} className="card-meta" tabIndex={-1}>
      Watch <span className="badge badge-watch-done">done</span>{" "}
      <Time at={doneAt} />
    </p>
  );
  // The new PR shows in the header at once.
  const setPr = async (url: string) => {
    const watch = await client.watches.setPr(watchId, { prUrl: url });
    flushSync(() => changeWatch(watch));
  };
  // Null: the header shows no start actor.
  const startedBy = state.data?.watch.startedBy ?? null;
  const startedVia = state.data?.watch.startedVia ?? null;
  // The branch of the watch is the branch of its latest run that has one.
  const branch = state.data?.watch.runs.findLast((r) => r.branch)?.branch ?? null;
  const branchLine = branch && (
    <p className="card-meta">
      <span>
        Branch <CopyValue value={branch} label="Copy branch" size={14} />
      </span>
    </p>
  );
  // Only the runner of the team of the watch claims its runs (ADR 0033).
  const teamLine = state.data && <TeamLine team={state.data.watch.team} />;
  // The watch of the test PR of the release checks (ADR 0027).
  const testLine = state.data?.watch.testPr && <TestWatchNote />;
  // The sums of all the runs of the watch. Each load of the watch reads them again.
  const usageLine = <UsageLine usage={state.data?.watch.usage ?? null} label="Tokens of all runs" />;
  // A chat moved from the watches to its own page (ADR 0038): the watch id of a moved chat is its chat id.
  if (!state.data && state.error instanceof ApiRequestError && state.error.status === 404) return <MovedChat id={watchId} />;
  // The page of a watch of another team is under that team.
  if (state.data && state.data.watch.team !== team) return <ToTeamOfItem team={state.data.watch.team} path={`/watches/${encodeURIComponent(watchId)}`} />;
  return (
    <section className="page" aria-labelledby="page-title">
      {/* A new header for each key, so the data of an old key does not show. */}
      {issue ? (
        <IssueHeader key={issue} issue={issue} titleLine prUrl={prUrl} prMerged={prMerged} underTitle={doneLine}>
          {startedBy && (
            <p className="card-meta">
              <span>Started {startedWords(startedBy, startedVia)}</span>
            </p>
          )}
          {testLine}
          {teamLine}
          {branchLine}
          {usageLine}
        </IssueHeader>
      ) : (
        <header className="watch-header">
          <div className="title-line">
            <h1 id="page-title">Watch</h1>
            {prUrl && <PrIconLink url={prUrl} />}
            {prUrl && prMerged && <PrMergedBadge />}
          </div>
          {doneLine}
          {state.data && (
            <p className="card-meta">
              <span>
                Started {startedBy && <>{startedWords(startedBy, startedVia)} </>}
                <Time at={state.data.watch.createdAt} />
              </span>
            </p>
          )}
          {testLine}
          {teamLine}
          {branchLine}
          {usageLine}
        </header>
      )}
      {/* The status is in the page before the hold, so a screen reader reads the line when the hold starts.
          The hold loads the disks only after the watch loads, and not on a done watch. */}
      <div role="status">{state.data && !state.data.watch.doneAt && <DiskHold team={state.data.watch.team} />}</div>
      {/* On each tab, so a message from the agent is read also while the Runs tab shows. */}
      <ChatNews entries={state.data?.entries} noWait={(q) => noWaitText(q, stopped, Boolean(state.data?.watch.doneAt))} />
      {/* The verdict of the merge rule on the PR shows on each tab, as the PR does. */}
      {state.data && <MergeVerdict watch={state.data.watch} running={state.data.watch.runs.some(isActive)} />}
      {/* The Linear documents of the runs show on each tab, as the PR does. A watch that does not load shows only its own error. */}
      {state.data && <DocumentList documents={documents.data ?? null} error={documents.error ?? null} />}
      <div className="tabs" role="tablist" aria-label="Watch" onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {/* The panels stay in the page, so the log is there before the first message.
          A screen reader announces a message only when it goes into a log that is already there. */}
      <div id={`${id}-messages`} role="tabpanel" aria-labelledby={`${id}-messages-tab`} hidden={tab !== "messages"}>
        <LoadState state={state} />
        {state.data && <FactsNote chat={state.data} />}
        {/* An ops watch takes no message: the ops agent reads only the answers to its questions (ADR 0017). */}
        {state.data &&
          (isOps(state.data.watch) ? (
            <p className="card-meta">The ops agent reads only the answers to its questions, not messages.</p>
          ) : (
            <MessageBox
              send={(text) => client.watches.addMessage(watchId, { text })}
              done={Boolean(state.data.watch.doneAt)}
              unstarted={state.data.watch.latestRunUnstarted}
              onSent={sent}
            />
          ))}
        {state.data && <AgentWorking run={state.data.watch.runs.at(-1)} />}
        {!exchanges.data && exchanges.error && (
          <p className="state state-error" role="alert">
            Could not load the marks: {exchanges.error.message}
          </p>
        )}
        {state.data && (
          <ChatLog
            entries={state.data.entries}
            facts={state.data.facts}
            box={boxes.box}
            onStarted={started}
            marks={marks}
            onMark={mark}
          />
        )}
      </div>
      <div id={`${id}-runs`} role="tabpanel" aria-labelledby={`${id}-runs-tab`} hidden={tab !== "runs"}>
        {!rounds.data && rounds.error && (
          <p className="state state-error" role="alert">
            Could not load the replies: {rounds.error.message}
          </p>
        )}
        {state.data && (
          <RunList
            runs={state.data.watch.runs}
            testPr={state.data.watch.testPr}
            prUrl={prUrl}
            rounds={rounds.data ?? []}
            onRound={(round) => rounds.update((list) => list.map((r) => (r.id === round.id ? round : r)))}
            onStopped={runStopped}
          />
        )}
      </div>
      <div id={`${id}-path`} role="tabpanel" aria-labelledby={`${id}-path-tab`} hidden={tab !== "path"}>
        <LoadState state={path} />
        {path.data && <LivePath path={path.data} />}
      </div>
      {pr && (
        <div id={`${id}-review`} role="tabpanel" aria-labelledby={`${id}-review-tab`} hidden={tab !== "review"}>
          <LoadState state={reviews} />
          {reviews.data && (
            <ReviewList
              reviews={reviews.data}
              runs={state.data?.watch.runs ?? []}
              inboxTab={`#${id}-inbox`}
              onShowInbox={() => selectTab("inbox")}
            />
          )}
        </div>
      )}
      <div
        id={`${id}-inbox`}
        role="tabpanel"
        aria-labelledby={`${id}-inbox-tab`}
        hidden={tab !== "inbox"}
        className="stack stack-loose"
      >
        <section aria-labelledby={`${id}-questions-title`}>
          <h2 id={`${id}-questions-title`} className="section-title">
            Questions
          </h2>
          <LoadState state={state} />
          {state.data && (
            <QuestionList
              idPrefix={id}
              questions={questions}
              stoppedRuns={stopped}
              watchDone={Boolean(state.data.watch.doneAt)}
              focusId={focusId}
              box={boxes.box}
              onAnswered={answered}
              onGone={gone}
            />
          )}
        </section>
        <section aria-labelledby={`${id}-extractions-title`}>
          <h2 id={`${id}-extractions-title`} className="section-title">
            Extractions
          </h2>
          <LoadState state={extractions} />
          {extractions.data && (
            <ExtractionList
              extractions={extractions.data}
              fixable={state.data && !state.data.watch.prMergedAt ? fixesHere(state.data.watch.runs.at(-1)) : null}
              open={Boolean(state.data && !state.data.watch.doneAt)}
              onChange={changed}
            />
          )}
        </section>
        <section aria-labelledby={`${id}-asks-title`}>
          <h2 id={`${id}-asks-title`} className="section-title">
            Asks
          </h2>
          <LoadState state={asks} />
          {asks.data && <AskList asks={asks.data} onChange={askChanged} />}
        </section>
      </div>
      <div id={`${id}-checks`} role="tabpanel" aria-labelledby={`${id}-checks-tab`} hidden={tab !== "checks"}>
        <LoadState state={checks} />
        {checks.data && <CheckList checks={checks.data} watchId={watchId} />}
      </div>
      <div id={`${id}-searches`} role="tabpanel" aria-labelledby={`${id}-searches-tab`} hidden={tab !== "searches"}>
        {state.data && <SearchList searches={state.data.watch.searches} />}
      </div>
      <div id={`${id}-activity`} role="tabpanel" aria-labelledby={`${id}-activity-tab`} hidden={tab !== "activity"}>
        <LoadState state={activity} />
        {activity.data && <ActivityList activity={activity.data} runs={state.data?.watch.runs} />}
      </div>
      {issue && (
        <div id={`${id}-draft`} role="tabpanel" aria-labelledby={`${id}-draft-tab`} hidden={tab !== "draft"}>
          <DraftTab issue={issue} onFailed={setDraftFailed} />
        </div>
      )}
      <div id={`${id}-actions`} role="tabpanel" aria-labelledby={`${id}-actions-tab`} hidden={tab !== "actions"}>
        <LoadState state={state} />
        {state.data && (
          <div className="watch-controls">
            {/* A done watch has no PR control, so an open form and its text do not come back after Resume. */}
            {!state.data.watch.doneAt && <WatchPr prUrl={prUrl} onSet={setPr} />}
            {/* The run buttons and Mark done share one row. The reasons and the errors go under it. */}
            <div className="watch-actions">
              {/* A new IssueRuns when the watch goes done or opens again, so the error of an old start
                  does not come back after Resume. */}
              <IssueRuns
                key={state.data.watch.doneAt ? "done" : "open"}
                watch={state.data.watch}
                onStarted={handedOff}
                onChange={changeWatch}
                onFullHandoffSending={setFullHandoffSending}
              />
              <MarkDone
                watch={state.data.watch}
                openQuestion={openQuestion?.kind === "question" ? openQuestion.question.id : null}
                questionLink={(questionId) => `#${id}-question-${questionId}`}
                onShowQuestion={showQuestion}
                extractions={extractions.data ?? null}
                extractionsFailed={Boolean(extractions.error)}
                extractionsTab={`#${id}-inbox`}
                onShowExtractions={() => selectTab("inbox")}
                doneLine={`${id}-done`}
                onChange={changeWatch}
                onStarted={runStarted}
                fullHandoffSending={fullHandoffSending}
                watchLoad={state.data.watchLoad}
                latestLoad={() => watchLoads.current}
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

// The Set PR or Change PR button that opens an inline form for the PR of the watch. The form checks the URL
// with the schema of the API before it sends, and shows the error of the API as it is.
function WatchPr({ prUrl, onSet }: { prUrl: string | null; onSet: (url: string) => Promise<void> }) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // After Save or Cancel, the form goes away. The Set PR or Change PR button gets the focus again.
  const focusButton = useRef(false);
  // The disabled field drops the focus while the PR goes out. After a failed save, the focus goes back to
  // the field when it is enabled again, for a retry.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || sending) return;
    refocus.current = false;
    input.current?.focus();
  });

  const close = () => {
    focusButton.current = true;
    setEditing(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = SetWatchPr.safeParse({ prUrl: value.trim() });
    if (!parsed.success) {
      setInvalid(parsed.error.issues[0]?.message ?? "not a GitHub pull request URL");
      input.current?.focus();
      return;
    }
    setInvalid(null);
    setSending(true);
    try {
      await onSet(parsed.data.prUrl);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      refocus.current = true;
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape" || sending) return;
    event.preventDefault();
    close();
  };

  const button = !editing && (
    <button
      type="button"
      className="secondary"
      onClick={() => {
        setValue(prUrl ?? "");
        setInvalid(null);
        setError(null);
        setEditing(true);
      }}
      ref={(el) => {
        if (el && focusButton.current) {
          focusButton.current = false;
          el.focus();
        }
      }}
    >
      {prUrl ? "Change PR" : "Set PR"}
    </button>
  );

  return (
    <>
      {/* A block, so the grid of the panel does not stretch the button. */}
      {button && <div>{button}</div>}
      {editing && (
        <form className="pr-form" aria-label="Set the PR" onSubmit={submit} onKeyDown={onKeyDown} noValidate>
          <div className="field">
            <label htmlFor={`${id}-pr`}>Pull request URL</label>
            <input
              ref={input}
              id={`${id}-pr`}
              // A text field with the URL keyboard: the value keeps the spaces of a paste, and the trim drops them.
              type="text"
              inputMode="url"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="https://github.com/owner/repo/pull/12"
              autoComplete="off"
              spellCheck={false}
              disabled={sending}
              aria-invalid={invalid ? true : undefined}
              aria-describedby={invalid ? `${id}-pr-error` : undefined}
              autoFocus
            />
            {invalid && (
              <span id={`${id}-pr-error`} className="field-error">
                {invalid}
              </span>
            )}
          </div>
          {error && (
            <p className="state-error" role="alert">
              Could not set the PR: {error}
            </p>
          )}
          <div className="actions">
            <button type="button" className="secondary" disabled={sending} onClick={close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={sending}>
              {sending ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      )}
    </>
  );
}

type RunListProps = {
  runs: Run[];
  // The watch is the watch of the test PR of the release checks: its first run holds the branch.
  testPr: boolean;
  // The PR URL of the watch: the range of a handoff run links to the compare view of its repo.
  prUrl: string | null;
  rounds: ReplyRound[];
  onRound: (round: ReplyRound) => void;
  onStopped: (run: Run) => void;
};

// The runs of the watch, newest first. Under an answer run, the newest reply round of the run. The api gives the stack
// only on the newest run of a worktree, over all watches (Run.stack).
function RunList({ runs, testPr, prUrl, rounds, onRound, onStopped }: RunListProps) {
  if (runs.length === 0) return <p className="state">No runs yet.</p>;
  const running = runs.some(isActive);
  return (
    <ul className="stack" aria-label="Runs">
      {runs.toReversed().map((r) => {
        // The rounds are newest first.
        const round = rounds.find((x) => x.runId === r.id);
        return (
          <li key={r.id} className="run-item">
            <RunCard run={r} onStopped={onStopped} prUrl={prUrl} holdsBranch={holdsBranch(r, testPr)} />
            {round && <RepliesPanel round={round} running={running} onChange={onRound} />}
          </li>
        );
      })}
    </ul>
  );
}

// Mounted once the issue of the watch is known, so the first load already asks for its draft.
// onFailed gets true when the draft could not load and no earlier load gave a draft.
function DraftTab({ issue, onFailed }: { issue: string; onFailed: (failed: boolean) => void }) {
  const client = useClient();
  const draft = useLive(() => loadDraft(client, issue), topicsOf("draft", "questions"));
  const failed = draft.data === undefined && draft.error !== undefined;
  useEffect(() => onFailed(failed), [failed, onFailed]);
  return (
    <>
      <LoadState state={draft} />
      {draft.data !== undefined && (
        <DraftPanel view={draft.data} onChange={(d) => draft.update((view) => view && { ...view, draft: d })} />
      )}
    </>
  );
}

// As in the API: a waiting run is active, because the answer to its question resumes it. An interrupted run
// is active, because the runner resumes it.
const isActive = (r: Run) =>
  r.status === "queued" || r.status === "running" || r.status === "waiting" || r.status === "interrupted";

// The runs that work on the issue of the watch. A handoff, a merge or an answer run works on the PR of the watch.
// A branch with no open PR, or with an open PR that is not the PR of the watch, fails the run, and the run
// row shows why.
const ISSUE_RUNS = [
  // handoff: the steps of the shape that the runner picks, on the PR (ADR 0009, ADR 0031).
  { kind: "handoff", label: "Hand off", noun: "the handoff" },
  // merge: merges main into the branch of the PR, and pushes it (ADR 0013).
  { kind: "merge", label: "Merge main", noun: "the merge" },
  // answer: /answer-pr on the PR. It saves the draft replies to the review threads, and pushes nothing (ADR 0025).
  { kind: "answer", label: "Answer review", noun: "the answer" },
] as const satisfies readonly { kind: StartKind; label: string; noun: string }[];

// The write that IssueRuns has in flight: the start of a run of a kind, or the Full handoff box.
type Sending = StartKind | "full-handoff" | null;

// IssueRuns keeps one sending state for the run starts and the Full handoff box. While one write is in flight,
// the run buttons, the dev run form and the box are disabled. So a run does not start before the flag that
// it reads is set. The box keeps its focus during its own write: it is aria-disabled then, not disabled.
function IssueRuns({
  watch,
  onStarted,
  onChange,
  onFullHandoffSending,
}: {
  watch: WatchWithRuns;
  onStarted: (run: Run) => void;
  onChange: (watch: Watch) => void;
  onFullHandoffSending: (sending: boolean) => void;
}) {
  const client = useClient();
  const id = useId();
  const [sending, setSendingState] = useState<Sending>(null);
  const setSending = (next: Sending) => {
    setSendingState(next);
    onFullHandoffSending(next === "full-handoff");
  };
  const [error, setError] = useState<{ noun: string; message: string } | null>(null);
  // An ops or a check watch has no issue, and takes no other run (ADR 0017, ADR 0024).
  if (!watch.issue || watch.doneAt) return null;
  const running = watch.runs.some(isActive);

  const start = async (kind: StartKind, noun: string) => {
    setSending(kind);
    setError(null);
    try {
      onStarted(await client.runs.create({ watchId: watch.id, kind }));
    } catch (err) {
      setError({ noun, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(null);
    }
  };

  return (
    <>
      {!running && DEV_STATUSES.includes(watch.issueStatus ?? "") && (
        <StartDevRun watchId={watch.id} sending={sending} onSending={setSending} onStarted={onStarted} />
      )}
      <div className="watch-end">
        {running && (
          <span id={`${id}-run`} className="visually-hidden">
            A run of the watch is queued, running, waiting or interrupted.
          </span>
        )}
        {ISSUE_RUNS.map(({ kind, label, noun }) => (
          <button
            key={kind}
            type="button"
            className="secondary"
            disabled={sending !== null || running}
            aria-describedby={running ? `${id}-run` : undefined}
            onClick={() => start(kind, noun)}
          >
            {sending === kind ? "Starting…" : label}
          </button>
        ))}
        <FullHandoff watch={watch} sending={sending} onSending={setSending} onChange={onChange} />
        {error && (
          <p className="state-error" role="alert">
            Could not start {error.noun}: {error.message}
          </p>
        )}
      </div>
    </>
  );
}

// The fullHandoff flag of the watch (ADR 0031): each next handoff run gets shots and full, with no Jev call. A change
// does not touch a run that has its shape.
function FullHandoff({
  watch,
  sending,
  onSending,
  onChange,
}: {
  watch: Watch;
  sending: Sending;
  onSending: (sending: Sending) => void;
  onChange: (watch: Watch) => void;
}) {
  const client = useClient();
  const id = useId();
  const [error, setError] = useState<string | null>(null);

  const set = async (fullHandoff: boolean) => {
    onSending("full-handoff");
    setError(null);
    try {
      onChange(await client.watches.setFullHandoff(watch.id, { fullHandoff }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      onSending(null);
    }
  };

  return (
    <>
      <label className="full-handoff">
        <input
          type="checkbox"
          checked={watch.fullHandoff}
          disabled={sending !== null && sending !== "full-handoff"}
          aria-disabled={sending !== null || undefined}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            if (sending === null) void set(e.target.checked);
          }}
        />
        Full handoff
      </label>
      <p id={`${id}-hint`} className="full-handoff-hint">
        Each next handoff run gets the full proof and the full review, with no Jev call.
      </p>
      {error && (
        <p className="state-error" role="alert">
          Could not set Full handoff: {error}
        </p>
      )}
    </>
  );
}

// A dev run on the issue, after the scoping run or a failed dev run: the issue is in DEV_STATUSES
// and no run of the watch is active. The message is optional: it is the first user message of the run. The
// new run hides the form. IssueRuns keeps the sending state, so a start of any run or a write of the Full handoff
// box disables the form and the run buttons.
function StartDevRun({
  watchId,
  sending,
  onSending,
  onStarted,
}: {
  watchId: string;
  sending: Sending;
  onSending: (sending: Sending) => void;
  onStarted: (run: Run) => void;
}) {
  const client = useClient();
  const id = useId();
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    onSending("dev");
    setError(null);
    try {
      onStarted(await client.watches.startRun(watchId, { kind: "dev", prompt }));
      // The form goes from the page with its button, so the heading of the issue gets the focus.
      document.getElementById("page-title")?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      onSending(null);
    }
  };

  return (
    <form className="start-dev" aria-label="Start dev run" onSubmit={submit}>
      <fieldset className="watch-fields" disabled={sending !== null}>
        <legend className="visually-hidden">Start dev run</legend>
        <div className="field">
          <label htmlFor={`${id}-prompt`}>Message (optional)</label>
          <textarea id={`${id}-prompt`} rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          Could not start the dev run: {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending !== null}>
          {sending === "dev" ? "Starting…" : "Start dev run"}
        </button>
      </div>
    </form>
  );
}

type MarkDoneProps = {
  watch: WatchWithRuns;
  // The ID of the first open question of the runs of the watch. Null when no question is open.
  openQuestion: string | null;
  questionLink: (questionId: string) => string;
  onShowQuestion: (questionId: string) => void;
  // Null until a load gives the extractions: while the first load is in flight, and after failed loads.
  extractions: Extraction[] | null;
  // True when the last load of the extractions failed.
  extractionsFailed: boolean;
  extractionsTab: string;
  onShowExtractions: () => void;
  // The ID of the done line in the header.
  doneLine: string;
  onChange: (watch: Watch) => void;
  onStarted: (run: Run) => void;
  // True while a write of the Full handoff box is in flight. Run again is disabled until it ends.
  fullHandoffSending: boolean;
  // The number of the load that gave the watch, and the number of the newest load that started.
  watchLoad: number;
  latestLoad: () => number;
};

// The flag of the watch that shows the wait of a 409 of Mark done. Null for another error.
const waitOf = (error: string) =>
  (Object.keys(DONE_WAITS) as (keyof typeof DONE_WAITS)[]).find((wait) => DONE_WAITS[wait] === error) ?? null;

// The words of the start actor of a watch in the header, after "Started".
const STARTED_BY: Record<Actor, string> = {
  user: "by the user",
  agent: "by an agent",
  watchtower: "by Watchtower",
  overseer: "by the overseer",
};

// The words after "Started": a start that the overseer sent has its words (overseerWords).
export const startedWords = (startedBy: Actor, via: Via) => overseerWords(startedBy, via) ?? STARTED_BY[startedBy];

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// "a", "a and b", "a, b and c".
const list = (items: string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

// The user ends the watch after a confirm. The button is disabled while a run is active, a question is open, a
// message or an answer waits for the agent or an extraction is unfiled, and until the extractions
// load. One line next to the button tells why, with links to the open question and the Inbox tab. A done
// watch shows Resume, which opens the watch again. The header tells when the watch was done.
function MarkDone({
  watch,
  openQuestion,
  questionLink,
  onShowQuestion,
  extractions,
  extractionsFailed,
  extractionsTab,
  onShowExtractions,
  doneLine,
  onChange,
  onStarted,
  fullHandoffSending,
  watchLoad,
  latestLoad,
}: MarkDoneProps) {
  const client = useClient();
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The element that gets the focus after the next render: the Confirm button, the Mark done button,
  // the reasons, or the done line in the header.
  const focusNext = useRef<"confirm" | "button" | "reason" | "done" | null>(null);
  const confirmGroup = useRef<HTMLDivElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const markButton = useRef<HTMLButtonElement>(null);
  const reasonsLine = useRef<HTMLParagraphElement>(null);
  // When the watch goes done or opens again, also by a poll, the confirm group closes and the old error goes.
  // In the render, so the commit that moves the focus has the Mark done button.
  const done = Boolean(watch.doneAt);
  const [wasDone, setWasDone] = useState(done);
  if (done !== wasDone) {
    setWasDone(done);
    setConfirming(false);
    setError(null);
  }

  // A run that waits only for the publish of its draft does not block: Mark done ends it.
  const running = watch.runs.some((r) => isActive(r) && r.id !== watch.draftWaitRunId);
  const { messageWaits, answerWaits } = watch;
  // The latest run did not start, so a new run reads the message that waits. Null when the page cannot
  // start a run of that kind.
  const latest = watch.runs.at(-1);
  const again = watch.messageWaits && watch.latestRunUnstarted && !running ? startKind(latest) : null;
  // An unfiled extraction waits for the user, or for the runner when the user filed it.
  const toFile = extractions?.filter((e) => e.status === "unfiled" && !e.filing).length ?? 0;
  const filing = extractions?.filter((e) => e.status === "unfiled" && e.filing).length ?? 0;
  const reasons = [
    running && "run",
    openQuestion && "question",
    messageWaits && "message",
    answerWaits && "answer",
    extractions === null && "load",
    (toFile > 0 || filing > 0) && "extractions",
  ].filter((r): r is string => Boolean(r));
  const blocked = reasons.length > 0;
  // What Mark done waits for, in the order of the reasons.
  const waits = [
    running && "a run to end",
    openQuestion && "an answer to the open question",
    messageWaits && (watch.latestRunUnstarted ? "a new run to read the message" : "the reply to the message"),
    answerWaits && "the run to read the answer",
    extractions === null && "the extractions to load",
    toFile > 0 && `${plural(toFile, "unfiled extraction", "unfiled extractions")} to be filed or dropped`,
    filing > 0 && `the runner to file ${plural(filing, "extraction", "extractions")}`,
  ].filter((w): w is string => Boolean(w));
  const cannotStart = messageWaits && watch.latestRunUnstarted && !running && !again && Boolean(latest?.kind);
  const disabled = sending || blocked;
  // The reasons change when a run ends or an extraction is filed. The error of the last Mark done is
  // then old, so it goes away.
  const reasonKey = `${reasons.join(" ")}|${toFile}|${filing}`;
  useEffect(() => {
    setError(null);
  }, [reasonKey]);
  // A 409 for a wait that the page did not show. The wait can end before a load shows it, and then the
  // reasons do not change. A load that started after the error and shows no wait makes the error go.
  const [errorWait, setErrorWait] = useState<{ wait: keyof typeof DONE_WAITS; after: number } | null>(null);
  if (errorWait && watchLoad > errorWait.after && !watch[errorWait.wait]) {
    setErrorWait(null);
    setError(null);
  }
  // A Confirm button that is shown while the button is disabled would send a request that fails.
  // When the group closes with the focus in it, or the button is disabled with the focus on it, the
  // reasons get the focus. The disabled button cannot keep the focus. A layout effect, so it
  // runs before the effect below that moves the focus.
  useLayoutEffect(() => {
    if (!disabled || sending) return;
    if (confirming) {
      if (confirmGroup.current?.contains(document.activeElement)) focusNext.current = "reason";
      setConfirming(false);
    } else if (markButton.current === document.activeElement) {
      focusNext.current = "reason";
    }
  }, [disabled, sending, confirming]);

  // In the commit of the render, so the focus moves before the next paint and does not wait for a
  // timer.
  useLayoutEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    if (target === "confirm") confirmButton.current?.focus();
    if (target === "button") markButton.current?.focus();
    if (target === "reason") reasonsLine.current?.focus();
    if (target === "done") document.getElementById(doneLine)?.focus();
  });

  if (watch.doneAt) {
    const resume = async () => {
      setSending(true);
      setError(null);
      try {
        const changed = await client.watches.reopen(watch.id);
        focusNext.current = "button";
        onChange(changed);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSending(false);
      }
    };
    return (
      <div className="watch-end">
        <button type="button" className="secondary" disabled={sending} onClick={resume}>
          {sending ? "Resuming…" : "Resume"}
        </button>
        {error && (
          <p className="state-error" role="alert">
            Could not resume the watch: {error}
          </p>
        )}
      </div>
    );
  }

  const ask = () => {
    setError(null);
    setConfirming(true);
    focusNext.current = "confirm";
  };
  const cancel = () => {
    setConfirming(false);
    focusNext.current = "button";
  };
  const markDone = async () => {
    setSending(true);
    setError(null);
    setErrorWait(null);
    try {
      const changed = await client.watches.done(watch.id);
      focusNext.current = "done";
      onChange(changed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      const wait = err instanceof ApiRequestError && err.status === 409 ? waitOf(err.message) : null;
      if (wait) setErrorWait({ wait, after: latestLoad() });
      setConfirming(false);
      focusNext.current = "button";
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="watch-end">
      {blocked && (
        <p ref={reasonsLine} className="watch-blocked" tabIndex={-1}>
          {/* The description of the button. The links stay out of it. */}
          <span id={`${id}-reasons`}>
            Mark done waits for {list(waits)}.
            {cannotStart && ` This page cannot start a ${latest?.kind} run again.`}
            {extractions === null && extractionsFailed && " The last load of the extractions failed."}
          </span>
          {openQuestion && (
            <>
              {" "}
              <a
                href={questionLink(openQuestion)}
                onClick={(event) => {
                  event.preventDefault();
                  onShowQuestion(openQuestion);
                }}
              >
                Open the question
              </a>
            </>
          )}
          {(toFile > 0 || filing > 0) && (
            <>
              {" "}
              <a
                href={extractionsTab}
                onClick={(event) => {
                  event.preventDefault();
                  onShowExtractions();
                }}
              >
                Open the Inbox tab
              </a>
            </>
          )}
        </p>
      )}
      {again && (
        <RunAgain
          watch={watch}
          kind={again}
          blocked={fullHandoffSending}
          onStarted={(run) => {
            // The button goes away when the run shows, so the reasons get the focus.
            focusNext.current = "reason";
            onStarted(run);
          }}
        />
      )}
      {confirming ? (
        <div ref={confirmGroup} className="watch-confirm" role="group" aria-labelledby={`${id}-confirm`}>
          <p id={`${id}-confirm`}>Mark this watch done? Resume opens it again.</p>
          <button ref={confirmButton} type="button" className="primary" disabled={sending} onClick={markDone}>
            {sending ? "Marking done…" : "Confirm"}
          </button>
          <button type="button" className="secondary" disabled={sending} onClick={cancel}>
            Cancel
          </button>
        </div>
      ) : (
        <button
          ref={markButton}
          type="button"
          className="primary"
          disabled={disabled}
          aria-describedby={blocked ? `${id}-reasons` : undefined}
          onClick={ask}
        >
          Mark done
        </button>
      )}
      {error && (
        <p className="state-error" role="alert">
          Could not mark the watch done: {error}
        </p>
      )}
    </div>
  );
}

// A watch with an ops run is an ops watch: it takes no other run, no issue and no message (ADR 0017).
const isOps = (watch: WatchWithRuns) => watch.runs.some((r) => r.kind === "ops");

// The kind of a new run that does the work of the run. A run from before the kind was stored is a
// dev run when it has a branch, as in the runner. Null for a kind that the page cannot start.
function startKind(run: Run | undefined): StartKind | null {
  if (!run) return null;
  const kind = StartKind.safeParse(run.kind ?? (run.branch ? "dev" : "scoping"));
  return kind.success ? kind.data : null;
}

// The latest run ended before its agent started, so no agent reads the message that waits. A new run of the same kind,
// with the same prompt, reads it when its agent gets a session. The button is disabled while a write of the Full
// handoff box is in flight, so a handoff run does not start before the flag that it reads is set.
function RunAgain({
  watch,
  kind,
  blocked,
  onStarted,
}: {
  watch: WatchWithRuns;
  kind: StartKind;
  blocked: boolean;
  onStarted: (run: Run) => void;
}) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompt = watch.runs.at(-1)?.prompt ?? "";

  const start = async () => {
    setSending(true);
    setError(null);
    try {
      onStarted(await client.runs.create({ watchId: watch.id, kind, prompt }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <button type="button" className="secondary" disabled={sending || blocked} onClick={start}>
        {sending ? "Starting…" : "Run again"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not start the run: {error}
        </p>
      )}
    </>
  );
}

export function LoadState({ state: { data, error, loading } }: { state: Pick<Live<unknown>, "data" | "error" | "loading"> }) {
  if (loading) return <p className="state" role="status">Loading…</p>;
  if (!error) return null;
  return (
    <p className="state state-error" role="alert">
      {data !== undefined ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
    </p>
  );
}

type ChatLogProps = {
  entries: Entry[];
  facts: PickFacts | null;
  // The minimized or open state of a box, by its key.
  box: (key: string) => Box;
  onStarted: (watch: Watch) => void;
  // The mark controls, by the ID of the agent message that ends the turn of each closed exchange. None: no control.
  marks?: ReadonlyMap<string, MarkTarget>;
  onMark?: (exchangeId: string, value: LabelValue | null) => Promise<void>;
};

// The questions are in the Inbox tab, not in the log.
export function ChatLog({ entries, facts, box, onStarted, marks, onMark }: ChatLogProps) {
  const shown = entries.filter((e) => e.kind !== "question");
  return (
    // The log does not announce: a load re-renders its entries, and a subagent group moves to the top with each
    // new message, so the log would read old messages again. ChatNews reads each new message once.
    <div role="log" aria-label="Messages" aria-live="off">
      {shown.length === 0 ? (
        <p className="state">No messages yet.</p>
      ) : (
        <ol className="stack chat">
          {groupSubagents(shown).map((e) => (
            <li key={e.kind === "subagent" ? `subagent-${e.subagent.id}` : entryKey(e)}>
              {e.kind === "subagent" ? (
                <SubagentMessages group={e} box={box} />
              ) : e.kind === "prompt" ? (
                <UserMessage text={e.run.prompt} createdAt={e.run.createdAt} />
              ) : e.kind === "suggestion" ? (
                <SuggestionList
                  suggestion={e.suggestion}
                  facts={facts}
                  onStarted={onStarted}
                  box={box(boxKey("suggestion", e.suggestion.id))}
                />
              ) : e.kind === "message" ? (
                e.message.author === "user" ? (
                  <UserMessage text={e.message.text} createdAt={e.message.createdAt} withdrawn={e.message.withdrawnAt !== null} />
                ) : (
                  <AgentMessage message={e.message} box={box(boxKey("message", e.message.id))}>
                    {onMark && marks?.has(e.message.id) && <MarkControl target={marks.get(e.message.id)!} onMark={onMark} />}
                  </AgentMessage>
                )
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// The mark of the user on the turn of a closed exchange: the exchange, and the value of its mark, or null for no mark.
export type MarkTarget = { exchangeId: string; value: LabelValue | null };

// The closed exchanges of the runs, and their labels.
async function loadExchanges(client: WebClient, runIds: string[]): Promise<{ exchanges: Exchange[]; labels: ExchangeLabel[] }> {
  const perRun = await Promise.all(runIds.map((id) => Promise.all([client.runs.exchanges(id), client.runs.labels(id)])));
  return { exchanges: perRun.flatMap(([e]) => e), labels: perRun.flatMap(([, l]) => l) };
}

// The mark target of each closed exchange, by the ID of the last message of the main agent of its run with createdAt
// in (startedAt, endedAt]. A closed exchange with no such message gets no target. A subagent message and a note of the
// runner are not targets: the reply of the exchange leaves the notes out too.
export function markTargets(entries: Entry[], { exchanges, labels }: { exchanges: Exchange[]; labels: ExchangeLabel[] }): Map<string, MarkTarget> {
  const agent = entries.flatMap((e) =>
    e.kind === "message" && e.message.author === "agent" && !e.message.subagent && !e.message.note ? [e.message] : [],
  );
  const targets = new Map<string, MarkTarget>();
  for (const x of exchanges) {
    const from = Date.parse(x.startedAt);
    const to = Date.parse(x.endedAt);
    let last: Message | undefined;
    for (const m of agent) {
      const at = Date.parse(m.createdAt);
      if (m.runId === x.runId && at > from && at <= to && (!last || at >= Date.parse(last.createdAt))) last = m;
    }
    if (!last) continue;
    const value = labels.find((l) => l.exchangeId === x.id && l.source === "mark")?.value ?? null;
    targets.set(last.id, { exchangeId: x.id, value });
  }
  return targets;
}

// The mark of the user on the turn: a toggle pair. Check puts right, X puts missed. A press on the current
// value clears the mark.
function MarkControl({ target, onMark }: { target: MarkTarget; onMark: (exchangeId: string, value: LabelValue | null) => Promise<void> }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The buttons keep the focus during the write: they are aria-disabled then, not disabled. A press while sending
  // sends nothing.
  const press = async (value: LabelValue) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await onMark(target.exchangeId, target.value === value ? null : value);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  const buttons = [
    { value: "right" as const, label: "Right", Icon: Check },
    { value: "missed" as const, label: "Missed", Icon: X },
  ];
  return (
    <div className="mark-control" role="group" aria-label="Mark the turn">
      {buttons.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className="icon-button"
          aria-label={label}
          title={label}
          aria-pressed={target.value === value}
          aria-disabled={sending || undefined}
          onClick={() => void press(value)}
        >
          <Icon size={16} aria-hidden="true" />
        </button>
      ))}
      {error && (
        <p className="state-error" role="alert">
          Could not mark the turn: {error}
        </p>
      )}
    </div>
  );
}

type QuestionListProps = {
  // The prefix of the element IDs of the open questions, for links to them.
  idPrefix: string;
  // Newest first.
  questions: Question[];
  // The IDs of the stopped runs of the watch, for the text in place of the answer form.
  stoppedRuns: ReadonlySet<string>;
  // The watch is done, for the same text.
  watchDone: boolean;
  focusId: string | null;
  box: (key: string) => Box;
  onAnswered: (q: Question) => void;
  onGone: (q: Question) => void;
};

// The questions of the runs of the watch, newest first. A question that waits has an answer form. An open question
// that does not wait has a text in place of the form.
function QuestionList({ idPrefix, questions, stoppedRuns, watchDone, focusId, box, onAnswered, onGone }: QuestionListProps) {
  if (questions.length === 0) return <p className="state">No questions.</p>;
  return (
    <ol className="stack chat" aria-label="Questions">
      {questions.map((q) => (
        <li key={q.id} {...(q.status === "open" ? { id: `${idPrefix}-question-${q.id}`, tabIndex: -1 } : {})}>
          {q.status === "open" ? (
            <QuestionCard
              question={q}
              onAnswered={onAnswered}
              onGone={onGone}
              box={box(boxKey("question", q.id))}
              noWait={q.waits ? undefined : noWaitText(q, stoppedRuns, watchDone)}
            />
          ) : (
            <AnsweredQuestion question={q} focus={q.id === focusId} box={box(boxKey("question", q.id))} />
          )}
        </li>
      ))}
    </ol>
  );
}

// The text in place of the answer form of an open question that does not wait. The text names only a fact that the
// page has: the page can be older than the waits value of the question.
function noWaitText(q: Question, stoppedRuns: ReadonlySet<string>, watchDone: boolean): string {
  if (stoppedRuns.has(q.runId)) return "The run stopped: no answer is needed.";
  if (watchDone) return "The watch is done: no answer is needed.";
  return "No answer is needed.";
}

// An item of ChatNews: an entry, or the text in place of the answer form of an open question that does not wait.
type News = Entry | { kind: "no-wait"; question: Question; text: string };

// What a screen reader reads when a load brings new entries from the agent: a message, or an open question.
// With noWait, it also reads the text in place of the answer form when a load makes an open question that waits
// into one that does not wait: the text mounts with the row, and a status that mounts with its text is often not read.
// The first load reads nothing. A load that changes nothing leaves the status as it is. A load that changes
// the list and brings nothing new clears the status, for example when the user answers a question: the old
// text names a question that is not open now.
export function ChatNews({ entries, noWait }: { entries: Entry[] | undefined; noWait?: (q: Question) => string }) {
  const news = entries?.flatMap((e): News[] => {
    if (e.kind === "message") return e.message.author === "agent" ? [e] : [];
    if (e.kind !== "question" || e.question.status !== "open") return [];
    return noWait && !e.question.waits ? [e, { kind: "no-wait", question: e.question, text: noWait(e.question) }] : [e];
  });
  const { items, seq } = useAdded(news, newsKey);
  return (
    <div className="visually-hidden" role="status" aria-label="New messages">
      {items.length > 0 && (
        <span key={seq}>
          {/* Oldest first, as the agent wrote them. */}
          {items.toReversed().map((e) => (
            <span key={newsKey(e)}>{`${newsLine(e)} `}</span>
          ))}
        </span>
      )}
    </div>
  );
}

function newsKey(e: News): string {
  return e.kind === "no-wait" ? `no-wait-${e.question.id}` : entryKey(e);
}

function newsLine(e: News): string {
  if (e.kind === "message") return `${e.message.subagent?.label ?? "Agent"}: ${firstLine(e.message.text)}`;
  if (e.kind === "no-wait") return `${e.text} Question: ${e.question.question}`;
  return e.kind === "question" ? `Question: ${e.question.question}` : "";
}

// The messages of each subagent go into one group, at the place of the newest message of the subagent.
// The other entries stay as they are.
function groupSubagents(entries: Entry[]): (Entry | SubagentGroup)[] {
  const items: (Entry | SubagentGroup)[] = [];
  const groups = new Map<string, SubagentGroup>();
  for (const e of entries) {
    const subagent = e.kind === "message" ? e.message.subagent : null;
    if (e.kind !== "message" || !subagent) {
      items.push(e);
      continue;
    }
    const group = groups.get(subagent.id);
    if (group) {
      group.messages.push(e.message);
    } else {
      const added: SubagentGroup = { kind: "subagent", subagent, messages: [e.message] };
      groups.set(subagent.id, added);
      items.push(added);
    }
  }
  return items;
}

// One note above the messages for all the lists, when the last load of the facts failed. Only a watch with a suggestion
// loads them. With old facts, the rows may be out of date. Without facts, they show the key and the summary only.
// A load that succeeds removes the note.
export function FactsNote({ chat }: { chat: Pick<Chat, "facts" | "factsFailed"> }) {
  if (!chat.factsFailed) return null;
  return chat.facts ? (
    <p className="state" role="status">
      Could not load the issues. The suggestions may be out of date.
    </p>
  ) : (
    <p className="state state-error" role="alert">
      Could not load the issues. The suggestions show the key and the summary only.
    </p>
  );
}

// The entries and the facts of the suggestions of a watch or a chat: the prompts of its runs, the questions of each run
// when questions is true, its messages and its suggestions. Newest first.
export async function loadEntries(
  client: WebClient,
  { runs, suggestions, messages, questions }: { runs: Run[]; suggestions: Suggestion[]; messages: Message[]; questions: boolean },
  last: () => PickFacts | null,
): Promise<{ entries: Entry[]; facts: PickFacts | null; factsFailed: boolean }> {
  const keys = suggestedKeys(suggestions);
  const [perRun, loaded] = await Promise.all([
    Promise.all(runs.map((run) => (questions ? runEntries(client, run) : promptEntry(run)))),
    suggestions.length ? loadPickFacts(client, keys).catch(() => undefined) : null,
  ]);
  const facts = loaded === undefined ? kept(last(), keys) : loaded;
  const entries: Entry[] = [
    ...perRun.flat(),
    ...messages.map((message) => ({ kind: "message" as const, message })),
    ...suggestions.map((suggestion) => ({ kind: "suggestion" as const, suggestion })),
  ];
  // Newest first. The reverse of the oldest-first sort keeps entries with the same time in reverse order too.
  return { entries: entries.toSorted((a, b) => at(a).localeCompare(at(b))).reverse(), facts, factsFailed: loaded === undefined };
}

// last: the facts of the page. A failed load of the facts keeps them only when they have each key of the rows. The
// facts of a load have only the issues of its keys, so they do not tell about a key of a new list.
async function loadChat(
  client: WebClient,
  watchId: string,
  last: () => PickFacts | null,
): Promise<Omit<Chat, "watchLoad">> {
  const [watch, messages] = await Promise.all([client.watches.get(watchId), client.watches.messages(watchId)]);
  return { watch, ...(await loadEntries(client, { runs: watch.runs, suggestions: watch.suggestions, messages, questions: true }, last)) };
}

function kept(last: PickFacts | null, keys: string[]): PickFacts | null {
  return last && keys.every((key) => last.keys.has(key)) ? last : null;
}

// The keys of the rows of all the lists, each key once.
function suggestedKeys(suggestions: Suggestion[]): string[] {
  return [...new Set(suggestions.flatMap((s) => s.items.map((item) => item.issue)))];
}

const promptEntry = (run: Run): Entry[] => (run.prompt.trim() ? [{ kind: "prompt", run }] : []);

async function runEntries(client: WebClient, run: Run): Promise<Entry[]> {
  const prompt = promptEntry(run);
  // The API takes a question for a run in any status, so a run that did not start also gets the read.
  const questions = await client.questions.list({ runId: run.id });
  return [...prompt, ...questions.map((question) => ({ kind: "question" as const, question }))];
}

function at(e: Entry): string {
  if (e.kind === "prompt") return e.run.createdAt;
  if (e.kind === "suggestion") return e.suggestion.createdAt;
  return e.kind === "message" ? e.message.createdAt : e.question.createdAt;
}

function entryKey(e: Entry): string {
  if (e.kind === "prompt") return `prompt-${e.run.id}`;
  if (e.kind === "suggestion") return `suggestion-${e.suggestion.id}`;
  return e.kind === "message" ? e.message.id : e.question.id;
}

// A withdrawn message went to no agent.
function UserMessage({ text, createdAt, withdrawn = false }: { text: string; createdAt: string; withdrawn?: boolean }) {
  return (
    <article className={withdrawn ? "row message message-user message-withdrawn" : "row message message-user"} aria-label="Your message">
      <p className="card-meta">
        <span>You</span>
        <Time at={createdAt} />
        {withdrawn && <span className="badge">withdrawn</span>}
        <CopyButton text={text.trim()} size={14} />
      </p>
      <p className="message-text">{text.trim()}</p>
    </article>
  );
}

// send: the write of the message to the watch or the chat. doneText: the line above a message that did not go out,
// when done is true. unstartedText: the line under the field when unstarted is true.
type MessageBoxProps = {
  send: (text: string) => Promise<Message>;
  done: boolean;
  doneText?: string;
  unstarted: boolean;
  unstartedText?: string;
  onSent: (message: Message) => void;
};

// The user writes to the agent of the latest run. The agent answers in the Messages tab after its turn.
// A done watch and a closed chat have no box. The text that the user wrote and did not send stays on the page, so
// that the user can copy it. When the latest run did not start, the box tells the user that no agent
// reads the message now.
export function MessageBox({
  send,
  done,
  doneText = "The watch is done. This message did not go to the agent:",
  unstarted,
  unstartedText = "The latest run did not start, so no agent reads this message now. A new run reads it when it starts.",
  onSent,
}: MessageBoxProps) {
  const id = useId();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // The field error is about the text. The send error is about the request.
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // The disabled fieldset drops the focus while the message goes out. After the render that enables
  // the box again, the focus goes back to it for the next message.
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || sending) return;
    refocus.current = false;
    textRef.current?.focus();
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldError(null);
    const parsed = CreateMessage.safeParse({ text });
    if (!parsed.success) {
      setFieldError("Write a message.");
      textRef.current?.focus();
      return;
    }
    setSending(true);
    try {
      const message = await send(text);
      setText("");
      onSent(message);
    } catch (err) {
      setError(`Could not send the message: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSending(false);
      refocus.current = true;
    }
  };

  if (done) {
    if (!text.trim()) return null;
    return (
      <section className="card message-unsent" aria-labelledby={`${id}-unsent`}>
        <p id={`${id}-unsent`} className="card-meta">
          {doneText}
        </p>
        <p className="message-text">{text.trim()}</p>
      </section>
    );
  }

  return (
    <form className="card message-form" aria-label="Send a message" onSubmit={submit} noValidate>
      <fieldset className="watch-fields" disabled={sending}>
        <legend className="visually-hidden">Send a message</legend>
        <div className="field">
          <label htmlFor={`${id}-text`}>Message</label>
          <textarea
            ref={textRef}
            id={`${id}-text`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Write to the agent"
            rows={3}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={
              [unstarted ? `${id}-unstarted` : null, fieldError ? `${id}-text-error` : null].filter(Boolean).join(" ") ||
              undefined
            }
          />
          {unstarted && (
            <span id={`${id}-unstarted`} className="card-meta">
              {unstartedText}
            </span>
          )}
          {fieldError && (
            <span id={`${id}-text-error`} className="field-error">
              {fieldError}
            </span>
          )}
        </div>
      </fieldset>
      {error && (
        <p className="state-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </form>
  );
}

// Collapsed at first. The key of its list item keeps the element, so a load keeps it open or closed.
function SubagentMessages({ group: { subagent, messages }, box }: { group: SubagentGroup; box: (key: string) => Box }) {
  return (
    <details className="row subagent">
      <summary>
        {subagent.label} · {plural(messages.length, "message", "messages")}
      </summary>
      <ol className="stack subagent-messages">
        {messages.map((m) => (
          <li key={m.id}>
            <AgentMessage message={m} box={box(boxKey("message", m.id))} />
          </li>
        ))}
      </ol>
    </details>
  );
}

// An agent message starts open. Minimized, it shows the label and its first line. The text describes the eye button:
// the full text when the box is open, the first line when it is minimized.
// children: the mark control of the turn, in the box of the message and shown also when the message is minimized.
function AgentMessage({ message, box, children }: { message: Message; box: Box; children?: ReactNode }) {
  const bodyId = useId();
  const { open, toggle } = useBoxOpen(box, true);
  const lineId = `${bodyId}-line`;
  const label = message.subagent?.label ?? "Agent";
  const line = firstLine(message.text);
  return (
    <article className="row message" aria-label={message.subagent ? "Subagent message" : "Agent message"}>
      <div className="box-head">
        {open ? (
          <p className="card-meta">
            <span>{label}</span>
            <Time at={message.createdAt} />
            <CopyButton text={message.text} size={14} />
          </p>
        ) : (
          <p className="card-meta box-line">
            <span>{label}</span>
            <span id={lineId} className="box-line-text">
              {line}
            </span>
            <CopyButton text={message.text} size={14} />
          </p>
        )}
        <BoxToggle open={open} controls={bodyId} describedBy={open ? bodyId : lineId} onToggle={toggle} />
      </div>
      <div id={bodyId} hidden={!open}>
        {/* The message has no card title, so its headings go below the page title. */}
        <Markdown text={message.text} top={2} />
      </div>
      {children}
    </article>
  );
}

// The first line of a Markdown text that has words, without the marks of a heading, a list item or a quote.
function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.replace(/^\s*(#+|[-*+]|\d+\.|>)\s+/, "").trim();
}

// An answered question starts minimized to one line. A question that the user answers on this page opens, so the
// focus lands on the full row. A load can show the answer before the answer of the user returns, so the box opens
// also when the focus comes after the start.
function AnsweredQuestion({ question, focus, box }: { question: Question; focus: boolean; box: Box }) {
  const { answer } = question;
  const option = question.options.find((o) => o.key === answer?.optionKey);
  const answerText = option?.label ?? answer?.text ?? "No answer recorded";
  // A decision of the agent (record_decision) did not wait for the user. Its badge and its reason show it apart.
  const auto = answer?.answeredBy === "agent";
  // An answer that the overseer sent (ADR 0040).
  const by = answer && overseerWords(answer.answeredBy, answer.via);
  const badge = auto ? (
    <span className="badge badge-auto-resolved">auto-resolved</span>
  ) : (
    <>
      <span className="badge badge-done">answered</span>
      {by && <span className="via">{by}</span>}
    </>
  );
  const ref = useRef<HTMLElement>(null);
  const bodyId = useId();
  const { open, toggle } = useBoxOpen(box, focus, { opensLater: true });
  const titleId = `${bodyId}-q`;
  // The form goes away with the answer. The focus goes to the answered row, not to the body.
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus]);
  return (
    <article ref={ref} className="row" aria-label={question.question} tabIndex={-1}>
      <div className="box-head">
        {open ? (
          <p className="card-meta">
            {badge}
            {answer && <Time at={answer.answeredAt} />}
          </p>
        ) : (
          <p className="card-meta box-line">
            {badge}
            <span id={titleId} className="box-line-text">
              {question.question}
            </span>
            <span className="box-line-answer">{answerText}</span>
          </p>
        )}
        <BoxToggle open={open} controls={bodyId} describedBy={titleId} onToggle={toggle} />
      </div>
      <div id={bodyId} hidden={!open}>
        <h2 id={open ? titleId : undefined} className="card-title">
          {question.question}
        </h2>
        <dl className="facts">
          <dt>Answer</dt>
          <dd>{answerText}</dd>
          {option && answer?.text && (
            <>
              <dt>{auto ? "Reason" : "Note"}</dt>
              <dd>{answer.text}</dd>
            </>
          )}
        </dl>
      </div>
    </article>
  );
}

// The team of a watch and the repo of its runner. A team with no runner report has no runner.
export function TeamLine({ team }: { team: string }) {
  return (
    <p className="card-meta">
      <span>Team {team}</span>
      <RepoOf team={team} />
    </p>
  );
}
