// The process map: the states and the moves of each status machine of the specs, as pure values (WT-43).
//
// Models: nothing new. It lists the run status machine of base.qnt (base_machine), the issue status machine
// and the sighting machine of issue.qnt (segment 6), and the PR machine of pr.qnt (segment 3, WT-598). Each move
// names the action of the segment that makes it, and the witness below that shows the move in that segment.
// Leaves out: the moves of the other segments, for example the crash and the heartbeat check of segment 2.
// Maps to the code: export-process-map.mjs writes the values of process_export to
// packages/web/src/processMap.json, and the Process tab of the web app draws them
// (packages/web/src/pages/ProcessPage.tsx). check.sh fails when the JSON is not the export of this file, and
// when a move names a witness that is not in this file. A witness fails when a segment drops its move. The
// simulator of run_map, issue_map and pr_map checks movesListed: each status change of a step is a move that the map
// lists for the action of the step. So a move that a segment adds fails the check too.
//
// A move from each status to each other status is an any move: the machine lists it once, with no from and
// no to. moveIssue is one: a person, the overseer or GitHub can move an issue to any status in Linear.
//
// A note is a step of the segment that does not change the state, for example the handoff of an open PR. The
// machine lists it on its state, and its witness runs the step in that state and expects the same state after it.
module process_map {
  import base.* from "./base"

  // A move of a machine. name: the action of the segment. what: one sentence for the web app. test: the
  // witness of the move in this file.
  type Move[s] = { name: str, from: s, to: s, what: str, test: str }
  type AnyMove = { name: str, what: str, test: str }
  // A step that keeps the entity in state. name: the action of the segment.
  type Note[s] = { name: str, state: s, what: str, test: str }
  // initial: the state of an entity that does not exist yet. The web app shows no live entity in it.
  type Machine[s] = {
    title: str, spec: str, initial: s, states: List[s], moves: List[Move[s]], anyMoves: List[AnyMove], notes: List[Note[s]],
  }

  // True when the machine lists the move.
  pure def listed(m: Machine[s], name: str, src: s, dst: s): bool =
    m.moves.select(x => x.name == name and x.from == src and x.to == dst).length() == 1
  pure def listedAny(m: Machine[s], name: str): bool = m.anyMoves.select(x => x.name == name).length() == 1
  pure def noted(m: Machine[s], name: str, state: s): bool = m.notes.select(x => x.name == name and x.state == state).length() == 1
  pure def statesOf(m: Machine[s]): Set[s] = m.states.indices().map(k => m.states[k])

  // --- Runs (base.qnt: base_machine) ---------------------------------------------------------------

  pure val RUN_MACHINE: Machine[RunStatus] = {
    title: "Run",
    spec: "base.qnt",
    initial: NoRun,
    states: [NoRun, Queued, Running, Waiting, Interrupted, Done, Failed],
    moves: [
      { name: "createRun", from: NoRun, to: Queued, what: "A new run waits for the runner.", test: "runCreateTest" },
      { name: "claim", from: Queued, to: Running, what: "The runner claims the run and starts a turn.", test: "runClaimTest" },
      { name: "endTurn", from: Running, to: Waiting, what: "The turn ends with a question.", test: "runEndWaitingTest" },
      { name: "endTurn", from: Running, to: Done, what: "The turn ends, and the run is done.", test: "runEndDoneTest" },
      { name: "endTurn", from: Running, to: Failed, what: "The turn ends with an error.", test: "runEndFailedTest" },
      { name: "interrupt", from: Running, to: Interrupted, what: "The runner stops before the turn ends.", test: "runInterruptTest" },
      { name: "resume", from: Waiting, to: Running, what: "The answer resumes the run.", test: "runResumeWaitingTest" },
      { name: "resume", from: Interrupted, to: Running, what: "A wakeup resumes the run.", test: "runResumeInterruptedTest" },
      { name: "resume", from: Done, to: Running, what: "A message resumes the run.", test: "runResumeDoneTest" },
      { name: "resume", from: Failed, to: Running, what: "A message resumes a failed run that the user did not stop.", test: "runResumeFailedTest" },
      { name: "stop", from: Running, to: Failed, what: "The user stops the run. No later write makes it active again.", test: "runStopRunningTest" },
      { name: "stop", from: Waiting, to: Failed, what: "The user stops the run. No later write makes it active again.", test: "runStopWaitingTest" },
      { name: "stop", from: Interrupted, to: Failed, what: "The user stops the run. No later write makes it active again.", test: "runStopInterruptedTest" },
    ],
    anyMoves: [],
    notes: [],
  }

  // --- Issues (issue.qnt: segment 6) ---------------------------------------------------------------

