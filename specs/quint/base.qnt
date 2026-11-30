// The shared state of the Watch Tower process, and the pure rules over it.
//
// Models: watches, runs, questions and wakeups, with the run statuses of the contract
// (packages/contract/src/schemas/: RunStatus and RunKind in runs.ts, QuestionStatus in questions.ts,
// WakeupReason in wakeups.ts).
// Also the runner and supervisor processes, the runner lease, the pull request of each watch, the
// commit of main, the dev-run fields and the blockers (segment 4), the extractions (segment 5), and the
// issues, sightings, drafts and waiting messages (segment 6), and the stop of a run by the user (WT-697).
// Leaves out: text and asks. A segment adds the fields that it needs to World, in a block with its
// name, and emptyWorld gives them a start value.
// Maps to the code: a world is the store of the api (packages/api/src/db/schema.ts). An id set is
// small and fixed: an entity that does not exist yet has the status NoRun or NoQuestion.
module base {
  // --- Ids --------------------------------------------------------------------------------

  pure val WATCHES = 1.to(4)
  pure val RUNS = 1.to(9)
  pure val QUESTIONS = 1.to(3)

  // The processes: two runners, so that the model has a second runner that takes the lease, and the
  // supervisor of the ops runs (ADR 0017).
  pure val RUNNERS = Set(1, 2)
  pure val SUPERVISOR = 3
  pure val PROCS = RUNNERS.union(Set(SUPERVISOR))

  // Each run belongs to one fixed watch. A chat is no watch (ADR 0038), so the model has no chat and no chat run.
  pure val runWatch: int -> int = Map(1 -> 1, 2 -> 2, 3 -> 3, 4 -> 4, 5 -> 1, 6 -> 2, 7 -> 2, 8 -> 2, 9 -> 3)

  // --- Types ------------------------------------------------------------------------------

  type RunStatus = NoRun | Queued | Running | Waiting | Interrupted | Done | Failed
  type RunKind = Scoping | DevRun | Review | Handoff | Merge | Answer | Ops | Check
  type QuestionStatus = NoQuestion | Open | Answered
  type WakeupReason = QuestionAnswered | ChatReply | RunnerRestarted | UsageLimit

  // Who answered a question. The code stores "user" for both a person and the overseer: the
  // overseer answers through the same api. The model keeps them apart. ByRunner: only the merge check
  // of the runner that merges a PR (pr.qnt). It answers no question and decides nothing. ByWatchtower: the api
  // closes an open question of a run that fails and reads no answer: a refused resume (issue.qnt, WT-704), or the
  // interrupt at LIMIT (interruptRun, WT-897). Its answer has no wakeup.
  type Answerer = Nobody | ByUser | ByOverseer | ByRunner | ByWatchtower

  type PrStatus = NoPr | PrOpen | PrMerged | PrClosed

  // The pull request of a watch, as GitHub has it, and what the api stored of it.
  type Pr = {
    status: PrStatus,
    // The clock when the watch got the PR: its identity, and prOpenedAt.
    id: int,
    // Behind main, and with a conflict on the merge of main.
    behind: bool,
    conflicts: bool,
    mergedBy: Answerer,
    // At the merge, a handoff run of this PR was done.
    mergedAfterHandoff: bool,
    // prMergedAt and mergeDoneAt of the watch.
    mergedSeen: bool,
    mergeDone: bool,
    // The number of times that the merge ended the watch.
    mergeEnds: int,
    // A dev run or a merge run ended done with this PR, and the runner did not queue its handoff yet.
    handoffDue: bool,
    // A merge run made the handoff due.
    dueByMerge: bool,
    // The handoff runs of this PR that the runner queued.
    autoHandoffs: int,
    // The ends of the merge runs of this PR that ended done: each pushes a new head that no round covers.
    mergePushes: int,
    // --- The composition (process.qnt) ---
    // The clock of the last push to the head of the PR: open_pr of a dev run, push_branch of a handoff run, the end
    // of a merge run that ends done, and the send of the replies of an answer run. The clock is the head.
    pushedAt: int,
    // The newest review round of the PR (the rounds of reviews.ts): its reviewer run, 0 for none. Closed: close_review
    // set its coversSha, and coversAt is the head that it covers.
    roundBy: int,
    roundClosed: bool,
    coversAt: int,
    // The clock of the last close of a round of the PR, 0 for none.
    reviewedAt: int,
    // At the merge, a round of the PR closed after the last push (reviewedAt > pushedAt).
    mergedAtRound: bool,
    // The answer run whose saved reply round waits for the send of the user, 0 for none, and the head at the save.
    replies: int,
    repliesAt: int,
    // A send of the replies pushed while the newest round was open. open_review of a new round clears it.
    sentInRound: bool,
  }

