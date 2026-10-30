// The process map: the states and the moves of each status machine of the specs, as pure values (WT-43).
//
// Models: nothing new. It lists the run status machine of base.qnt (base_machine), and the issue status
// machine and the sighting machine of issue.qnt (segment 6). Each move names the action of the segment that
// makes it, and the witness below that shows the move in that segment.
// Leaves out: the moves of the other segments, for example the crash and the heartbeat check of segment 2.
// Maps to the code: export-process-map.mjs writes the values of process_export to
// packages/web/src/processMap.json, and the Process tab of the web app draws them
// (packages/web/src/pages/ProcessPage.tsx). check.sh fails when the JSON is not the export of this file, and
// when a move names a witness that is not in this file. A witness fails when a segment drops its move. The
// simulator of run_map and issue_map checks movesListed: each status change of a step is a move that the map
// lists for the action of the step. So a move that a segment adds fails the check too.
//
// A move from each status to each other status is an any move: the machine lists it once, with no from and
// no to. moveIssue is one: a person, the overseer or GitHub can move an issue to any status in Linear.
module process_map {
  import base.* from "./base"

  // A move of a machine. name: the action of the segment. what: one sentence for the web app. test: the
  // witness of the move in this file.
  type Move[s] = { name: str, from: s, to: s, what: str, test: str }
  type AnyMove = { name: str, what: str, test: str }
  // initial: the state of an entity that does not exist yet. The web app shows no live entity in it.
  type Machine[s] = { title: str, spec: str, initial: s, states: List[s], moves: List[Move[s]], anyMoves: List[AnyMove] }

  // True when the machine lists the move.
  pure def listed(m: Machine[s], name: str, src: s, dst: s): bool =
    m.moves.select(x => x.name == name and x.from == src and x.to == dst).length() == 1
  pure def listedAny(m: Machine[s], name: str): bool = m.anyMoves.select(x => x.name == name).length() == 1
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
      { name: "resume", from: Failed, to: Running, what: "A message resumes the run.", test: "runResumeFailedTest" },
    ],
    anyMoves: [],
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
      { name: "moveIssue", from: InProgress, to: InReview, what: "GitHub moves the issue when the PR opens.", test: "issueReviewTest" },
      { name: "moveIssue", from: InReview, to: IssueDone, what: "GitHub moves the issue when the PR merges.", test: "issueDoneTest" },
    ],
    anyMoves: [
      { name: "moveIssue", what: "A person, the overseer or GitHub moves the issue to a different status in Linear.", test: "issueMoveAnyTest" },
    ],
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
      { name: "linkIssue", from: SightingOpen, to: Watched, what: "A chat links the issue.", test: "sightingLinkTest" },
    ],
    anyMoves: [],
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
  action claim(r: int): bool = all { B::claim(r), record("claim") }
  action endTurn(r: int, s: RunStatus): bool = all { B::endTurn(r, s), record("endTurn") }
  action interrupt(r: int): bool = all { B::interrupt(r), record("interrupt") }
  action resume(r: int): bool = all { B::resume(r), record("resume") }
  action markDone(watch: int): bool = all { B::markDone(watch), record("markDone") }

  action step = {
    nondet r = RUNS.oneOf()
    nondet watch = WATCHES.oneOf()
    // Each status, not only the ones that B::step picks: the checks of the actions of the segment decide. A check
    // that lets a new status in then gives a move that the map does not list.
    nondet s = statesOf(RUN_MACHINE).oneOf()
    any { createRun(r), claim(r), endTurn(r, s), interrupt(r), resume(r), markDone(watch) }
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
  action startChat(r: int): bool = all { I::startChat(r), record("startChat") }
  action linkIssue(watch: int, i: int): bool = all { I::linkIssue(watch, i), record("linkIssue") }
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

  action step = {
    nondet i = ISSUES.oneOf()
    nondet s = statesOf(ISSUE_MACHINE).oneOf()
    nondet h = Set(HintDev, HintScoping).oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet a = Set(Scope, Dev, Dismiss).oneOf()
    nondet watch = WATCHES.oneOf()
    nondet r = RUNS.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet kind = Set(Scoping, Implementation, Chat).oneOf()
    // Each status, also the ones that I::step does not pick: the checks of the actions of the segment decide.
    nondet rs = statesOf(RUN_MACHINE).oneOf()
    nondet needsUser = Bool.oneOf()
    any {
      createIssue(i, s), moveIssue(i, s), sync(i), hint(i, h),
      decide(d, i, a, watch, r), createWatch(i, kind, watch, r), startChat(r), linkIssue(watch, i),
      startRun(watch, r, kind), complete(i), markDone(watch), reopen(watch), sendMessage(watch),
      claim(r), ask(r, q, needsUser), answer(d, q), resume(r), ackStart(r), endWaiting(r),
      saveSpec(r), endTurn(r, rs), resumeChat(r), ackChat(r), publish(i),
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
  run sightingLinkTest = init.then(createIssue(1, Backlog)).then(sync(1)).then(startChat(1))
    .expect(sightingBefore("linkIssue", 1, SightingOpen, Watched)).then(linkIssue(1, 1)).expect(sightingAfter(1, Watched))
}

// The values that export-process-map.mjs writes to the JSON of the web app. quint run gives the one state of
// the trace as ITF.
module process_export {
  import base.* from "./base"
  import process_map.* from "./process_map"

  var out: { runs: Machine[RunStatus], issue: Machine[IssueStatus], sighting: Machine[SightingStatus] }

  action init = out' = { runs: RUN_MACHINE, issue: ISSUE_MACHINE, sighting: SIGHTING_MACHINE }
  action step = out' = out
}
