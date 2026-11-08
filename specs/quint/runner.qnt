// Segment 2: the runner and supervisor lifecycle.
//
// Models: two runners and the supervisor. A process starts, stops (SIGTERM), crashes (SIGKILL), and,
// in partitionStep only, loses its link to the api, aborts its turns, and gets the link back. The runner
// lease, the heartbeat check, the resume of an interrupted run with the pending answers, INTERRUPT_LIMIT,
// and the usage-limit pause. The api refuses an interrupt or an end of a turn of a process that does not
// run the current turn (WT-589). The questions, answers and Mark done of segment 1.
// Leaves out: the time. A run is stale when no process that reaches the api runs its turn: the model
// does not count the 3 heartbeats of 30 s, or the 60 s of the lease. A stop that comes before the agent
// starts. Chat messages. The claim backoff and the contract version.
// Maps to the code (packages/runner/src/runner.ts unless named):
//   takeLease       takeLease() (packages/runner/src/lease.ts) and PUT /runner/lease
//                   (packages/api/src/routes/runner.ts). A lease that its holder does not renew ends: a
//                   down or unlinked holder does not renew. The holder aborts its turns before the end
//                   (abortTurns), so a new holder needs a holder with no turns.
//   abortTurns      the abort deadline (armLeaseDeadline and lapseLease, packages/runner/src/lease.ts): a
//                   runner with no held renew for LEASE_TTL_MS aborts its turns through onLapse. Its link
//                   is down, so no write reaches the api.
//   claim, resume   claim() (packages/runner/src/claim.ts) and resume() (packages/runner/src/poll.ts). A
//                   runner works only while it holds the lease. The supervisor works only on ops runs, and
//                   the runner never does (ofClaimer).
//   startTurn       the change to running, then onStart of resume() (poll.ts): the agent gets the batch, and
//                   the runner acks it. After a failed ack, the wakeup stays pending in the delivered
//                   set of the process, which a crash loses.
//   ack             ackDelivered() (packages/runner/src/acks.ts): the ack of a later poll after a failed ack.
//   heartbeatCheck  interruptStale() (poll.ts): a running run that no process of this runner runs, with
//                   no heartbeat, is interrupted.
//   interrupt       POST /runs/:id/interrupt (packages/api/src/routes/runs.ts): a runner-restarted
//                   wakeup, or failed after INTERRUPT_LIMIT of them in a row. A usage-limit wakeup is
//                   not counted. The interrupt of a turn carries its runner: 409
//                   RUN_TURN_OF_OTHER_RUNNER when the run has a turn of another process. The heartbeat
//                   check carries none.
//   stop            the SIGTERM of make runner, and the stop after a lost lease (serveUntilStop):
//                   stop() acks each wakeup of the delivered set, with the interrupts of the turns.
//   endTurn         run() (packages/runner/src/turns.ts): PATCH /runs/:id with the runner of the turn. Only the change to waiting
//                   checks the status. The end of a turn that is not current gets 409
//                   RUN_TURN_OF_OTHER_RUNNER: no change to the run. The api keeps turnRunner at the
//                   end of a turn and refuses an end of an interrupted run, so a late end after the
//                   heartbeat check, or after the end of a turn of another runner, also gets 409.
module runner {
  import base.* from "./base"
  import ask_resume as S1 from "./ask_resume"

  val w = S1::w

  // INTERRUPT_LIMIT in packages/contract/src/schemas.ts.
  pure val LIMIT = 3

  // Runner 1 and the supervisor are up. Runner 2 starts later, as a second runner.
  action init = S1::w' = { ...emptyWorld, procs: emptyWorld.procs.set(1, { up: true, linked: true, turns: Set(), delivered: Set() }).set(SUPERVISOR, { up: true, linked: true, turns: Set(), delivered: Set() }) }

  // --- Reads ------------------------------------------------------------------------------------

  def proc(p: int): Proc = w.procs.get(p)
  def reaches(p: int): bool = proc(p).up and proc(p).linked
  // The process works on this tick: the supervisor always, a runner only with the lease.
  def works(p: int): bool = reaches(p) and (p == SUPERVISOR or w.leaseHolder == p)
  // The supervisor claims only the ops runs, and a runner only the other runs.
  def mine(p: int, r: int): bool = (p == SUPERVISOR) == (w.runs.get(r).kind == Ops)
  // The usage-limit pause holds the runner, not the supervisor.
  def held(p: int): bool = p != SUPERVISOR and w.usagePause
  // A process that reaches the api runs a turn of r, so its heartbeats arrive.
  def liveTurn(r: int): bool = PROCS.exists(p => reaches(p) and proc(p).turns.contains(r))
  // The process runs the turn that the api knows.
  def current(p: int, r: int): bool = w.runs.get(r).inTurn and w.runs.get(r).turnBy == p and proc(p).turns.contains(r)