  type Run = {
    status: RunStatus,
    kind: RunKind,
    // A turn of the agent is in progress. Running without a turn is a run with no heartbeat:
    // the heartbeat check interrupts it.
    inTurn: bool,
    // The agent asked a question in this turn (tools.asked() in packages/runner/src/agent-turn.ts).
    asked: bool,
    // The process whose turn the api knows: the last change to running. 0 for none.
    turnBy: int,
    // The clock of the last write of the run (updatedAt).
    updatedAt: int,
    // A merge run: the commit of main that it merges. A handoff, merge or answer run: the PR of its watch
    // when it was queued.
    baseSha: int,
    forPr: int,
    // --- Segment 4 (implementation) ---
    // The clock at the create of the run. The latest run of a watch gets the chat messages.
    createdAt: int,
    // The blockers that hold a queued dev run (Run.heldBy). Empty: the claim can take it.
    heldBy: Set[int],
    // The branch that the worktree of a dev run starts off (Run.base): 0 for main, else a blocker.
    base: int,
    // The agent has an Agent SDK session (sdkSessionId): a chat message can resume the run.
    session: bool,
    // The worktree has changes that are not committed, and the branch has commits ahead of its base.
    dirty: bool,
    ahead: bool,
    // The run has a PR (Run.prUrl), and the branch that the PR goes into: 0 for main, else a blocker.
    prUrl: bool,
    prInto: int,
    // hand_back moved the issue to Scoping in a turn of the run.
    handedBack: bool,
    // The branches on origin that the run pushed: 0 for main, else the issue of the branch.
    pushed: Set[int],
    // The status of the run before a chat turn (chatBefore), NoRun for none.
    chatBefore: RunStatus,
    // tools.pr() and tools.handedBack() of the current turn.
    turnPr: PrCall,
    turnHandedBack: bool,
    // Checks: the claim took the run while it was held, and the run started while Linear held it.
    claimedHeld: bool,
    startedHeld: bool,
    // Check: the run started while an open blocker in its team had an active dev run and no branch on origin
    // (ADR 0020). The flag reads the world, not orderOf.
    startedOnComing: bool,
    // --- Segment 6 (issues and sightings) ---
    // createdAt and session above are also of segment 6.
    // A chat-reply turn on a waiting run: the run waits again after the turn (keepWaiting in packages/runner/src/poll.ts).
    keepWaiting: bool,
    // The dev run that Dev on a sighting started (Run.fromSighting). Its claim also takes an issue in Backlog or Scoping.
    fromSighting: bool,
    // --- Stop (WT-697) ---
    // The user stopped the run (Run.stoppedAt): the lock against each write that makes the run active again.
    stopped: bool,
    // --- The rules only ---
    // The run failed at least once after its queue. A chat turn or an answer can resume a failed run, so its
    // status alone does not show that it failed. The api stores no such field: only the rules read it.
    failedOnce: bool,
  }

  type Question = {
    runId: int,
    status: QuestionStatus,
    // Only a person can answer it: a human action or a tech decision that the user owns. The code
    // has no such field. The overseer judges it from the text.
    needsUser: bool,
    // The overseer left it for the user.
    deferred: bool,
    answeredBy: Answerer,
    askedAt: int,
    answeredAt: int,
  }

  type Wakeup = {
    // The clock at its creation: unique, and in the order of the creation.
    id: int,
    reason: WakeupReason,
    runId: int,
    // The question of a QuestionAnswered wakeup, else 0.
    ref: int,
    acked: bool,
    // False when the ack gave the wakeup back, or dropped it, with no turn.
    delivered: bool,
    // The number of turns that gave it to the agent.
    given: int,
  }

  // A runner or the supervisor.
  type Proc = {
    up: bool,
    // It reaches the api. A process that is up and does not reach it still runs its turns.
    linked: bool,
    // The runs whose agent turn this process runs.
    turns: Set[int],
    // The wakeups that this process gave to a turn and did not ack yet (delivered in packages/runner/src/acks.ts). A
    // crash loses them.
    delivered: Set[int],
  }

  // --- Segment 6 (issues and sightings) ---
  // The issue ids, the Linear statuses (ADR 0003), and the sighting of an issue (packages/api/src/db/schema.ts:
  // issues, sightings, sighting_hints, drafts). NoIssue: Linear has no such issue yet, or the store has no row.
  pure val ISSUES = Set(1, 2)
  type IssueStatus = NoIssue | Backlog | InScoping | Todo | InProgress | InReview | IssueDone | IssueCanceled
  type SightingStatus = NoSighting | SightingOpen | Watched | Dismissed
  type Hint = NoHint | HintDev | HintScoping
  type SightingAction = NoSightingAction | Scope | Dev | Dismiss

  type Issue = {
    // The status in Linear, and the status in the issue store of the api (the sync copies it).
    linear: IssueStatus,
    cache: IssueStatus,
    // The current sighting of the issue. A delete of an open sighting gives NoSighting.
    sighting: SightingStatus,
    // Jev's hint for the current version of the issue.
    hint: Hint,
    decision: SightingAction,
    decidedBy: Answerer,
    // The hint at the decision.
    decidedHint: Hint,
    // The watches that the current sighting started.
    starts: int,
    // The draft of the issue as the root (ADR 0008): the run that holds it, 0 for none.
    draftRun: int,
    // The draft has the spec of the root (a doc of the root).
    spec: bool,
    // The run of the scoping-complete wakeup that waits for the runner, 0 for none.
    publishing: int,
    // completedAt of the draft.
    published: bool,
    // The publish moved the issue to Todo while a question of the issue was open.
    movedWithOpen: bool,
    // The watch of the scoping run that the publish ended done with the issue in Todo: the queue of the dev run
    // after the publish (ADR 0020) did not run yet. 0 for none.
    devWatch: int,
  }