  // The Linear status of an issue. The api has a copy, which the sync writes.
  pure val ISSUE_MACHINE: Machine[IssueStatus] = {
    title: "Issue",
    spec: "issue.qnt",
    initial: NoIssue,
    states: [NoIssue, Backlog, InScoping, Todo, InProgress, InReview, IssueDone, IssueCanceled],
    moves: [
      { name: "createIssue", from: NoIssue, to: Backlog, what: "A person creates the issue in Backlog.", test: "issueCreateBacklogTest" },
      { name: "createIssue", from: NoIssue, to: InScoping, what: "A person creates the issue in Scoping.", test: "issueCreateScopingTest" },
      { name: "createIssue", from: NoIssue, to: Todo, what: "A person creates the issue in Todo.", test: "issueCreateTodoTest" },
      { name: "publish", from: Backlog, to: Todo, what: "The publish of the draft moves the issue to Todo.", test: "issuePublishBacklogTest" },
      { name: "publish", from: InScoping, to: Todo, what: "The publish of the draft moves the issue to Todo.", test: "issuePublishScopingTest" },
      { name: "claim", from: Todo, to: InProgress, what: "The claim of a dev run moves the issue to In Progress.", test: "issueClaimTest" },
      { name: "claim", from: Backlog, to: InProgress, what: "The claim of the dev run of Dev on a sighting moves the issue to In Progress.", test: "issueClaimBacklogTest" },
      { name: "moveIssue", from: InProgress, to: InReview, what: "GitHub moves the issue when the PR opens.", test: "issueReviewTest" },
      { name: "moveIssue", from: InReview, to: IssueDone, what: "GitHub moves the issue when the PR merges.", test: "issueDoneTest" },
    ],
    anyMoves: [
      { name: "moveIssue", what: "A person, the overseer or GitHub moves the issue to a different status in Linear.", test: "issueMoveAnyTest" },
    ],
    notes: [],
  }

  // The sighting of an issue: an issue that waits for a decision on the Routing page.
  pure val SIGHTING_MACHINE: Machine[SightingStatus] = {
    title: "Sighting",
    spec: "issue.qnt",
    initial: NoSighting,
    states: [NoSighting, SightingOpen, Watched, Dismissed],
    moves: [
      { name: "sync", from: NoSighting, to: SightingOpen, what: "The sync sights an issue that waits for work and has no watch.", test: "sightingOpenTest" },
      { name: "sync", from: SightingOpen, to: NoSighting, what: "The issue does not wait for work: the sync deletes the sighting.", test: "sightingGoesTest" },
      { name: "decide", from: SightingOpen, to: Watched, what: "Scope or dev starts a watch on the issue.", test: "sightingDecideTest" },
      { name: "decide", from: SightingOpen, to: Dismissed, what: "Dismiss takes the sighting out of the inbox.", test: "sightingDismissTest" },
      { name: "createWatch", from: SightingOpen, to: Watched, what: "A watch on the issue starts, for example from the issue page.", test: "sightingCreateWatchTest" },
    ],
    anyMoves: [],
    notes: [],
  }

  // --- PRs (pr.qnt: segment 3) ---------------------------------------------------------------------