  // The runner-restarted wakeups of r since its last answer or chat wakeup (interruptsInARow).
  pure def restartsInARow(x: World, r: int): int = {
    val counted = x.wakeups.filter(k => k.runId == r and k.reason != UsageLimit)
    val others = counted.filter(k => k.reason != RunnerRestarted).map(k => k.id)
    val last = others.fold(-1, (a, b) => if (b > a) b else a)
    counted.filter(k => k.reason == RunnerRestarted and k.id > last).size()
  }

  pure val noWakeup: Wakeup = { id: -1, reason: ChatReply, runId: 1, ref: 0, acked: true, delivered: true, given: 0 }

  // --- Writes -----------------------------------------------------------------------------------

  pure def setProc(x: World, p: int, f: Proc => Proc): World = { ...x, procs: x.procs.setBy(p, f) }

  // POST /runs/:id/interrupt from the process by. 409 (no change) when the run is not running, or when it
  // has a turn of a process other than by. by 0: no process check (the heartbeat check).
  pure def interruptRun(x: World, r: int, reason: WakeupReason, by: int): World =
    if (x.runs.get(r).status != Running) x
    else if (by != 0 and x.runs.get(r).inTurn and x.runs.get(r).turnBy != by) x
    else if (reason == RunnerRestarted and restartsInARow(x, r) >= LIMIT)
      setRun(x, r, y => { ...y, status: Failed, inTurn: false, turnBy: 0 }).tick()
    else {
      val k = { id: x.clock, reason: reason, runId: r, ref: 0, acked: false, delivered: true, given: 0 }
      { ...setRun(x, r, y => { ...y, status: Interrupted, inTurn: false, turnBy: 0 }), wakeups: x.wakeups.union(Set(k)), usagePause: x.usagePause or reason == UsageLimit }.tick()
    }

  // The change to running of a turn of p on r. The wakeups of the batch go to the agent, and onStart
  // acks them. A failed ack (ackOk false) leaves them pending, in the delivered set of p.
  pure def startTurn(x: World, p: int, r: int, batch: Set[Wakeup], ackOk: bool): World = {
    val ids = batch.map(k => k.id)
    val y = { ...x, wakeups: x.wakeups.map(k => if (ids.contains(k.id)) { ...k, given: k.given + 1, acked: ackOk } else k) }
    setRun(y, r, z => { ...z, status: Running, inTurn: true, asked: false, turnBy: p })
      .setProc(p, q => { ...q, turns: q.turns.union(Set(r)), delivered: if (ackOk) q.delivered else q.delivered.union(ids) })
      .tick()
  }

  // --- The processes ---------------------------------------------------------------------------

  action start(p: int): bool = all {
    not(proc(p).up),
    S1::w' = setProc(w, p, _ => { up: true, linked: true, turns: Set(), delivered: Set() }).tick(),
  }

  // No status change: the runs stay running with no heartbeat. The turns and the delivered set end.
  action crash(p: int): bool = all {
    proc(p).up,
    // No write to the api, so not setRun: updatedAt stays.
    val y = RUNS.fold(w, (x, r) => if (x.runs.get(r).turnBy == p) { ...x, runs: x.runs.setBy(r, z => { ...z, inTurn: false, turnBy: 0 }) } else x)
    S1::w' = setProc(y, p, _ => { up: false, linked: false, turns: Set(), delivered: Set() }).tick(),
  }

  // The runner interrupts each run whose turn it runs, acks each wakeup of its delivered set, then exits
  // and gives the lease back. p reaches the api, so the acks arrive. A stop while the api does not answer
  // loses the acks, as a crash does: the model leaves it out.
  action stop(p: int): bool = all {
    reaches(p),
    val acked = { ...w, wakeups: w.wakeups.map(k => if (proc(p).delivered.contains(k.id)) { ...k, acked: true } else k) }
    val y = proc(p).turns.fold(acked, (x, r) => interruptRun(x, r, RunnerRestarted, p))
    val z = setProc(y, p, _ => { up: false, linked: false, turns: Set(), delivered: Set() })
    S1::w' = { ...z, leaseHolder: if (w.leaseHolder == p) 0 else w.leaseHolder }.tick(),
  }