  pure val noIssue: Issue = {
    linear: NoIssue, cache: NoIssue, sighting: NoSighting, hint: NoHint, decision: NoSightingAction, decidedBy: Nobody,
    decidedHint: NoHint, starts: 0, draftRun: 0, spec: false, publishing: 0, published: false, movedWithOpen: false,
    devWatch: 0,
  }

  type World = {
    watchDone: int -> bool,
    runs: int -> Run,
    questions: int -> Question,
    wakeups: Set[Wakeup],
    procs: int -> Proc,
    prs: int -> Pr,
    // The commit of main, as a counter.
    mainSha: int,
    // The runner that holds the runner lease (POST /runner/lease), 0 for none.
    leaseHolder: int,
    // A turn stopped at a Claude usage limit, and the reset did not come yet.
    usagePause: bool,
    // A counter that orders the events, for the witnesses.
    clock: int,
    // --- Segment 4 (implementation) ---
    // The blockers in Linear and on origin, and in the copy: open or not.
    blockers: int -> Blocker,
    blockerCopy: int -> bool,
    // The blocker has an active dev run (queued, running, waiting or interrupted) in the api (ADR 0020).
    blockerActive: int -> bool,
    // The clock of the last sync of the copy (lastSyncAt).
    lastSync: int,
    // The base of the newest dev run of the issue that made its branch, -1 when no run made it.
    issueBranch: int -> int,
    // --- Segment 5 (extractions) ---
    extractions: int -> Extraction,
    // The latest run of each watch (latestRun in packages/api/src/routes/messages.ts), 0 for none. Only the
    // actions of segment 5 write it.
    latestRun: int -> int,
    // The runs whose turn a Fix here message started, until the turn ends.
    fixTurns: Set[int],
    // WATCHTOWER_EXTRACTION_AUTO=1: the api does the action of the Jev hint.
    extractionAuto: bool,
    // --- End of segment 5 ---
    // --- Segment 6 (issues and sightings) ---
    // The issues: the Linear status, the copy in the issue store of the api, and the sighting. Segment 4
    // reads the status and the copy.
    issues: int -> Issue,
    // A watch that started, and the issue of the watch, 0 for none.
    watchStarted: int -> bool,
    watchIssue: int -> int,
    // A user message of the watch has no chat-reply wakeup that waits or that the agent read.
    msgWaits: int -> bool,
    // The runs whose claim or resume started a turn while Linear had their issue Done or Canceled.
    startsOnClosed: Set[int],
    // The wakeups that a resume acked with no turn, as Linear had the issue of the run Done or Canceled. In
    // process.qnt also as the PR of a handoff, merge or answer run was not open. An answer has a delivered ack. A
    // chat-reply wakeup of a closed issue has an ack with delivered false, and it is here only when the api withdrew
    // its message (refuseChatIds). A chat-reply wakeup of a PR that is not open has a delivered ack.
    refusedOnClosed: Set[int],
    // --- The composition (process.qnt) ---
    // The dev runs that started a turn (a claim or a resume) while Linear had their issue In Review.
    devTurnsInReview: Set[int],
  }

  pure val noRun: Run = { status: NoRun, kind: Scoping, inTurn: false, asked: false, turnBy: 0, updatedAt: 0, baseSha: 0, forPr: 0,
    // --- Segment 4 (implementation) ---
    createdAt: 0, heldBy: Set(), base: 0, session: false, dirty: false, ahead: false, prUrl: false, prInto: 0,
    handedBack: false, pushed: Set(), chatBefore: NoRun, turnPr: NoCall, turnHandedBack: false,
    claimedHeld: false, startedHeld: false, startedOnComing: false,
    // --- Segment 6 (issues and sightings) ---
    keepWaiting: false, fromSighting: false,
    // --- Stop (WT-697) ---
    stopped: false,
    failedOnce: false,
  }
  pure val noQuestion: Question = {
    runId: 0, status: NoQuestion, needsUser: false, deferred: false, answeredBy: Nobody, askedAt: 0, answeredAt: 0,
  }

  pure val noPr: Pr = {
    status: NoPr, id: 0, behind: false, conflicts: false, mergedBy: Nobody, mergedAfterHandoff: false,
    mergedSeen: false, mergeDone: false, mergeEnds: 0, handoffDue: false, dueByMerge: false,
    autoHandoffs: 0, mergePushes: 0, pushedAt: 0, roundBy: 0, roundClosed: false, coversAt: 0, reviewedAt: 0, mergedAtRound: false,
    replies: 0, repliesAt: 0, sentInRound: false,
  }

