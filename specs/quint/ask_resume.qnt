// Segment 1: ask and resume.
//
// Models: the agent asks in a turn, and the run waits after the turn. The user or the overseer
// answers, and the answer makes a wakeup. The runner resumes the run with all the pending answers
// of the run in one turn, and acks them at the start of the turn. Mark done, the drop of the
// answers of a chat, the overseer's end of a waiting run, and the stop of a run by the user.
// Leaves out: the runner stop and crash, the heartbeat check and the usage limit (segment 2), chat
// messages, the publish of a draft, record_decision (an answer with no wakeup).
// Maps to the code:
//   ask          POST /questions (packages/api/src/routes/questions.ts). The run stays running.
//   endTurn      run() in packages/runner/src/turns.ts: tools.asked() in turn() (agent-turn.ts) gives waiting.
//   answer       POST /questions/:id/answer: a question-answered wakeup for any run that is not stopped
//                (stoppedAt). The answer to a question of a stopped run is stored with no wakeup.
//   resume       resume() in poll.ts: the change to running (PATCH /runs/:id with the wakeup),
//                then the turn. The poll starts it only when the run has no open question.
//   ackStart     onStart of resume(): the acks of the batch.
//   dropAnswers  resume() after a 409 on a done watch: the runner acks each answer.
//   markDone     markDone() and closeWaits() in packages/api/src/routes/watches.ts.
//   stop         POST /runs/:id/stop (packages/api/src/routes/runs.ts).
//   overseer     a Claude session that a person starts over SSH. It answers through the same api
//                as the user, so the store records "user" for both. It defers a question that
//                needs a person (packages/runner/src has no such flag: the overseer reads the text).
//   endWaiting   the overseer ends a waiting run with PATCH /runs/:id {"status":"done"}, for
//                example a scoping run that closed its issue with no spec.
module ask_resume {
  import base.* from "./base"

  var w: World

  action init = w' = emptyWorld

  // --- The runner and the agent ----------------------------------------------------------------