  // The PR of a watch. A new dev run that ends done gives the watch a new PR. The handoff, merge and answer runs do
  // not change the status of the PR: they are notes. notesListed of pr_map checks that each step that keeps a status
  // is a note of that status.
  pure val PR_MACHINE: Machine[PrStatus] = {
    title: "PR",
    spec: "pr.qnt",
    initial: NoPr,
    states: [NoPr, PrOpen, PrMerged, PrClosed],
    moves: [
      { name: "devDone", from: NoPr, to: PrOpen, what: "The dev run ends done with a PR.", test: "prOpenTest" },
      { name: "mergePr", from: PrOpen, to: PrMerged, what: "The user merges the PR, the overseer when a handoff run ended done and a closed round covers the head, or the runner when the merge rule gives merge.", test: "prMergeTest" },
      { name: "closePr", from: PrOpen, to: PrClosed, what: "The PR closes with no merge. The watch stays open.", test: "prCloseTest" },
      { name: "devDone", from: PrMerged, to: PrOpen, what: "A new dev run ends done with a new PR, for example after a reopen.", test: "prNewAfterMergeTest" },
      { name: "devDone", from: PrClosed, to: PrOpen, what: "A new dev run ends done with a new PR.", test: "prNewAfterCloseTest" },
    ],
    anyMoves: [],
    notes: [
      { name: "startDev", state: NoPr, what: "The user or the overseer starts a dev run.", test: "prStartDevNoteTest" },
      { name: "endRun", state: NoPr, what: "The dev run fails, with no PR.", test: "prEndRunNoPrNoteTest" },
      { name: "startDev", state: PrOpen, what: "The user or the overseer starts a new dev run on the open PR.", test: "prStartDevOpenNoteTest" },
      { name: "devDone", state: PrOpen, what: "A new dev run ends done with a new PR: the watch takes it.", test: "prDevDoneOpenNoteTest" },
      { name: "queueHandoff", state: PrOpen, what: "After the dev run, or a merge run that ends done with changes of its own, the runner queues the handoff run. After a merge run, a done handoff run before it does not count: no round covers the new head. A clean merge of main queues none.", test: "prQueueHandoffNoteTest" },
      { name: "startHandoff", state: PrOpen, what: "The user, or the overseer when the PR has no handoff run or no closed round covers the head, starts a handoff run.", test: "prStartHandoffNoteTest" },
      { name: "startAnswer", state: PrOpen, what: "The user starts an answer run: it drafts the replies to the review threads, and pushes nothing.", test: "prStartAnswerNoteTest" },
      { name: "mainMoves", state: PrOpen, what: "main moves: the PR is behind main, maybe with a conflict.", test: "prMainMovesNoteTest" },
      { name: "queueMerge", state: PrOpen, what: "The runner queues a merge run for a PR that is behind main with a conflict.", test: "prQueueMergeNoteTest" },
      { name: "queueMergeAlways", state: PrOpen, what: "With merge_main always, the runner queues a merge run for a PR that is behind main, also with no conflict.", test: "prQueueMergeAlwaysNoteTest" },
      { name: "endRun", state: PrOpen, what: "A run of the watch ends. A merge run that ends done brings the PR up to main. With a conflict, its fix makes the handoff due.", test: "prEndRunNoteTest" },
      { name: "startDev", state: PrMerged, what: "The user or the overseer starts a new dev run before the merge ends the watch.", test: "prStartDevMergedNoteTest" },
      { name: "queueHandoff", state: PrMerged, what: "The user merged before the runner queued the handoff: the runner queues it, and it holds the end of the watch.", test: "prQueueHandoffMergedNoteTest" },
      { name: "endRun", state: PrMerged, what: "A run of the watch ends. The next merged-PR check can then end the watch.", test: "prEndRunMergedNoteTest" },
      { name: "checkMerged", state: PrMerged, what: "The runner sees the merge. When the checks of Mark done pass, the merge ends the watch, once.", test: "prCheckMergedNoteTest" },
      { name: "startDev", state: PrClosed, what: "The user or the overseer starts a new dev run.", test: "prStartDevClosedNoteTest" },
      { name: "queueHandoff", state: PrClosed, what: "The PR closed before the runner queued the handoff of the dev run: the runner queues it.", test: "prQueueHandoffClosedNoteTest" },
      { name: "endRun", state: PrClosed, what: "A run of the watch ends, for example a merge run of the PR that closed.", test: "prEndRunClosedNoteTest" },
    ],
  }
}

// The witnesses of the run moves, in base_machine.
module run_map {
  import base.* from "./base"
  import process_map.* from "./process_map"
  import base_machine as B from "./base"

  // The status of each run before the last step, and the name of the action of that step.
  var last: int -> RunStatus
  var act: str

  def status(r: int): RunStatus = B::w.runs.get(r).status

  action record(name: str): bool = all { last' = RUNS.mapBy(r => status(r)), act' = name }
  action init = all { B::init, last' = RUNS.mapBy(_ => NoRun), act' = "" }

  // The actions of B::step, each with its name. A new action of base_machine adds its line here.
  action createRun(r: int): bool = all { B::createRun(r), record("createRun") }
  action createRunOf(r: int, kind: RunKind): bool = all { B::createRunOf(r, kind), record("createRun") }
  action claim(r: int): bool = all { B::claim(r), record("claim") }
  action endTurn(r: int, s: RunStatus): bool = all { B::endTurn(r, s), record("endTurn") }
  action interrupt(r: int): bool = all { B::interrupt(r), record("interrupt") }
  action resume(r: int): bool = all { B::resume(r), record("resume") }
  action markDone(watch: int): bool = all { B::markDone(watch), record("markDone") }
  action wake(r: int, reason: WakeupReason): bool = all { B::wake(r, reason), record("wake") }
  action stop(r: int): bool = all { B::stop(r), record("stop") }

  action step = {
    nondet r = RUNS.oneOf()
    nondet watch = WATCHES.oneOf()
    // Each status, not only the ones that B::step picks: the checks of the actions of the segment decide. A check
    // that lets a new status in then gives a move that the map does not list.
    nondet s = statesOf(RUN_MACHINE).oneOf()
    nondet reason = Set(QuestionAnswered, ChatReply, RunnerRestarted, UsageLimit).oneOf()
    any { createRun(r), claim(r), endTurn(r, s), interrupt(r), resume(r), markDone(watch), wake(r, reason), stop(r) }
  }