  pure val emptyWorld: World = {
    watchDone: WATCHES.mapBy(_ => false),
    runs: RUNS.mapBy(_ => noRun),
    questions: QUESTIONS.mapBy(_ => noQuestion),
    wakeups: Set(),
    procs: PROCS.mapBy(_ => { up: false, linked: false, turns: Set(), delivered: Set() }),
    prs: WATCHES.mapBy(_ => noPr),
    mainSha: 1,
    leaseHolder: 0,
    usagePause: false,
    clock: 0,
    // --- Segment 4 (implementation) ---
    blockers: BLOCKERS.mapBy(_ => { open: true, branch: false }),
    blockerCopy: BLOCKERS.mapBy(_ => true),
    blockerActive: BLOCKERS.mapBy(_ => false),
    lastSync: 0,
    issueBranch: ISSUES.mapBy(_ => -1),
    // --- Segment 5 (extractions) ---
    extractions: EXTRACTIONS.mapBy(_ => noExtraction),
    latestRun: WATCHES.mapBy(_ => 0),
    fixTurns: Set(),
    extractionAuto: false,
    // --- End of segment 5 ---
    // --- Segment 6 (issues and sightings) ---
    issues: ISSUES.mapBy(_ => noIssue),
    watchStarted: WATCHES.mapBy(_ => false),
    watchIssue: WATCHES.mapBy(_ => 0),
    msgWaits: WATCHES.mapBy(_ => false),
    startsOnClosed: Set(),
    refusedOnClosed: Set(),
    // --- The composition (process.qnt) ---
    devTurnsInReview: Set(),
  }

  // --- Segment 4 (implementation) ---
  // The blockers of the issues: other issues in Linear. The issues and their status are of segment 6.
  pure val BLOCKERS = Set(1, 2, 3)
  // The result of the last open_pr call of a turn (tools.pr() in packages/runner/src/tools.ts).
  type PrCall = NoCall | PrOk | PrError
  // A blocker ("blocked by" in Linear): open in Linear, and origin has the branch of its last dev run.
  type Blocker = { open: bool, branch: bool }

  // --- Reads ------------------------------------------------------------------------------

  // A waiting run is active: the answer resumes it. An interrupted run is active: its wakeup
  // resumes it (activeRunStatuses in packages/api/src/db/schema.ts).
  pure def isActive(s: RunStatus): bool = Set(Queued, Running, Waiting, Interrupted).contains(s)
  pure def isEnded(s: RunStatus): bool = s == Done or s == Failed
  pure def runExists(w: World, r: int): bool = w.runs.get(r).status != NoRun

  pure def runsOf(watch: int): Set[int] = RUNS.filter(r => runWatch.get(r) == watch)
  pure def activeRuns(w: World, watch: int): Set[int] = runsOf(watch).filter(r => isActive(w.runs.get(r).status))

  pure def openQuestions(w: World, r: int): Set[int] =
    QUESTIONS.filter(q => w.questions.get(q).runId == r and w.questions.get(q).status == Open)
  pure def hasOpenQuestion(w: World, r: int): bool = openQuestions(w, r).size() > 0

  pure def pending(w: World): Set[Wakeup] = w.wakeups.filter(k => not(k.acked))
  pure def pendingAnswers(w: World, r: int): Set[Wakeup] =
    pending(w).filter(k => k.runId == r and k.reason == QuestionAnswered)

  // The checks of Mark done (doneBlocker in packages/api/src/store/watches.ts) that the model has: no
  // active run, no open question, and no answer that waits for its run. The open question of
  // a stopped run does not block: its answer resumes no run. The model leaves out the checks of findings,
  // messages and unfiled extractions.
  pure def doneBlocked(w: World, watch: int): bool = or {
    activeRuns(w, watch).size() > 0,
    runsOf(watch).exists(r => hasOpenQuestion(w, r) and not(w.runs.get(r).stopped)),
    runsOf(watch).exists(r => pendingAnswers(w, r).size() > 0),
  }

  // The checks of POST /runs/:id/stop (packages/api/src/routes/run-stops.ts): a running, waiting or interrupted run
  // that is not an ops run, and no publish of its draft waits for the runner (a scoping-complete wakeup of the run).
  pure def canStop(w: World, r: int): bool = and {
    Set(Running, Waiting, Interrupted).contains(w.runs.get(r).status),
    w.runs.get(r).kind != Ops,
    ISSUES.forall(i => w.issues.get(i).publishing != r),
  }

  // The checks of POST /runs/:id/cancel (packages/api/src/routes/run-stops.ts): a queued run that is not an ops run. The
  // cancel is a stop before the claim (stopRun). A claim that came first makes the run running, so the cancel is refused.
  pure def canCancel(w: World, r: int): bool = and {
    w.runs.get(r).status == Queued,
    w.runs.get(r).kind != Ops,
  }

  // A stopped run gets no wakeup that starts a turn (addWakeup in packages/api/src/routes/wakeups.ts).
  pure def canWake(w: World, r: int): bool = runExists(w, r) and not(w.runs.get(r).stopped)