  action unlink(p: int): bool = all {
    reaches(p),
    S1::w' = setProc(w, p, q => { ...q, linked: false }).tick(),
  }

  action relink(p: int): bool = all {
    proc(p).up,
    not(proc(p).linked),
    S1::w' = setProc(w, p, q => { ...q, linked: true }).tick(),
  }

  // A runner that does not reach the api drops its turns with no write, as a crash does, but the process
  // stays up and keeps its delivered set. In the code it comes LEASE_TTL_MS after the request of the last
  // held renew, so before the lease ends.
  action abortTurns(p: int): bool = all {
    RUNNERS.contains(p),
    proc(p).up,
    not(proc(p).linked),
    proc(p).turns.size() > 0,
    val y = RUNS.fold(w, (x, r) => if (x.runs.get(r).turnBy == p) { ...x, runs: x.runs.setBy(r, z => { ...z, inTurn: false, turnBy: 0 }) } else x)
    S1::w' = setProc(y, p, q => { ...q, turns: Set() }).tick(),
  }

  // The lease of a holder that does not renew ends only after the holder aborted its turns.
  def canTakeLease(p: int): bool = and {
    RUNNERS.contains(p),
    reaches(p),
    w.leaseHolder != p,
    w.leaseHolder == 0 or (not(reaches(w.leaseHolder)) and proc(w.leaseHolder).turns.size() == 0),
  }

  action takeLease(p: int): bool = all {
    canTakeLease(p),
    S1::w' = { ...w, leaseHolder: p }.tick(),
  }

  // --- The runs ----------------------------------------------------------------------------------