  // Each change of a run status is a move of the map, by the action that the map names. The simulator then
  // finds a move that the segment adds and the map does not list.
  val movesListed = RUNS.forall(r => status(r) != last.get(r) implies listed(RUN_MACHINE, act, last.get(r), status(r)))
  val inv = B::inv and movesListed
  // The run is in from, and the machine lists the move.
  def before(name: str, r: int, src: RunStatus, dst: RunStatus): bool = status(r) == src and listed(RUN_MACHINE, name, src, dst)
  def after(r: int, dst: RunStatus): bool = status(r) == dst and inv

  run runCreateTest = init.expect(before("createRun", 1, NoRun, Queued)).then(createRun(1)).expect(after(1, Queued))
  run runClaimTest = init.then(createRun(1))
    .expect(before("claim", 1, Queued, Running)).then(claim(1)).expect(after(1, Running))
  run runEndWaitingTest = init.then(createRun(1)).then(claim(1))
    .expect(before("endTurn", 1, Running, Waiting)).then(endTurn(1, Waiting)).expect(after(1, Waiting))
  run runEndDoneTest = init.then(createRun(1)).then(claim(1))
    .expect(before("endTurn", 1, Running, Done)).then(endTurn(1, Done)).expect(after(1, Done))
  run runEndFailedTest = init.then(createRun(1)).then(claim(1))
    .expect(before("endTurn", 1, Running, Failed)).then(endTurn(1, Failed)).expect(after(1, Failed))
  run runInterruptTest = init.then(createRun(1)).then(claim(1))
    .expect(before("interrupt", 1, Running, Interrupted)).then(interrupt(1)).expect(after(1, Interrupted))
  run runResumeWaitingTest = init.then(createRun(1)).then(claim(1)).then(endTurn(1, Waiting))
    .expect(before("resume", 1, Waiting, Running)).then(resume(1)).expect(after(1, Running))
  run runResumeInterruptedTest = init.then(createRun(1)).then(claim(1)).then(interrupt(1))
    .expect(before("resume", 1, Interrupted, Running)).then(resume(1)).expect(after(1, Running))
  run runResumeDoneTest = init.then(createRun(1)).then(claim(1)).then(endTurn(1, Done))
    .expect(before("resume", 1, Done, Running)).then(resume(1)).expect(after(1, Running))
  run runResumeFailedTest = init.then(createRun(1)).then(claim(1)).then(endTurn(1, Failed))
    .expect(before("resume", 1, Failed, Running)).then(resume(1)).expect(after(1, Running))
  // The stop of a run that is not an ops run. After it, resume is not enabled: the failed run stays failed.
  run runStopRunningTest = init.then(createRunOf(1, DevRun)).then(claim(1))
    .expect(before("stop", 1, Running, Failed)).then(stop(1)).expect(after(1, Failed) and not(B::canResume(1)))
  run runStopWaitingTest = init.then(createRunOf(1, DevRun)).then(claim(1)).then(endTurn(1, Waiting))
    .expect(before("stop", 1, Waiting, Failed)).then(stop(1)).expect(after(1, Failed) and not(B::canResume(1)))
  run runStopInterruptedTest = init.then(createRunOf(1, DevRun)).then(claim(1)).then(interrupt(1))
    .expect(before("stop", 1, Interrupted, Failed)).then(stop(1)).expect(after(1, Failed) and not(B::canResume(1)))
}

// The witnesses of the issue moves and the sighting moves, in segment 6.
module issue_map {
  import base.* from "./base"
  import process_map.* from "./process_map"
  import issue as I from "./issue"

  // The Linear status and the sighting of each issue before the last step, and the name of the action of that step.
  var lastIssue: int -> IssueStatus
  var lastSighting: int -> SightingStatus
  var act: str

  def linear(i: int): IssueStatus = I::iss(i).linear
  def sighting(i: int): SightingStatus = I::iss(i).sighting