  // LIMIT, restartsInARow, outcome and interruptRun of segments 2 and 4 are here, not in runner.qnt and
  // implementation.qnt: quint verify does not flatten a single-name import.
  // INTERRUPT_LIMIT in packages/contract/src/schemas/chats.ts.
  pure val LIMIT = 3

  // The runner-restarted wakeups of r since its last answer or chat wakeup (interruptsInARow).
  pure def restartsInARow(x: World, r: int): int = {
    val counted = x.wakeups.filter(k => k.runId == r and k.reason != UsageLimit)
    val others = counted.filter(k => k.reason != RunnerRestarted).map(k => k.id)
    val last = others.fold(-1, (a, b) => if (b > a) b else a)
    counted.filter(k => k.reason == RunnerRestarted and k.id > last).size()
  }

  // The outcome of the turn of a dev run (the end of turn()). err: the turn ended with an error.
  pure def outcome(x: Run, err: bool): RunStatus = {
    val chat = x.chatBefore != NoRun
    val fixed = x.turnHandedBack or x.turnPr != NoCall
    // missingPr: the last open_pr call of the turn decides. With no call, a chat turn needs no PR.
    val missing = if (x.turnPr == PrOk) false else if (x.turnPr == PrError) true else if (chat) false else not(x.prUrl)
    if (x.chatBefore == Failed and not(fixed)) Failed
    else if (x.turnHandedBack) Done
    else if (err or missing) Failed
    else Done
  }

  // --- Writes -----------------------------------------------------------------------------

  // Each write of a run sets its updatedAt. A write that fails the run sets failedOnce, and a queue clears it.
  pure def setRun(w: World, r: int, f: Run => Run): World = {
    ...w,
    runs: w.runs.setBy(r, x => {
      val y = f(x)
      { ...y, updatedAt: w.clock, failedOnce: y.failedOnce or y.status == Failed }
    }),
  }
  pure def setQuestion(w: World, q: int, f: Question => Question): World = { ...w, questions: w.questions.setBy(q, f) }
  pure def tick(w: World): World = { ...w, clock: w.clock + 1 }

  // The latest run of the watch (latestRun in packages/api/src/routes/messages.ts), 0 for none.
  pure def latestRunOf(w: World, watch: int): int =
    runsOf(watch).fold(0, (a, r) => if (runExists(w, r) and (a == 0 or w.runs.get(r).createdAt > w.runs.get(a).createdAt)) r else a)

  // The give back of a message of r whose chat-reply wakeup got an ack with delivered false (giveBackMessage in
  // packages/api/src/routes/messages.ts): the latest run of the watch gets a chat-reply wakeup when it is another run
  // with a session that is not stopped, else the message waits.
  pure def giveBack(w: World, r: int): World = {
    val watch = runWatch.get(r)
    val latest = latestRunOf(w, watch)
    if (latest != 0 and latest != r and w.runs.get(latest).session and canWake(w, latest))
      { ...w, msgWaits: w.msgWaits.set(watch, false),
        wakeups: w.wakeups.union(Set({ id: w.clock, reason: ChatReply, runId: latest, ref: 0, acked: false, delivered: true, given: 0 })) }
    else { ...w, msgWaits: w.msgWaits.set(watch, true) }
  }

  // An agent of the run can still read a user message: the run is not stopped, and it has a session or it is not done
  // or failed (laterReader in packages/api/src/routes/messages.ts).
  pure def canRead(w: World, r: int): bool =
    runExists(w, r) and not(w.runs.get(r).stopped) and (w.runs.get(r).session or not(Set(Done, Failed).contains(w.runs.get(r).status)))

  // The ack of the chat-reply wakeups ids of r that a resume refused on a closed issue, with delivered false and refused
  // true (refuseMessage in packages/api/src/store/extractions.ts, WT-701). The api decides under its write lock. When
  // the latest run of the watch is a later run that can still read the message (canRead), the message goes back to it
  // (giveBack). Else the api withdraws the message: it does not wait, and the ids go into refusedOnClosed. The api
  // also sets the extraction of a Fix here message back to unfiled. Segment 5 (extractions.qnt) has Fix here and no
  // closed issue, so the model leaves out that step.
  pure def refuseChatIds(w: World, r: int, ids: Set[int]): World = {
    val y = { ...w, wakeups: w.wakeups.map(k => if (ids.contains(k.id)) { ...k, acked: true, delivered: false } else k) }
    val latest = latestRunOf(w, runWatch.get(r))
    if (ids.size() == 0) w
    else if (latest != 0 and latest != r and canRead(w, latest)) giveBack(y, r)
    else { ...y, refusedOnClosed: y.refusedOnClosed.union(ids) }
  }