  action createRun(r: int): bool = {
    val watch = runWatch.get(r)
    all {
      w.runs.get(r).status == NoRun,
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).size() == 0,
      w' = setRun(w, r, _ => { ...noRun, status: Queued }).tick(),
    }
  }

  action claim(r: int): bool = all {
    w.runs.get(r).status == Queued,
    w' = setRun(w, r, x => { ...x, status: Running, inTurn: true, asked: false }).tick(),
  }

  // The agent asks during a turn. The run stays running until the turn ends.
  action ask(r: int, q: int, needsUser: bool): bool = all {
    w.runs.get(r).inTurn,
    w.questions.get(q).status == NoQuestion,
    w' = w
      .setQuestion(q, _ => { ...noQuestion, runId: r, status: Open, needsUser: needsUser, askedAt: w.clock })
      .setRun(r, x => { ...x, asked: true })
      .tick(),
  }

  // A turn that asked ends waiting. Else the run ends done or failed.
  action endTurn(r: int, s: RunStatus): bool = {
    val rr = w.runs.get(r)
    all {
      rr.inTurn,
      if (rr.asked) s == Waiting else Set(Done, Failed).contains(s),
      w' = setRun(w, r, x => { ...x, status: s, inTurn: false, asked: false }).tick(),
    }
  }

  // The answers of r that wait for a turn.
  def batch(r: int): Set[Wakeup] = pendingAnswers(w, r).filter(k => k.given == 0)

  // The change to running is the lock of the turn: 409 when the run is running, the watch is done
  // or another run of the watch is active. A done or failed run runs again.
  def canResume(r: int): bool = and {
    batch(r).size() > 0,
    not(hasOpenQuestion(w, r)),
    w.runs.get(r).status != Running,
    not(w.watchDone.get(runWatch.get(r))),
    activeRuns(w, runWatch.get(r)).exclude(Set(r)).size() == 0,
  }

  action resume(r: int): bool = {
    val b = batch(r)
    all {
      canResume(r),
      w' = { ...w, wakeups: w.wakeups.map(k => if (b.contains(k)) { ...k, given: k.given + 1 } else k) }
        .setRun(r, x => { ...x, status: Running, inTurn: true, asked: false })
        .tick(),
    }
  }

  // The acks of a batch at the start of its turn. A failed ack is tried again by a later poll,
  // with no turn: this action covers both.
  action ackStart(r: int): bool = {
    val given = pendingAnswers(w, r).filter(k => k.given > 0)
    all {
      given.size() > 0,
      w' = { ...w, wakeups: w.wakeups.map(k => if (given.contains(k)) { ...k, acked: true } else k) }.tick(),
    }
  }

  // A 409 on a done watch: the runner acks each answer and resumes no run. The ack has no body, so
  // the store records the answer as delivered.
  action dropAnswers(r: int): bool = {
    val b = batch(r)
    all {
      b.size() > 0,
      w.watchDone.get(runWatch.get(r)),
      w' = { ...w, wakeups: w.wakeups.map(k => if (b.contains(k)) { ...k, acked: true, delivered: true } else k) }.tick(),
    }
  }

  // --- The user and the overseer ------------------------------------------------------------------

  // The overseer answers only a question that does not need a person.
  def canAnswer(d: Answerer, q: int): bool = and {
    w.questions.get(q).status == Open,
    d == ByUser or (d == ByOverseer and not(w.questions.get(q).needsUser)),
  }

  // A stopped run gets no wakeup: the answer is stored, and resumes no run.
  action answer(d: Answerer, q: int): bool = {
    val question = w.questions.get(q)
    val wake = if (canWake(w, question.runId)) Set({ id: w.clock, reason: QuestionAnswered, runId: question.runId, ref: q, acked: false, delivered: true, given: 0 }) else Set()
    all {
      canAnswer(d, q),
      w' = { ...w, wakeups: w.wakeups.union(wake) }
        .setQuestion(q, x => { ...x, status: Answered, answeredBy: d, answeredAt: w.clock })
        .tick(),
    }
  }

  // The overseer leaves a question for the user, with its recommendation.
  action defer(q: int): bool = {
    val question = w.questions.get(q)
    all {
      question.status == Open,
      question.needsUser,
      not(question.deferred),
      w' = setQuestion(w, q, x => { ...x, deferred: true }).tick(),
    }
  }

  // The overseer ends a waiting run that has no open question.
  action endWaiting(r: int): bool = all {
    w.runs.get(r).status == Waiting,
    not(hasOpenQuestion(w, r)),
    w' = setRun(w, r, x => { ...x, status: Done }).tick(),
  }

  // The user or the overseer marks the watch done. In a chat, each answer that waits gets an ack
  // with delivered false.
  def canMarkDone(watch: int): bool = not(w.watchDone.get(watch)) and not(doneBlocked(w, watch))

  action markDone(watch: int): bool = all {
    canMarkDone(watch),
    val closed = if (isChat(watch)) w.wakeups.map(k =>
      if (not(k.acked) and runWatch.get(k.runId) == watch and k.reason == QuestionAnswered) { ...k, acked: true, delivered: false } else k
    ) else w.wakeups
    w' = { ...w, watchDone: w.watchDone.set(watch, true), wakeups: closed }.tick(),
  }

  // The user stops a run. An open question of the run stays open, and does not block Mark done.
  action stop(r: int): bool = all {
    canStop(w, r),
    w' = stopRun(w, r).tick(),
  }

  action step = {
    nondet r = RUNS.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet watch = WATCHES.oneOf()
    nondet s = Set(Waiting, Done, Failed).oneOf()
    nondet needsUser = Bool.oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    any {
      createRun(r), claim(r), ask(r, q, needsUser), endTurn(r, s), resume(r), ackStart(r), dropAnswers(r),
      answer(d, q), defer(q), endWaiting(r), markDone(watch), stop(r),
    }
  }

  // --- Rules that must always hold ---------------------------------------------------------------

  def answerWakeups(q: int): Set[Wakeup] = w.wakeups.filter(k => k.reason == QuestionAnswered and k.ref == q)

  // A waiting run has an open question, or an answer that waits for its turn.
  val waitingHasReason = RUNS.forall(r =>
    w.runs.get(r).status == Waiting implies (hasOpenQuestion(w, r) or pendingAnswers(w, r).size() > 0))

  // An open question belongs to an active run, so its answer has a run to resume. A stopped run is the exception:
  // its answer resumes no run.
  val openQuestionHasActiveRun = QUESTIONS.forall(q => {
    val question = w.questions.get(q)
    question.status == Open implies (isActive(w.runs.get(question.runId).status) or w.runs.get(question.runId).stopped)
  })

  // Each answer has one wakeup, except an answer to a question of a stopped run. An answer goes to no agent only in
  // a chat that is done, or when the stop acks its wakeup.
  val noLostAnswer = QUESTIONS.forall(q => {
    val question = w.questions.get(q)
    val stopped = w.runs.get(question.runId).stopped
    question.status == Answered implies and {
      answerWakeups(q).size() == 1 or (stopped and answerWakeups(q).size() == 0),
      answerWakeups(q).forall(k => (k.acked and not(k.delivered)) implies (stopped or (isChat(runWatch.get(k.runId)) and w.watchDone.get(runWatch.get(k.runId))))),
    }
  })

  // No turn gets an answer twice.
  val answerGivenOnce = w.wakeups.forall(k => k.given <= 1)

  // An answer that the store records as delivered went to a turn.
  val deliveredMeansGiven = w.wakeups.forall(k => (k.acked and k.delivered) implies k.given >= 1)

  // The overseer never answers a question that needs a person.
  val overseerAnswersOnlyClear = QUESTIONS.forall(q =>
    w.questions.get(q).answeredBy == ByOverseer implies not(w.questions.get(q).needsUser))

  val inv = and {
    baseRules(w),
    waitingHasReason,
    openQuestionHasActiveRun,
    noLostAnswer,
    answerGivenOnce,
    deliveredMeansGiven,
    overseerAnswersOnlyClear,
  }

  // --- Witnesses ------------------------------------------------------------------------------

  // Ask, answer, resume, and the run ends done.
  run askAnswerResumeTest =
    init
      .then(createRun(2)).then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .expect(w.runs.get(2).status == Waiting)
      .then(answer(ByOverseer, 1)).then(resume(2)).then(ackStart(2)).then(endTurn(2, Done))
      .expect(and { inv, w.runs.get(2).status == Done, w.wakeups.forall(k => k.acked and k.delivered and k.given == 1) })

  // Two questions of one turn, answered in the reverse order: one turn gets both answers.
  run reverseOrderTest =
    init
      .then(createRun(2)).then(claim(2)).then(ask(2, 1, false)).then(ask(2, 2, false)).then(endTurn(2, Waiting))
      .then(answer(ByUser, 2))
      // The poll waits for the answer of the other open question.
      .expect(not(canResume(2)))
      .then(answer(ByUser, 1)).then(resume(2)).then(ackStart(2))
      .expect(and {
        inv,
        w.questions.get(1).answeredAt > w.questions.get(2).answeredAt,
        w.wakeups.size() == 2,
        w.wakeups.forall(k => k.given == 1 and k.acked),
      })

  // The overseer defers a question that needs a person, and cannot answer it. The user answers.
  run deferTest =
    init
      .then(createRun(3)).then(claim(3)).then(ask(3, 1, true)).then(endTurn(3, Waiting))
      .then(defer(1))
      .expect(not(canAnswer(ByOverseer, 1)))
      .then(answer(ByUser, 1)).then(resume(3))
      .expect(and { inv, w.questions.get(1).deferred, w.questions.get(1).answeredBy == ByUser })

  // The overseer ends a waiting run while an answer waits for it. The answer then runs the done
  // run again: the code resumes an ended run (WT-31).
  run endedRunResumesTest =
    init
      .then(createRun(2)).then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(answer(ByUser, 1)).then(endWaiting(2))
      .expect(w.runs.get(2).status == Done)
      .then(resume(2))
      .expect(and { inv, w.runs.get(2).status == Running })

  // In a chat, Mark done drops an answer whose run ended before its turn.
  run chatDropTest =
    init
      .then(createRun(1)).then(claim(1)).then(ask(1, 1, false)).then(endTurn(1, Waiting))
      .then(answer(ByUser, 1)).then(endWaiting(1)).then(markDone(1))
      .expect(and { inv, w.wakeups.forall(k => k.acked and not(k.delivered) and k.given == 0) })

  // Outside a chat, the same answer keeps the watch open until the run gets it.
  run answerBlocksDoneTest =
    init
      .then(createRun(2)).then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(answer(ByUser, 1)).then(endWaiting(2))
      .expect(not(canMarkDone(2)))

  // The user stops a run that waits for the answer to its open question. The question stays open, does not block
  // Mark done, and its answer resumes no run.
  run stopOpenQuestionTest =
    init
      .then(createRun(2)).then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(stop(2))
      .expect(and { inv, w.runs.get(2).status == Failed, w.questions.get(1).status == Open, canMarkDone(2) })
      .then(answer(ByUser, 1))
      .expect(and { inv, w.wakeups.size() == 0, not(canResume(2)) })
}