  action record(name: str): bool = all {
    lastIssue' = ISSUES.mapBy(i => linear(i)),
    lastSighting' = ISSUES.mapBy(i => sighting(i)),
    act' = name,
  }
  action init = all { I::init, lastIssue' = ISSUES.mapBy(_ => NoIssue), lastSighting' = ISSUES.mapBy(_ => NoSighting), act' = "" }

  // The actions of I::step, each with its name. A new action of the segment adds its line here.
  action createIssue(i: int, s: IssueStatus): bool = all { I::createIssue(i, s), record("createIssue") }
  action moveIssue(i: int, s: IssueStatus): bool = all { I::moveIssue(i, s), record("moveIssue") }
  action sync(i: int): bool = all { I::sync(i), record("sync") }
  action hint(i: int, h: Hint): bool = all { I::hint(i, h), record("hint") }
  action decide(d: Answerer, i: int, a: SightingAction, watch: int, r: int): bool = all { I::decide(d, i, a, watch, r), record("decide") }
  action createWatch(i: int, kind: RunKind, watch: int, r: int): bool = all { I::createWatch(i, kind, watch, r), record("createWatch") }
  action startRun(watch: int, r: int, kind: RunKind): bool = all { I::startRun(watch, r, kind), record("startRun") }
  action complete(i: int): bool = all { I::complete(i), record("complete") }
  action markDone(watch: int): bool = all { I::markDone(watch), record("markDone") }
  action reopen(watch: int): bool = all { I::reopen(watch), record("reopen") }
  action sendMessage(watch: int): bool = all { I::sendMessage(watch), record("sendMessage") }
  action claim(r: int): bool = all { I::claim(r), record("claim") }
  action ask(r: int, q: int, needsUser: bool): bool = all { I::ask(r, q, needsUser), record("ask") }
  action answer(d: Answerer, q: int): bool = all { I::answer(d, q), record("answer") }
  action resume(r: int): bool = all { I::resume(r), record("resume") }
  action ackStart(r: int): bool = all { I::ackStart(r), record("ackStart") }
  action endWaiting(r: int): bool = all { I::endWaiting(r), record("endWaiting") }
  action saveSpec(r: int): bool = all { I::saveSpec(r), record("saveSpec") }
  action endTurn(r: int, s: RunStatus): bool = all { I::endTurn(r, s), record("endTurn") }
  action resumeChat(r: int): bool = all { I::resumeChat(r), record("resumeChat") }
  action ackChat(r: int): bool = all { I::ackChat(r), record("ackChat") }
  action publish(i: int): bool = all { I::publish(i), record("publish") }
  action queueDev(i: int, r: int, auto: bool): bool = all { I::queueDev(i, r, auto), record("queueDev") }

  action step = {
    nondet i = ISSUES.oneOf()
    nondet s = statesOf(ISSUE_MACHINE).oneOf()
    nondet h = Set(HintDev, HintScoping).oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet a = Set(Scope, Dev, Dismiss).oneOf()
    nondet watch = WATCHES.oneOf()
    nondet r = RUNS.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet kind = Set(Scoping, DevRun).oneOf()
    // Each status, also the ones that I::step does not pick: the checks of the actions of the segment decide.
    nondet rs = statesOf(RUN_MACHINE).oneOf()
    nondet needsUser = Bool.oneOf()
    nondet auto = Bool.oneOf()
    any {
      createIssue(i, s), moveIssue(i, s), sync(i), hint(i, h),
      decide(d, i, a, watch, r), createWatch(i, kind, watch, r),
      startRun(watch, r, kind), complete(i), markDone(watch), reopen(watch), sendMessage(watch),
      claim(r), ask(r, q, needsUser), answer(d, q), resume(r), ackStart(r), endWaiting(r),
      saveSpec(r), endTurn(r, rs), resumeChat(r), ackChat(r), publish(i), queueDev(i, r, auto),
    }
  }

  // Each change of a Linear status or a sighting is a move of the map, or an any move, by the action that the
  // map names. The simulator then finds a move that the segment adds and the map does not list.
  val movesListed = ISSUES.forall(i => and {
    linear(i) != lastIssue.get(i) implies (listed(ISSUE_MACHINE, act, lastIssue.get(i), linear(i)) or listedAny(ISSUE_MACHINE, act)),
    sighting(i) != lastSighting.get(i) implies listed(SIGHTING_MACHINE, act, lastSighting.get(i), sighting(i)),
  })
  val inv = I::inv and movesListed
  def issueBefore(name: str, i: int, src: IssueStatus, dst: IssueStatus): bool = linear(i) == src and listed(ISSUE_MACHINE, name, src, dst)
  def issueAfter(i: int, dst: IssueStatus): bool = linear(i) == dst and inv
  def sightingBefore(name: str, i: int, src: SightingStatus, dst: SightingStatus): bool =
    sighting(i) == src and listed(SIGHTING_MACHINE, name, src, dst)
  def sightingAfter(i: int, dst: SightingStatus): bool = sighting(i) == dst and inv

  // --- Issue moves ---

  run issueCreateBacklogTest = init
    .expect(issueBefore("createIssue", 1, NoIssue, Backlog)).then(createIssue(1, Backlog)).expect(issueAfter(1, Backlog))
  run issueCreateScopingTest = init
    .expect(issueBefore("createIssue", 1, NoIssue, InScoping)).then(createIssue(1, InScoping)).expect(issueAfter(1, InScoping))
  run issueCreateTodoTest = init
    .expect(issueBefore("createIssue", 1, NoIssue, Todo)).then(createIssue(1, Todo)).expect(issueAfter(1, Todo))

  // A scoping run saves the spec, and the publish at the end of its turn moves the issue.
  run issuePublishBacklogTest = init
    .then(createIssue(1, Backlog)).then(sync(1)).then(decide(ByUser, 1, Scope, 2, 2))
    .then(claim(2)).then(saveSpec(2)).then(endTurn(2, Waiting))
    .expect(issueBefore("publish", 1, Backlog, Todo)).then(publish(1)).expect(issueAfter(1, Todo))
  run issuePublishScopingTest = init
    .then(createIssue(1, InScoping)).then(sync(1)).then(decide(ByUser, 1, Scope, 2, 2))
    .then(claim(2)).then(saveSpec(2)).then(endTurn(2, Waiting))
    .expect(issueBefore("publish", 1, InScoping, Todo)).then(publish(1)).expect(issueAfter(1, Todo))

  run issueClaimTest = init
    .then(createIssue(1, Todo)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2))
    .expect(issueBefore("claim", 1, Todo, InProgress)).then(claim(2)).expect(issueAfter(1, InProgress))