  // POST /runs/:id/stop, in one write: the run fails with stoppedAt, its turn ends, and each pending wakeup of the
  // run gets an ack with delivered false, because no agent got it. The model has only turn wakeups, so the stop
  // acks each one. It leaves out the run-stopped wakeup of the runner. The stop gives back the message of each
  // chat-reply that it acks (giveBack).
  pure def stopRun(w: World, r: int): World = {
    val y = setRun(w, r, x => { ...x, status: Failed, inTurn: false, turnBy: 0, stopped: true })
    val back = y.wakeups.exists(k => k.runId == r and not(k.acked) and k.reason == ChatReply)
    val z = { ...y, wakeups: y.wakeups.map(k => if (k.runId == r and not(k.acked)) { ...k, acked: true, delivered: false } else k) }
    if (back) giveBack(z, r) else z
  }

  // closeRunQuestions in packages/api/src/routes/run-status.ts (WT-704): each open question of r gets an answer from
  // watchtower, with no wakeup. The failed run reads no answer, so an open question would block Mark done and have no
  // run to resume.
  pure def closeQuestions(x: World, r: int): World =
    openQuestions(x, r).fold(x, (y, q) => setQuestion(y, q, z => { ...z, status: Answered, answeredBy: ByWatchtower, answeredAt: x.clock }))

  // POST /runs/:id/interrupt from the process by. 409 (no change) when the run is not running, or when it
  // has a turn of a process other than by. by 0: no process check (the heartbeat check). The interrupt that fails the
  // run at LIMIT closes its open questions in the same write.
  pure def interruptRun(x: World, r: int, reason: WakeupReason, by: int): World =
    if (x.runs.get(r).status != Running) x
    else if (by != 0 and x.runs.get(r).inTurn and x.runs.get(r).turnBy != by) x
    else if (reason == RunnerRestarted and restartsInARow(x, r) >= LIMIT)
      setRun(x, r, y => { ...y, status: Failed, inTurn: false, turnBy: 0 }).closeQuestions(r).tick()
    else {
      val k = { id: x.clock, reason: reason, runId: r, ref: 0, acked: false, delivered: true, given: 0 }
      { ...setRun(x, r, y => { ...y, status: Interrupted, inTurn: false, turnBy: 0 }), wakeups: x.wakeups.union(Set(k)), usagePause: x.usagePause or reason == UsageLimit }.tick()
    }

  // --- Rules that every segment checks -------------------------------------------------------

  // Every question and every wakeup refers to a run that exists.
  pure def refsExist(w: World): bool = and {
    QUESTIONS.forall(q => w.questions.get(q).status != NoQuestion implies runExists(w, w.questions.get(q).runId)),
    w.wakeups.forall(k => runExists(w, k.runId)),
  }

  // At most one active run in a watch (runs_active_watch_unique).
  pure def oneActivePerWatch(w: World): bool = WATCHES.forall(watch => activeRuns(w, watch).size() <= 1)

  // Only a running run has a turn in progress.
  pure def turnOnlyWhenRunning(w: World): bool = RUNS.forall(r => w.runs.get(r).inTurn implies w.runs.get(r).status == Running)

  // A done watch has no active run.
  pure def doneWatchIsIdle(w: World): bool = WATCHES.forall(watch => w.watchDone.get(watch) implies activeRuns(w, watch).size() == 0)

  // A stopped run stays failed with no turn, and has no pending wakeup: the stop acks them, and no wakeup comes
  // after it.
  pure def stopLocks(w: World): bool = RUNS.forall(r => w.runs.get(r).stopped implies and {
    w.runs.get(r).status == Failed,
    not(w.runs.get(r).inTurn),
    pending(w).forall(k => k.runId != r),
  })

  pure def baseRules(w: World): bool = and {
    refsExist(w),
    oneActivePerWatch(w),
    turnOnlyWhenRunning(w),
    doneWatchIsIdle(w),
    stopLocks(w),
  }

  // --- Segment 5 (extractions) ---

  pure val EXTRACTIONS = 1.to(2)

  // The status of an extraction (ExtractionStatus in packages/contract/src/schemas/reviews.ts). NoExtraction:
  // the agent did not record it yet.
  type ExtractionStatus = NoExtraction | Unfiled | Filed | Dropped | Fixing | Fixed
  // The actions of an extraction (ExtractionAction): File, Drop, Fix here, Scope and Dev. NoAction: a hint
  // with no action at 0.9 or more, or no decision.
  type ExtractionAction = NoAction | FileAction | DropAction | FixAction | ScopeAction | DevAction
  // decidedBy of the extraction. The code stores "user" for both a person and the overseer. The model keeps
  // them apart.
  type Decider = Undecided | DecidedByUser | DecidedByOverseer | DecidedByJev | DecidedByWatchtower
  // The then of a file-extraction wakeup (FileThen): no watch, Scope or Dev.
  type FileThen = NoThen | ThenScope | ThenDev

