import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Link, Navigate, useLocation, useParams } from "react-router";
import {
  ApiRequestError,
  type Ask,
  type ExchangeLabel,
  type Extraction,
  type LabelValue,
  type Message,
  type Question,
  type Run,
  type Watch,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { boxKey, useChatBoxes } from "../components/ChatBox.tsx";
import { ChatLog, markTargets } from "../components/chat/ChatLog.tsx";
import { ChatNews } from "../components/chat/ChatNews.tsx";
import { FactsNote } from "../components/chat/FactsNote.tsx";
import { MessageBox } from "../components/chat/MessageBox.tsx";
import { noWaitText, QuestionList } from "../components/chat/QuestionList.tsx";
import { DiskHold } from "../components/DiskHold.tsx";
import { FailedMark } from "../components/FailedMark.tsx";
import { IssueHeader } from "../components/IssueHeader.tsx";
import { LoadState } from "../components/LoadState.tsx";
import { TeamLine } from "../components/TeamLine.tsx";
import { TestWatchNote } from "../components/TestWatch.tsx";
import { UsageLine } from "../components/UsageLine.tsx";
import { MergeVerdict } from "../components/MergeVerdict.tsx";
import { LivePath } from "../components/WatchPath.tsx";
import { PrMergedBadge } from "../components/PrMergedBadge.tsx";
import { CopyValue } from "../components/CopyButton.tsx";
import { PrIconLink } from "../components/IconLinks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { Time } from "../components/Time.tsx";
import { liveKey, loaded, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { openCount, useOpenAsks, withAskChange } from "../openAsks.tsx";
import { useUnfiledExtractions, withChange } from "../unfiledExtractions.tsx";
import { ActivityList } from "./Activity.tsx";
import { AskList } from "./Asks.tsx";
import { CheckList } from "./Checks.tsx";
import { DocumentList } from "./Documents.tsx";
import { SearchList } from "./Searches.tsx";
import { ExtractionList, fixesHere, unfiledCount } from "./Extractions.tsx";
import { openBlockers, prOf, ReviewList } from "./Reviews.tsx";
import { AgentWorking } from "./RunCard.tsx";
import type { PickFacts } from "./Suggestions.tsx";
import { DraftTab } from "./watch/DraftTab.tsx";
import { IssueRuns } from "./watch/IssueRuns.tsx";
import { MarkDone } from "./watch/MarkDone.tsx";
import { RunList } from "./watch/RunList.tsx";
import { isActive, isOps } from "./watch/runs.ts";
import { loadChat, loadExchanges } from "./watch/watch-data.ts";
import { WatchPr } from "./watch/WatchPr.tsx";
import { chatPath, ownerPath } from "../owner.ts";
import { startedWords } from "../writer.ts";
import { teamPath, useTeam } from "../team.tsx";
import { ToTeamOfItem } from "../teamRoutes.tsx";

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
  // A run has no team: the page with no team loads the watch or the chat and goes on to its team.
  if (data) return <Navigate to={ownerPath(data) ?? watches} replace />;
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

// Each load of a watch gets a number when it starts: the loads of the page and the one-off loads after an action. A
// one-off load that ends after a newer load is dropped. The saved data (useLive) keeps its number over each mount.
const watchLoads = { current: 0 };

function WatchChat({ watchId }: { watchId: string }) {
  const team = useTeam();
  const client = useClient();
  const openQuestions = useOpenQuestions();
  const unfiledExtractions = useUnfiledExtractions();
  const openAsks = useOpenAsks();
  const id = useId();
  // The facts on the page. A load reads them when it ends, so loads that overlap keep the newest facts.
  const facts = useRef<PickFacts | null>(null);
  // Each direct write of the watch on the page. A one-off load that started before a write is dropped, so it
  // does not put the watch from before the write on the page.
  const watchWrites = useRef(0);
  const state = useLive(() => {
    const load = ++watchLoads.current;
    return loadChat(client, watchId, () => facts.current).then((chat) => ({ ...chat, watchLoad: load }));
  }, topicsOf("watch", "messages", "questions"), liveKey("watchChat", watchId));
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
  const extractions = useLive(() => client.watches.extractions(watchId), topicsOf("extractions"), liveKey("watchExtractions", watchId));
  const asks = useLive(() => client.watches.asks(watchId), topicsOf("asks"), liveKey("watchAsks", watchId));
  // The release checks and their check runs: each team has them (ADR 0033).
  const checks = useLive(() => client.watches.checks(watchId), topicsOf("checks"), liveKey("watchChecks", watchId));
  const documents = useLive(() => client.watches.documents(watchId), topicsOf("documents"), liveKey("watchDocuments", watchId));
  const activity = useLive(() => client.watches.activity(watchId), topicsOf("activity"), liveKey("watchActivity", watchId));
  const rounds = useLive(() => client.watches.replyRounds(watchId), topicsOf("replyRounds"), liveKey("watchReplyRounds", watchId));
  const path = useLive(() => client.watches.path(watchId), topicsOf("path"), liveKey("watchPath", watchId));
  // The closed exchanges of the runs of the watch and their labels, for the mark controls. The key loads them
  // again for a new run.
  const runIds = state.data?.watch.runs.map((r) => r.id) ?? [];
  const exchanges = useLive(() => loadExchanges(client, runIds), topicsOf("labels"), liveKey("exchanges", ...runIds));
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
    liveKey("reviews", pr?.repo, pr?.pr),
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
  const gone = (q: Question) => void client.questions.get(q.id).then(answered, () => {});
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
    // Only a watch with release checks, or whose list did not load, has the tab (ADR 0024).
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
      <ChatNews entries={loaded(state)?.entries} noWait={(q) => noWaitText(q, stopped, Boolean(state.data?.watch.doneAt))} />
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
        {state.data && <AgentWorking run={state.data.watch.runs.at(-1)} stale={state.saved} />}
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
            stale={state.saved}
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
        {checks.data && <CheckList checks={checks.data} watchId={watchId} team={team} />}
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