  run issueClaimBacklogTest = init
    .then(createIssue(1, Backlog)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2))
    .expect(issueBefore("claim", 1, Backlog, InProgress)).then(claim(2)).expect(issueAfter(1, InProgress))

  run issueReviewTest = init
    .then(createIssue(1, Todo)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2)).then(claim(2))
    .expect(issueBefore("moveIssue", 1, InProgress, InReview)).then(moveIssue(1, InReview)).expect(issueAfter(1, InReview))
  run issueDoneTest = init
    .then(createIssue(1, Todo)).then(moveIssue(1, InReview))
    .expect(issueBefore("moveIssue", 1, InReview, IssueDone)).then(moveIssue(1, IssueDone)).expect(issueAfter(1, IssueDone))

  // A closed issue goes back to Backlog: moveIssue takes each status to each other status.
  run issueMoveAnyTest = init
    .then(createIssue(1, Todo)).then(moveIssue(1, IssueCanceled))
    .expect(listedAny(ISSUE_MACHINE, "moveIssue")).then(moveIssue(1, Backlog)).expect(issueAfter(1, Backlog))

  // --- Sighting moves ---

  run sightingOpenTest = init.then(createIssue(1, Backlog))
    .expect(sightingBefore("sync", 1, NoSighting, SightingOpen)).then(sync(1)).expect(sightingAfter(1, SightingOpen))
  run sightingGoesTest = init.then(createIssue(1, Backlog)).then(sync(1)).then(moveIssue(1, InProgress))
    .expect(sightingBefore("sync", 1, SightingOpen, NoSighting)).then(sync(1)).expect(sightingAfter(1, NoSighting))
  run sightingDecideTest = init.then(createIssue(1, Backlog)).then(sync(1))
    .expect(sightingBefore("decide", 1, SightingOpen, Watched)).then(decide(ByUser, 1, Scope, 2, 2)).expect(sightingAfter(1, Watched))
  run sightingDismissTest = init.then(createIssue(1, Backlog)).then(sync(1))
    .expect(sightingBefore("decide", 1, SightingOpen, Dismissed)).then(decide(ByUser, 1, Dismiss, 0, 0)).expect(sightingAfter(1, Dismissed))
  run sightingCreateWatchTest = init.then(createIssue(1, Backlog)).then(sync(1))
    .expect(sightingBefore("createWatch", 1, SightingOpen, Watched)).then(createWatch(1, Scoping, 2, 2)).expect(sightingAfter(1, Watched))
}

// The witnesses of the PR moves and the PR notes, in segment 3.
module pr_map {
  import base.* from "./base"
  import process_map.* from "./process_map"
  import pr as P from "./pr"

  // The status of the PR of each watch before the last step, the world before it, and the name of the action of
  // that step.
  var last: int -> PrStatus
  var lastW: World
  var act: str

  def status(watch: int): PrStatus = P::pr(watch).status