  type Extraction = {
    status: ExtractionStatus,
    // The watch and the run of the agent that recorded it.
    watch: int,
    byRun: int,
    // A file-extraction wakeup with no ack. While the status is unfiled, the extraction is filing.
    fileWakeup: bool,
    // The then of that wakeup.
    fileThen: FileThen,
    // The last filing failed (error).
    error: bool,
    // Linear has an issue with the id of the extraction (createIssue in packages/runner/src/linear.ts).
    inLinear: bool,
    // The linked issue: the id of the extraction, 0 for none.
    issue: int,
    // The watch that the link started (startedWatchId), 0 for none, and the number of the starts.
    startedWatch: int,
    starts: int,
    decidedBy: Decider,
    // The action of the last decision.
    decision: ExtractionAction,
    // The Jev hint: hinted, and its answer.
    hinted: bool,
    hint: ExtractionAction,
    // A small fix that fits the PR. The code has no such field. The overseer judges it from the text.
    small: bool,
    // The overseer left it for the user.
    deferred: bool,
    // At the last Fix here, the latest run of the watch had a worktree.
    fixWorktree: bool,
    // The agent marked it fixed after the merge of the PR on GitHub.
    fixedAfterMerge: bool,
  }

  pure val noExtraction: Extraction = {
    status: NoExtraction, watch: 0, byRun: 0, fileWakeup: false, fileThen: NoThen, error: false, inLinear: false,
    issue: 0, startedWatch: 0, starts: 0, decidedBy: Undecided, decision: NoAction, hinted: false, hint: NoAction,
    small: false, deferred: false, fixWorktree: false, fixedAfterMerge: false,
  }

  // --- End of segment 5 ---
}

// The run status machine alone, with no questions: the moves that the api allows. It checks the
// base rules, and shows that the model reaches each status. A wakeup of the machine is a turn wakeup with no
// question: the stop acks it, and a stopped run gets no new one.
module base_machine {
  import base.* from "./base"

  var w: World

  action init = w' = emptyWorld