  action createRun(r: int, kind: RunKind): bool = {
    val watch = runWatch.get(r)
    all {
      w.runs.get(r).status == NoRun,
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).size() == 0,
      S1::w' = setRun(w, r, _ => { ...noRun, status: Queued, kind: kind }).tick(),
    }
  }

  def canClaim(p: int, r: int): bool = and { works(p), mine(p, r), not(held(p)), w.runs.get(r).status == Queued }

  action claim(p: int, r: int): bool = all {
    canClaim(p, r),
    S1::w' = startTurn(w, p, r, Set(), true),
  }

  def stale(p: int, r: int): bool = and {
    works(p),
    mine(p, r),
    w.runs.get(r).status == Running,
    not(proc(p).turns.contains(r)),
    not(liveTurn(r)),
  }

  action heartbeatCheck(p: int, r: int): bool = all {
    stale(p, r),
    S1::w' = interruptRun(w, r, RunnerRestarted, 0),
  }

  // The answers of r that wait for a turn, as p sees them: p does not give again what it gave.
  def answersFor(p: int, r: int): Set[Wakeup] = pendingAnswers(w, r).filter(k => not(proc(p).delivered.contains(k.id)))

  def canResumeAnswers(p: int, r: int): bool = and {
    works(p),
    mine(p, r),
    not(held(p)),
    answersFor(p, r).size() > 0,
    not(hasOpenQuestion(w, r)),
    w.runs.get(r).status != Running,
    not(w.watchDone.get(runWatch.get(r))),
    activeRuns(w, runWatch.get(r)).exclude(Set(r)).size() == 0,
  }

  action resumeAnswers(p: int, r: int, ackOk: bool): bool = all {
    canResumeAnswers(p, r),
    S1::w' = startTurn(w, p, r, answersFor(p, r), ackOk),
  }

  // A runner-restarted or usage-limit wakeup. A usage-limit wakeup waits for the reset. A run that is
  // not interrupted has no turn to resume: the ack only. Else the turn also gets the pending answers,
  // when the run has no open question.
  def canResumeCut(p: int, k: Wakeup): bool = and {
    w.wakeups.contains(k),
    not(k.acked),
    k.reason == RunnerRestarted or k.reason == UsageLimit,
    works(p),
    mine(p, k.runId),
    not(held(p)),
    not(proc(p).delivered.contains(k.id)),
  }

  action resumeCut(p: int, k: Wakeup, ackOk: bool): bool = all {
    canResumeCut(p, k),
    val r = k.runId
    if (w.runs.get(r).status != Interrupted)
      S1::w' = { ...w, wakeups: w.wakeups.map(x => if (x.id == k.id) { ...x, acked: true } else x) }.tick()
    else {
      val answers = if (hasOpenQuestion(w, r)) Set() else answersFor(p, r)
      S1::w' = startTurn(w, p, r, Set(k).union(answers), ackOk)
    },
  }

  // The newest pending restart or usage-limit wakeup of r, or noWakeup.
  def latestCut(r: int): Wakeup =
    pending(w).filter(k => k.runId == r and (k.reason == RunnerRestarted or k.reason == UsageLimit))
      .fold(noWakeup, (a, k) => if (k.id > a.id) k else a)

  // resumeCut on the newest such wakeup of r: for the tests.
  action resumeRun(p: int, r: int, ackOk: bool): bool = resumeCut(p, latestCut(r), ackOk)

  action ack(p: int, id: int): bool = all {
    reaches(p),
    proc(p).delivered.contains(id),
    val y = { ...w, wakeups: w.wakeups.map(k => if (k.id == id) { ...k, acked: true } else k) }
    S1::w' = setProc(y, p, q => { ...q, delivered: q.delivered.exclude(Set(id)) }).tick(),
  }

  // The end of a turn of p. The PATCH of the end reaches the api only when p does. The end of a turn that
  // is not the current one gets 409 RUN_TURN_OF_OTHER_RUNNER, so it makes no change to the run.
  action endTurn(p: int, r: int, s: RunStatus): bool = {
    val x = w.runs.get(r)
    val mineNow = current(p, r)
    val ended = setProc(w, p, q => { ...q, turns: q.turns.exclude(Set(r)) })
    all {
      proc(p).up,
      proc(p).turns.contains(r),
      Set(Waiting, Done, Failed).contains(s),
      if (mineNow) (if (x.asked) s == Waiting else s != Waiting) else true,
      S1::w' =
        if (not(proc(p).linked))
          // No PATCH: the run stays running with no turn, and the heartbeat check finds it.
          (if (mineNow) setRun(ended, r, z => { ...z, inTurn: false, turnBy: 0 }) else ended).tick()
        else if (not(mineNow) or (s == Waiting and x.status != Running)) ended.tick()
        else setRun(ended, r, z => { ...z, status: s, inTurn: false, asked: false, turnBy: 0 }).tick(),
    }
  }

  // The turn stops at a Claude usage limit.
  action usageLimit(p: int, r: int): bool = all {
    current(p, r),
    proc(p).linked,
    val y = setProc(w, p, q => { ...q, turns: q.turns.exclude(Set(r)) })
    S1::w' = interruptRun(y, r, UsageLimit, p),
  }

  action reset: bool = all {
    w.usagePause,
    S1::w' = { ...w, usagePause: false }.tick(),
  }

  // --- The agent, the user and the overseer (segment 1) ----------------------------------------------

  action ask(r: int, q: int, needsUser: bool): bool = S1::ask(r, q, needsUser)
  action answer(d: Answerer, q: int): bool = S1::answer(d, q)
  action markDone(watch: int): bool = S1::markDone(watch)

  action step = {
    nondet p = PROCS.oneOf()
    nondet r = RUNS.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet watch = WATCHES.oneOf()
    nondet s = Set(Waiting, Done, Failed).oneOf()
    nondet kind = Set(Scoping, Implementation, Ops).oneOf()
    nondet needsUser = Bool.oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet ackOk = Bool.oneOf()
    // A pick from a set that can be empty: the dummy entry fails the checks of the action.
    nondet id = proc(p).delivered.union(Set(-1)).oneOf()
    nondet k = w.wakeups.union(Set(noWakeup)).oneOf()
    any {
      start(p), crash(p), stop(p), takeLease(p),
      createRun(r, kind), claim(p, r), heartbeatCheck(p, r), resumeAnswers(p, r, ackOk), ack(p, id), endTurn(p, r, s),
      usageLimit(p, r), reset,
      ask(r, q, needsUser), answer(d, q), markDone(watch),
      resumeCut(p, k, ackOk),
    }
  }

  // The step with a link that breaks, and the abort of the turns of a runner with no link. inv holds under
  // it too: check.sh runs the simulator with this step.
  action partitionStep = {
    nondet p = PROCS.oneOf()
    any { step, unlink(p), relink(p), abortTurns(p) }
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // At most one process runs a turn of a run.
  val oneTurnPerRun = RUNS.forall(r => PROCS.filter(p => proc(p).up and proc(p).turns.contains(r)).size() <= 1)

  // A run that crashes each turn fails: never more than LIMIT restarts in a row.
  val limitHolds = RUNS.forall(r => restartsInARow(w, r) <= LIMIT)

  // A runner never runs an ops run, and the supervisor runs only ops runs.
  val claimersKeepToTheirRuns = PROCS.forall(p => proc(p).turns.forall(r => mine(p, r)))

  // The run of the current turn is running, and its process runs the turn.
  val turnHasProcess = RUNS.forall(r => w.runs.get(r).inTurn implies (w.runs.get(r).status == Running and proc(w.runs.get(r).turnBy).turns.contains(r)))

  // A turn of a process that reaches the api is the turn that the api knows. Only a process with no
  // link can run a turn that the api does not know.
  val liveTurnIsCurrent = PROCS.forall(p => reaches(p) implies proc(p).turns.forall(r => current(p, r)))

  // No turn gets an answer twice. A restart wakeup can go to a second turn after a crash: that turn
  // only resumes the run again.
  val answerGivenOnce = w.wakeups.forall(k => k.reason == QuestionAnswered implies k.given <= 1)

  // An answer that the store records as delivered went to a turn. A restart wakeup of a run that is not
  // interrupted gets an ack with no turn.
  val answerDeliveredMeansGiven = w.wakeups.forall(k => (k.reason == QuestionAnswered and k.acked and k.delivered) implies k.given >= 1)

  val inv = and {
    baseRules(w),
    S1::waitingHasReason,
    S1::noLostAnswer,
    answerDeliveredMeansGiven,
    S1::overseerAnswersOnlyClear,
    oneTurnPerRun,
    limitHolds,
    claimersKeepToTheirRuns,
    turnHasProcess,
    liveTurnIsCurrent,
  }

  // --- Witnesses ------------------------------------------------------------------------------

  // A crash with one running and one waiting run. A second runner takes the lease, and both runs go on.
  run crashRecoveryTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(createRun(3, Scoping)).then(claim(1, 3)).then(ask(3, 1, false)).then(endTurn(1, 3, Waiting))
      .then(crash(1))
      .expect(w.runs.get(2).status == Running and not(w.runs.get(2).inTurn))
      .then(start(2)).then(takeLease(2))
      .then(heartbeatCheck(2, 2)).then(resumeRun(2, 2, true))
      .then(answer(ByUser, 1)).then(resumeAnswers(2, 3, true))
      .expect(and { inv, answerGivenOnce, current(2, 2), current(2, 3) })

  // A usage limit holds every claim and resume until the reset. Then the run resumes.
  run usageLimitTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2)).then(usageLimit(1, 2))
      .then(createRun(3, Scoping))
      .expect(and { w.usagePause, w.runs.get(2).status == Interrupted, not(canClaim(1, 3)), not(canResumeCut(1, latestCut(2))) })
      .then(reset).then(resumeRun(1, 2, true))
      .expect(and { inv, current(1, 2), restartsInARow(w, 2) == 0 })

  // A run whose turn each runner stop catches fails at the stop after LIMIT restarts in a row.
  run limitTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(stop(1)).then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, true))
      .then(stop(1)).then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, true))
      .then(stop(1)).then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, true))
      .expect(restartsInARow(w, 2) == LIMIT)
      .then(stop(1))
      .expect(and { inv, w.runs.get(2).status == Failed })

  // The supervisor runs the ops runs, and a runner never does.
  run supervisorTest =
    init
      .then(takeLease(1))
      .then(createRun(4, Ops))
      .expect(not(canClaim(1, 4)))
      .then(claim(SUPERVISOR, 4))
      .expect(and { inv, current(SUPERVISOR, 4) })

  // Fix (WT-588): the ack of a restart turn fails, and the runner stops before a later poll acks it. The
  // stop acks the answer of its delivered set, so the restart turn of the next runner does not get it again.
  run doubleAnswerTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2)).then(ask(2, 1, false))
      .then(stop(1)).then(answer(ByUser, 1))
      .then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, false))
      .then(stop(1))
      .then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, true))
      .expect(and { inv, answerGivenOnce })

  // Gap (WT-588): an answer goes to two turns. The path of doubleAnswerTest with a crash in place of the
  // second stop. The crash loses the delivered set, so the restart turn of the next runner gets the answer again.
  run crashDoubleAnswerTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2)).then(ask(2, 1, false))
      .then(stop(1)).then(answer(ByUser, 1))
      .then(start(1)).then(takeLease(1)).then(resumeRun(1, 2, false))
      .then(crash(1))
      // The lease of runner 1 has not ended, so the new process of runner 1 holds it.
      .then(start(1)).then(heartbeatCheck(1, 2)).then(resumeRun(1, 2, true))
      .expect(and { inv, not(answerGivenOnce) })

  // Fix (WT-589): a runner loses its link to the api in a turn. A second runner cannot take the lease until
  // the first runner aborts its turns. Then it takes the lease, finds the run stale, and resumes it. When
  // the link comes back, the first runner sees the lost lease and stops: it has no turn to interrupt, so
  // the turn of the second runner stays current.
  run twoTurnsTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(unlink(1))
      .then(start(2))
      .expect(not(canTakeLease(2)))
      .then(abortTurns(1)).then(takeLease(2)).then(heartbeatCheck(2, 2)).then(resumeRun(2, 2, true))
      .then(relink(1)).then(stop(1))
      .expect(and { inv, current(2, 2) })

  // For lateWriteTest only, not in a step: the lease of a holder with no link ends while the holder still
  // runs its turns. It is the path of a holder that did not abort, for example a process that woke late.
  action takeLeaseNoAbort(p: int): bool = all {
    RUNNERS.contains(p),
    reaches(p),
    w.leaseHolder != 0,
    not(reaches(w.leaseHolder)),
    S1::w' = { ...w, leaseHolder: p }.tick(),
  }

  // Fix (WT-589): the api check without the abort. A turn of runner 1 is not current: runner 2 found
  // its run stale and resumed it. The late end of that turn with done makes no change: the run stays in the
  // turn of runner 2.
  run lateWriteTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(unlink(1))
      .then(start(2)).then(takeLeaseNoAbort(2)).then(heartbeatCheck(2, 2)).then(resumeRun(2, 2, true))
      .then(relink(1))
      .expect(and { proc(1).turns.contains(2), not(current(1, 2)), current(2, 2) })
      .then(endTurn(1, 2, Done)).then(stop(1))
      .expect(and { current(2, 2), w.runs.get(2).status == Running })

  // Fix (WT-589): the runner check of the interrupt. Runner 2 resumed the run of a turn of runner 1. The stop
  // of runner 1 when its link comes back interrupts that turn: the api refuses it, and the run stays in the
  // turn of runner 2.
  run lateInterruptTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(unlink(1))
      .then(start(2)).then(takeLeaseNoAbort(2)).then(heartbeatCheck(2, 2)).then(resumeRun(2, 2, true))
      .then(relink(1))
      .then(stop(1))
      .expect(and { current(2, 2), w.runs.get(2).status == Running })

  // Fix (WT-589): a late end after the heartbeat check. The heartbeat check of runner 2 interrupted the turn of
  // runner 1, and no runner resumed the run yet. The late end of that turn makes no change: the run stays
  // interrupted, and its runner-restarted wakeup stays pending.
  run lateEndOfInterruptedTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(unlink(1))
      .then(start(2)).then(takeLeaseNoAbort(2)).then(heartbeatCheck(2, 2))
      .then(relink(1))
      .then(endTurn(1, 2, Done))
      .expect(and { w.runs.get(2).status == Interrupted, latestCut(2).reason == RunnerRestarted, latestCut(2).id >= 0 })

  // Fix (WT-589): a late end after the end of a turn of another runner. Runner 2 resumed the run, and its turn
  // ended done. The late end of the turn of runner 1 with failed makes no change: the run stays done.
  run lateEndAfterEndTest =
    init
      .then(takeLease(1))
      .then(createRun(2, Scoping)).then(claim(1, 2))
      .then(unlink(1))
      .then(start(2)).then(takeLeaseNoAbort(2)).then(heartbeatCheck(2, 2)).then(resumeRun(2, 2, true))
      .then(endTurn(2, 2, Done))
      .then(relink(1))
      .then(endTurn(1, 2, Failed))
      .expect(w.runs.get(2).status == Done)
}