  action record(name: str): bool = all { last' = WATCHES.mapBy(watch => status(watch)), lastW' = P::w, act' = name }
  action init = all { P::init, last' = WATCHES.mapBy(_ => NoPr), lastW' = emptyWorld, act' = "" }

  // The actions of P::step, each with its name. A new action of the segment adds its line here.
  action startDev(watch: int, r: int): bool = all { P::startDev(watch, r), record("startDev") }
  action claim(r: int): bool = all { P::claim(r), record("claim") }
  action devDone(r: int, behind: bool, conflicts: bool): bool = all { P::devDone(r, behind, conflicts), record("devDone") }
  action endRun(r: int, s: RunStatus): bool = all { P::endRun(r, s), record("endRun") }
  action queueHandoff(watch: int, r: int): bool = all { P::queueHandoff(watch, r), record("queueHandoff") }
  action startHandoff(d: Answerer, watch: int, r: int): bool = all { P::startHandoff(d, watch, r), record("startHandoff") }
  action startAnswer(watch: int, r: int): bool = all { P::startAnswer(watch, r), record("startAnswer") }
  action queueMerge(watch: int, r: int): bool = all { P::queueMerge(watch, r), record("queueMerge") }
  action queueMergeAlways(watch: int, r: int): bool = all { P::queueMergeAlways(watch, r), record("queueMergeAlways") }
  action mainMoves(conflicted: Set[int]): bool = all { P::mainMoves(conflicted), record("mainMoves") }
  action mergePr(d: Answerer, watch: int): bool = all { P::mergePr(d, watch), record("mergePr") }
  action closePr(watch: int): bool = all { P::closePr(watch), record("closePr") }
  action checkMerged(watch: int): bool = all { P::checkMerged(watch), record("checkMerged") }
  action markDone(watch: int): bool = all { P::markDone(watch), record("markDone") }
  action reopen(watch: int): bool = all { P::reopen(watch), record("reopen") }

  action step = {
    nondet watch = P::PR_WATCHES.oneOf()
    nondet r = RUNS.oneOf()
    // Each status, not only the ones that P::step picks: the checks of the actions of the segment decide.
    nondet s = statesOf(RUN_MACHINE).oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet m = Set(ByUser, ByOverseer, ByRunner).oneOf()
    nondet behind = Bool.oneOf()
    nondet conflicts = Bool.oneOf()
    nondet conflicted = P::PR_WATCHES.powerset().oneOf()
    any {
      startDev(watch, r), claim(r), devDone(r, behind, conflicts), endRun(r, s),
      queueHandoff(watch, r), startHandoff(d, watch, r), startAnswer(watch, r), queueMerge(watch, r), queueMergeAlways(watch, r),
      mainMoves(conflicted), mergePr(m, watch), closePr(watch), checkMerged(watch), markDone(watch), reopen(watch),
    }
  }

  // Each change of a PR status is a move of the map, by the action that the map names. The simulator then finds
  // a move that the segment adds and the map does not list.
  val movesListed = WATCHES.forall(watch => status(watch) != last.get(watch) implies listed(PR_MACHINE, act, last.get(watch), status(watch)))
  // The steps that change a watch but are not notes of the PR machine: they are steps of the run, issue or watch,
  // and the PR stage does not depend on them. claim starts a turn of a queued run (the run machine). markDone and
  // reopen end and open the watch (the Done list and the watch page).
  pure val NOT_NOTED = Set("claim", "markDone", "reopen")

  // The step changed the PR, a run or the done flag of the watch.
  def touched(watch: int): bool = or {
    lastW.prs.get(watch) != P::w.prs.get(watch),
    runsOf(watch).exists(r => lastW.runs.get(r) != P::w.runs.get(r)),
    lastW.watchDone.get(watch) != P::w.watchDone.get(watch),
  }

  // Each step that changes a watch and keeps the status of its PR is a note of that status, or a step of NOT_NOTED.
  // The simulator then finds a step that keeps a state and that the map does not list on that state.
  val notesListed = WATCHES.forall(watch =>
    (touched(watch) and status(watch) == last.get(watch)) implies (NOT_NOTED.contains(act) or noted(PR_MACHINE, act, status(watch))))
  val inv = and { P::inv, movesListed, notesListed }
  def before(name: str, watch: int, src: PrStatus, dst: PrStatus): bool = status(watch) == src and listed(PR_MACHINE, name, src, dst)
  def after(watch: int, dst: PrStatus): bool = status(watch) == dst and inv
  // The PR is in state, and the machine lists the step as a note of state.
  def noteBefore(name: str, watch: int, state: PrStatus): bool = status(watch) == state and noted(PR_MACHINE, name, state)

  // --- PR moves ---

  run prOpenTest = init.then(startDev(2, 2)).then(claim(2))
    .expect(before("devDone", 2, NoPr, PrOpen)).then(devDone(2, false, false)).expect(after(2, PrOpen))
  run prMergeTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(before("mergePr", 2, PrOpen, PrMerged)).then(mergePr(ByUser, 2)).expect(after(2, PrMerged))
  run prCloseTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(before("closePr", 2, PrOpen, PrClosed)).then(closePr(2)).expect(after(2, PrClosed))
  // The merge ends the watch, the user reopens it, and a new dev run opens a new PR.
  run prNewAfterMergeTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .then(mergePr(ByUser, 2)).then(checkMerged(2)).then(reopen(2)).then(startDev(2, 7)).then(claim(7))
    .expect(before("devDone", 2, PrMerged, PrOpen)).then(devDone(7, false, false)).expect(after(2, PrOpen))
  run prNewAfterCloseTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .then(closePr(2)).then(startDev(2, 7)).then(claim(7))
    .expect(before("devDone", 2, PrClosed, PrOpen)).then(devDone(7, false, false)).expect(after(2, PrOpen))

  // --- PR notes: each step keeps the status ---

  run prStartDevNoteTest = init
    .expect(noteBefore("startDev", 2, NoPr)).then(startDev(2, 2)).expect(and { after(2, NoPr), P::w.runs.get(2).status == Queued })
  run prQueueHandoffNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(noteBefore("queueHandoff", 2, PrOpen)).then(queueHandoff(2, 6))
    .expect(and { after(2, PrOpen), P::w.runs.get(6).kind == Handoff, P::w.runs.get(6).status == Queued })
  run prStartHandoffNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(noteBefore("startHandoff", 2, PrOpen)).then(startHandoff(ByUser, 2, 6))
    .expect(and { after(2, PrOpen), P::w.runs.get(6).kind == Handoff })
  run prStartAnswerNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(noteBefore("startAnswer", 2, PrOpen)).then(startAnswer(2, 6))
    .expect(and { after(2, PrOpen), P::w.runs.get(6).kind == Answer })
  run prMainMovesNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(noteBefore("mainMoves", 2, PrOpen)).then(mainMoves(Set(2)))
    .expect(and { after(2, PrOpen), P::pr(2).behind, P::pr(2).conflicts })
  run prQueueMergeNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
    .expect(noteBefore("queueMerge", 2, PrOpen)).then(queueMerge(2, 7))
    .expect(and { after(2, PrOpen), P::w.runs.get(7).kind == Merge })
  run prQueueMergeAlwaysNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, false))
    .expect(noteBefore("queueMergeAlways", 2, PrOpen)).then(queueMergeAlways(2, 7))
    .expect(and { after(2, PrOpen), P::w.runs.get(7).kind == Merge })
  run prEndRunNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
    .then(queueMerge(2, 7)).then(claim(7))
    .expect(noteBefore("endRun", 2, PrOpen)).then(endRun(7, Done))
    .expect(and { after(2, PrOpen), not(P::pr(2).behind) })
  run prCheckMergedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false)).then(mergePr(ByUser, 2))
    .expect(noteBefore("checkMerged", 2, PrMerged)).then(checkMerged(2))
    .expect(and { after(2, PrMerged), P::w.watchDone.get(2) })
  run prEndRunNoPrNoteTest = init.then(startDev(2, 2)).then(claim(2))
    .expect(noteBefore("endRun", 2, NoPr)).then(endRun(2, Failed)).expect(and { after(2, NoPr), P::w.runs.get(2).status == Failed })
  run prStartDevOpenNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .expect(noteBefore("startDev", 2, PrOpen)).then(startDev(2, 7)).expect(and { after(2, PrOpen), P::w.runs.get(7).status == Queued })
  run prDevDoneOpenNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .then(startDev(2, 7)).then(claim(7))
    .expect(noteBefore("devDone", 2, PrOpen)).then(devDone(7, false, false))
    .expect(and { after(2, PrOpen), P::pr(2).id == P::w.runs.get(7).updatedAt })
  run prStartDevMergedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false)).then(mergePr(ByUser, 2))
    .expect(noteBefore("startDev", 2, PrMerged)).then(startDev(2, 7)).expect(and { after(2, PrMerged), P::w.runs.get(7).status == Queued })
  run prQueueHandoffMergedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false)).then(mergePr(ByUser, 2))
    .expect(noteBefore("queueHandoff", 2, PrMerged)).then(queueHandoff(2, 6))
    .expect(and { after(2, PrMerged), P::w.runs.get(6).kind == Handoff, P::w.runs.get(6).status == Queued })
  run prEndRunMergedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
    .then(queueHandoff(2, 6)).then(claim(6)).then(mergePr(ByUser, 2))
    .expect(noteBefore("endRun", 2, PrMerged)).then(endRun(6, Done)).expect(and { after(2, PrMerged), P::canCheckMerged(2) })
  run prStartDevClosedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false)).then(closePr(2))
    .expect(noteBefore("startDev", 2, PrClosed)).then(startDev(2, 7)).expect(and { after(2, PrClosed), P::w.runs.get(7).status == Queued })
  run prQueueHandoffClosedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false)).then(closePr(2))
    .expect(noteBefore("queueHandoff", 2, PrClosed)).then(queueHandoff(2, 6)).expect(and { after(2, PrClosed), not(P::pr(2).handoffDue) })
  run prEndRunClosedNoteTest = init.then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
    .then(queueMerge(2, 7)).then(claim(7)).then(closePr(2))
    .expect(noteBefore("endRun", 2, PrClosed)).then(endRun(7, Done)).expect(and { after(2, PrClosed), P::w.runs.get(7).status == Done })
}

// The values that export-process-map.mjs writes to the JSON of the web app. quint run gives the one state of
// the trace as ITF.
module process_export {
  import base.* from "./base"
  import process_map.* from "./process_map"

  var out: { runs: Machine[RunStatus], issue: Machine[IssueStatus], sighting: Machine[SightingStatus], pr: Machine[PrStatus] }

  action init = out' = { runs: RUN_MACHINE, issue: ISSUE_MACHINE, sighting: SIGHTING_MACHINE, pr: PR_MACHINE }
  action step = out' = out
}