  // POST /watches/:id/runs: a queued run with its createdAt, only with no other active run and in a watch that is
  // not done.
  action createRunOf(r: int, kind: RunKind): bool = {
    val watch = runWatch.get(r)
    all {
      w.runs.get(r).status == NoRun,
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).size() == 0,
      w' = setRun(w, r, _ => { ...noRun, status: Queued, kind: kind, createdAt: w.clock }).tick(),
    }
  }

  // A run of each kind.
  action createRun(r: int): bool = {
    nondet kind = Set(Scoping, DevRun, Review, Handoff, Merge, Answer, Ops, Check).oneOf()
    createRunOf(r, kind)
  }

  // The claim starts the turn, and the agent gets a session. The first session of the latest run of the watch wakes
  // a message that waits (wakeForWaitingMessages in packages/api/src/routes/messages.ts, from PATCH /runs/:id in
  // packages/api/src/routes/run-status.ts): the run gets a chat-reply wakeup, and the message does not wait.
  action claim(r: int): bool = {
    val watch = runWatch.get(r)
    val y = setRun(w, r, x => { ...x, status: Running, inTurn: true, session: true })
    all {
      w.runs.get(r).status == Queued,
      w' = (if (w.msgWaits.get(watch) and latestRunOf(w, watch) == r)
        { ...y, msgWaits: y.msgWaits.set(watch, false),
          wakeups: y.wakeups.union(Set({ id: w.clock, reason: ChatReply, runId: r, ref: 0, acked: false, delivered: true, given: 0 })) }
        else y).tick(),
    }
  }

  action endTurn(r: int, s: RunStatus): bool = all {
    w.runs.get(r).inTurn,
    Set(Waiting, Done, Failed).contains(s),
    w' = setRun(w, r, x => { ...x, status: s, inTurn: false }).tick(),
  }

  // POST /runs/:id/interrupt: only a running run.
  action interrupt(r: int): bool = all {
    w.runs.get(r).status == Running,
    w' = setRun(w, r, x => { ...x, status: Interrupted, inTurn: false }).tick(),
  }

  // A wakeup of the run (addWakeup): for example a chat reply, or a runner-restarted wakeup.
  action wake(r: int, reason: WakeupReason): bool = all {
    canWake(w, r),
    w' = { ...w, wakeups: w.wakeups.union(Set({ id: w.clock, reason: reason, runId: r, ref: 0, acked: false, delivered: true, given: 0 })) }.tick(),
  }

  // A change to running of a run that is not running: no other active run, the watch is not done, and the user did
  // not stop the run (409 RUN_IS_STOPPED).
  def canResume(r: int): bool = {
    val watch = runWatch.get(r)
    and {
      Set(Waiting, Interrupted, Done, Failed).contains(w.runs.get(r).status),
      not(w.runs.get(r).stopped),
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).exclude(Set(r)).size() == 0,
    }
  }

  // The turn gets the pending wakeups of the run, and the runner acks them.
  action resume(r: int): bool = all {
    canResume(r),
    w' = {
      ...setRun(w, r, x => { ...x, status: Running, inTurn: true }),
      wakeups: w.wakeups.map(k => if (k.runId == r and not(k.acked)) { ...k, acked: true, given: k.given + 1 } else k),
    }.tick(),
  }

  // POST /runs/:id/stop.
  action stop(r: int): bool = all {
    canStop(w, r),
    w' = stopRun(w, r).tick(),
  }

  // POST /runs/:id/cancel.
  action cancel(r: int): bool = all {
    canCancel(w, r),
    w' = stopRun(w, r).tick(),
  }

  action markDone(watch: int): bool = all {
    not(w.watchDone.get(watch)),
    not(doneBlocked(w, watch)),
    w' = { ...w, watchDone: w.watchDone.set(watch, true) }.tick(),
  }

  action step = {
    nondet r = RUNS.oneOf()
    nondet watch = WATCHES.oneOf()
    nondet s = Set(Waiting, Done, Failed).oneOf()
    nondet reason = Set(QuestionAnswered, ChatReply, RunnerRestarted, UsageLimit).oneOf()
    any { createRun(r), claim(r), endTurn(r, s), interrupt(r), resume(r), markDone(watch), wake(r, reason), stop(r), cancel(r) }
  }

  val inv = baseRules(w)

  // Witness: one run in each status at once.
  val eachStatus = Set(Queued, Running, Waiting, Interrupted, Done, Failed).forall(s => RUNS.exists(r => w.runs.get(r).status == s))

  run eachStatusTest =
    init
      .then(createRun(5)).then(claim(5)).then(endTurn(5, Done))
      .then(createRun(6)).then(claim(6)).then(endTurn(6, Failed))
      .then(createRun(1))
      .then(createRun(2)).then(claim(2))
      .then(createRun(3)).then(claim(3)).then(endTurn(3, Waiting))
      .then(createRun(4)).then(claim(4)).then(interrupt(4))
      .expect(eachStatus and inv)

  // Witness: the stop fails a running run, ends its turn, and acks its wakeup with delivered false. After it, no
  // resume and no new wakeup.
  run runStopTest =
    init
      .then(createRunOf(1, DevRun)).then(claim(1)).then(wake(1, RunnerRestarted))
      .expect(canStop(w, 1))
      .then(stop(1))
      .expect(and {
        w.runs.get(1).status == Failed,
        w.runs.get(1).stopped,
        not(w.runs.get(1).inTurn),
        w.wakeups.forall(k => k.acked and not(k.delivered)),
        not(canResume(1)),
        not(canWake(w, 1)),
        not(canStop(w, 1)),
        inv,
      })

  // Witness: the stop of a run acks its chat-reply wakeup and gives the message back to a later run of the watch
  // with a session: that run gets a chat-reply wakeup, and the message does not wait.
  run stopGivesMessageTest =
    init
      .then(createRunOf(6, DevRun)).then(claim(6)).then(endTurn(6, Done))
      .then(createRunOf(7, DevRun)).then(claim(7)).then(endTurn(7, Done))
      .then(resume(6)).then(wake(6, ChatReply))
      .then(stop(6))
      .expect(and {
        latestRunOf(w, 2) == 7,
        w.wakeups.exists(k => k.runId == 7 and k.reason == ChatReply and not(k.acked)),
        w.wakeups.forall(k => k.runId == 6 implies (k.acked and not(k.delivered))),
        not(w.msgWaits.get(2)),
        inv,
      })

  // Witness: a message that waits after a stop wakes the next run of the watch at its claim.
  run claimWakesWaitingMessageTest =
    init
      .then(createRunOf(6, DevRun)).then(claim(6)).then(wake(6, ChatReply))
      .then(stop(6))
      .expect(w.msgWaits.get(2))
      .then(createRunOf(7, DevRun)).then(claim(7))
      .expect(and {
        w.wakeups.exists(k => k.runId == 7 and k.reason == ChatReply and not(k.acked)),
        not(w.msgWaits.get(2)),
        inv,
      })

  // Witness: the cancel fails a queued run with no turn. The claim takes only a queued run, so it does not take it. No
  // wakeup starts it, and Mark done of its watch goes on.
  run runCancelTest =
    init
      .then(createRunOf(1, Handoff))
      .expect(canCancel(w, 1))
      .then(cancel(1))
      .expect(and {
        w.runs.get(1).status == Failed,
        w.runs.get(1).stopped,
        not(w.runs.get(1).inTurn),
        not(canCancel(w, 1)),
        not(canResume(1)),
        not(canWake(w, 1)),
        activeRuns(w, runWatch.get(1)).size() == 0,
        not(doneBlocked(w, runWatch.get(1))),
        inv,
      })
      .then(markDone(runWatch.get(1)))
      .expect(w.watchDone.get(runWatch.get(1)) and inv)

  // Witness: a claim that comes first wins: the cancel of the running run is refused.
  run runCancelAfterClaimTest = init.then(createRunOf(1, DevRun)).then(claim(1)).expect(not(canCancel(w, 1)))

  // Witness: no cancel of an ops run.
  run runCancelOpsTest = init.then(createRunOf(1, Ops)).expect(not(canCancel(w, 1)))

  // Witness: no stop of an ops run.
  run runStopOpsTest = init.then(createRunOf(1, Ops)).then(claim(1)).expect(not(canStop(w, 1)))
}
