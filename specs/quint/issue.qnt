// Segment 6: the issue lifecycle and the sightings.
//
// Models: the Linear status of each issue (ADR 0003) and its copy in the issue store of the api. The sighting
// of a new issue, Jev's hint, and the decision of the user or the overseer: scope, dev or dismiss. A watch
// that starts with an issue, and the runs that the user starts in a watch. A chat is no watch (ADR 0038), so the
// segment has no chat. The draft of a scoping run (ADR 0008), Scoping complete, and the publish that moves the
// issue to Todo. The questions and answers of segment 1. A user message to a watch. The user moves an issue in
// Linear at any time, also while a run runs.
// Leaves out: the text of an issue, its children and its blockers, the issues of the first sync (all issues
// are sightable), a move of an issue to another team, the problems of a doc, a drift in Linear, the publish
// steps one by one, a child draft, the runner processes (segment 2) and the PR (segment 3). An issue
// moves to In Review or Done through moveIssue: in the code GitHub and the user move it.
// Maps to the code:
//   moveIssue     a person, the overseer or GitHub changes the status in Linear. The overseer closes an issue
//                 this way (save_issue of the Linear MCP).
//   sync          createSync() in packages/runner/src/sync.ts, then PUT /issues and sight()
//                 (packages/api/src/routes/issues.ts, sightings.ts). An issue that waits for work (WAITING)
//                 with no sighting and no watch gets an open sighting. An issue that does not wait for work
//                 loses its open sighting. A new version of the issue has no hint.
//   hint          createHints() in packages/runner/src/hints.ts, POST /sightings/:id/hints: only an open
//                 sighting, one hint for each version of the issue.
//   decide        POST /sightings/:id/decision: only an open sighting. Dismiss changes only the sighting. Dev
//                 needs SIGHTING_DEV_STATUSES (Backlog, Scoping or Todo) in the store. Scope and dev call startWatch(). The
//                 dev run of Dev has fromSighting.
//   createWatch   POST /watches (watches.ts): a dev run needs DEV_STATUSES (Todo or In Progress) in the store
//                 (requireDevStatus). startWatch(): a scoping run needs an issue that is not closed in the
//                 store (requireOpenIssue), requireNoOpenWatch, and the open sighting becomes watched.
//   startRun      POST /watches/:id/runs (startRun, insertRun and requireRunFits in runs.ts): a dev run needs
//                 DEV_STATUSES in the store, and a scoping run an issue that is not closed in the store
//                 (requireOpenIssue).
//   claim         claim() and work() in packages/runner/src/claim.ts. A dev run reads the live status: not in
//                 DEV_STATUSES fails the run, else the runner moves the issue to In Progress. The dev run of Dev
//                 on a sighting (fromSighting) also takes Backlog and Scoping (SIGHTING_DEV_RUN_STATUSES). A scoping run
//                 reads the live issue: closed (isClosed) fails the run, else it opens the draft
//                 (POST /drafts/:root).
//   saveSpec      save_draft of the root (PUT /drafts/:root/docs/:ref, requireOpenDraft).
//   endTurn       run(): a turn that asked waits. A run that holds an open draft that is not out of date
//                 waits for the publish, and autoPublish() calls Scoping complete when no message or answer
//                 waits for a turn. A turn with an error fails that run, and its draft stays open. Else the
//                 run ends done or failed.
//   complete      Scoping complete, POST /drafts/:root/complete: a spec of the root, no publish that waits,
//                 not out of date (outdated: the issue is closed in the store, or a dev run on the issue
//                 started after the run of the draft), and no open question of the issue.
//   publish       poll() in packages/runner/src/poll.ts, publish() in packages/runner/src/wakeup-actions.ts,
//                 publishDraft() in packages/runner/src/publish.ts: no turn of the run at the same time
//                 (exclusive in packages/runner/src/turns.ts). Another run took the draft, or an open question,
//                 stops it. Else step 4 moves the issue to Todo from Backlog or Scoping, and step 5 ends the
//                 run done and sets completedAt.
//   queueDev      queueDevRuns() in wakeup-actions.ts after a publish that ends done, with dev_after_scoping auto
//                 (ADR 0020): after a sync, a dev run in the watch of the scoping run for an issue in Todo. A
//                 refused run (409) is dropped.
//   endWaiting    the overseer ends a waiting run with no open question (PATCH /runs/:id), for example a
//                 scoping run that closed its issue with no spec. The api refuses the done of a dev run with no PR
//                 (DEV_RUN_DONE_NEEDS_PR). The segment has no PR, so the overseer ends no dev run.
//   stop          POST /runs/:id/stop (stopRun in base.qnt, WT-697). Scoping complete refuses the draft of a
//                 stopped run (requireNotStopped in packages/api/src/routes/drafts.ts).
//   sendMessage   POST /watches/:id/messages, addUserMessage() in packages/api/src/routes/messages.ts: a
//                 chat-reply wakeup for the latest run when it has a session. Else the message waits, and
//                 the session of the latest run wakes it (wakeForWaitingMessages).
//   resume        resume() in poll.ts with the answers of segment 1, and ackStart their acks at the start of the
//                 turn. A scoping run on an issue and a dev run read the live issue first, before the change to
//                 running and its 409: closed (isClosed) fails the run and acks the answers, with no turn (WT-674),
//                 also when the watch is done or another run is active. The PATCH that fails the run carries
//                 closeQuestions: each open question of the run gets an answer from watchtower, with no wakeup
//                 (WT-704). The poll starts the restart wakeup of an interrupted run first (resumeCut).
//   interrupt     POST /runs/:id/interrupt (interruptRun in base.qnt): the runner stops in a turn, or the turn ends
//                 at a usage limit. The run is interrupted with a runner-restarted or usage-limit wakeup. At LIMIT
//                 restarts in a row, the runner-restarted interrupt fails the run, and its open questions close
//                 (closeQuestions in base.qnt, WT-897).
//   resumeCut     resume() in poll.ts with that wakeup, on the interrupted run: the turn goes on, also with an open
//                 question, and gets the answers when the run has no open question. A closed issue refuses it as
//                 in resume: the run fails, its open questions close, and the runner acks the wakeup (WT-704).
//   resumeChat    resume() in poll.ts with a chat-reply wakeup, and ackChat its ack at the start of the turn. A
//                 scoping run on an issue and a dev run read the live issue first, before the change to running and
//                 its 409: closed (isClosed) gives no turn, and the run keeps its status (WT-674). The ack has
//                 delivered false and refused true, and the api decides (refuseChatIds in base.qnt, WT-701): a
//                 later run of the watch that can still read the messages gets them (giveBack). Else the api
//                 withdraws them, so they do not block Mark done. On an open issue, the change to running gets a 409
//                 when the watch is done or another run is active: when the watch is done or the run is not the latest
//                 of its watch (the later check), the runner acks the messages with a plain delivered false, and the
//                 api gives them back (giveBack). Else the wakeups stay pending.
//   markDone      markDone() and doneBlocker() in watches.ts: a message that waits blocks (messageWaits). A waiting scoping run
//                 that holds its open draft, with no publish and no wakeup that waits (draftWaitRun), does not
//                 block, and Mark done ends it done.
//   reopen        POST /watches/:id/reopen: requireNoOpenWatch.
//   overseer      decides a sighting only with a hint, and as the hint says. It answers only a question that
//                 does not need a person (segment 1).
module issue {
  import base.* from "./base"
  import ask_resume as S1 from "./ask_resume"

  val w = S1::w

  action init = S1::w' = emptyWorld

  // The watches of the segment. Each has an issue. Watch 1 is left out: it has no issue, as an ops or a check watch,
  // and the segment has none.
  pure val ISSUE_WATCHES = Set(2, 3, 4)
  // The statuses of an issue that waits for work (WAITING in sightings.ts).
  pure val WAITING = Set(Backlog, InScoping, Todo)
  // DEV_STATUSES and SIGHTING_DEV_STATUSES in packages/contract/src/schemas/runs.ts.
  pure val DEV_STATUSES = Set(Todo, InProgress)
  pure val SIGHTING_DEV_STATUSES = Set(Backlog, InScoping, Todo)
  // SIGHTING_DEV_RUN_STATUSES in packages/runner/src/claim.ts: the live statuses in which the claim takes the dev
  // run of Dev on a sighting.
  pure val SIGHTING_DEV_RUN_STATUSES = SIGHTING_DEV_STATUSES.union(DEV_STATUSES)
  pure def isClosed(s: IssueStatus): bool = s == IssueDone or s == IssueCanceled
  pure val STATUSES = Set(Backlog, InScoping, Todo, InProgress, InReview, IssueDone, IssueCanceled)

  // --- Reads -------------------------------------------------------------------------------------

  def iss(i: int): Issue = w.issues.get(i)
  def issueOf(r: int): int = w.watchIssue.get(runWatch.get(r))
  def isOpen(watch: int): bool = w.watchStarted.get(watch) and not(w.watchDone.get(watch))
  def watchesOf(i: int): Set[int] = WATCHES.filter(watch => w.watchStarted.get(watch) and w.watchIssue.get(watch) == i)
  def openWatchesOf(i: int): Set[int] = watchesOf(i).filter(watch => not(w.watchDone.get(watch)))
  def free(watch: int, r: int): bool = runWatch.get(r) == watch and w.runs.get(r).status == NoRun

  // The open questions of the issue, from any run (questions.issue).
  def openQuestionsOf(i: int): Set[int] =
    QUESTIONS.filter(q => w.questions.get(q).status == Open and issueOf(w.questions.get(q).runId) == i)

  // The latest run of the watch, 0 for none.
  def latestRun(watch: int): int = latestRunOf(w, watch)

  // The wakeups of r that wait for a turn.
  def turnWakeups(r: int): Set[Wakeup] =
    pending(w).filter(k => k.runId == r and k.given == 0 and (k.reason == ChatReply or k.reason == QuestionAnswered))
  def chatBatch(r: int): Set[Wakeup] = pending(w).filter(k => k.runId == r and k.reason == ChatReply and k.given == 0)

  // A chat-reply wakeup of the watch with no ack.
  def chatPending(watch: int): bool = pending(w).exists(k => k.reason == ChatReply and runWatch.get(k.runId) == watch)

  // messageWaits() in messages.ts. While the store has the issue of the watch closed (closedInStore), a message with no
  // wakeup does not count: no run starts a turn on a closed issue, so it would wait for good (WT-898). The message
  // stays (msgWaits), and it counts again when a sync writes the issue open.
  def messageWaits(watch: int): bool =
    (w.msgWaits.get(watch) and not(isClosed(iss(w.watchIssue.get(watch)).cache))) or chatPending(watch)

  // outdated() in drafts.ts.
  def outdated(i: int): bool = or {
    isClosed(iss(i).cache),
    RUNS.exists(r => and {
      issueOf(r) == i,
      runExists(w, r),
      w.runs.get(r).kind == DevRun,
      w.runs.get(r).createdAt > w.runs.get(iss(i).draftRun).createdAt,
    }),
  }
  def draftOpen(i: int): bool = iss(i).draftRun != 0 and not(iss(i).published)

  // --- Writes ------------------------------------------------------------------------------------

  pure def setIssue(x: World, i: int, f: Issue => Issue): World = { ...x, issues: x.issues.setBy(i, f) }

  pure def queue(x: World, r: int, kind: RunKind): World =
    setRun(x, r, _ => { ...noRun, status: Queued, kind: kind, createdAt: x.clock })

  // A watch and its first run. The open sighting of the issue becomes watched.
  pure def startWatch(x: World, watch: int, r: int, i: int, kind: RunKind): World = {
    val y = { ...x, watchStarted: x.watchStarted.set(watch, true), watchIssue: x.watchIssue.set(watch, i) }
    val z = if (i != 0 and x.issues.get(i).sighting == SightingOpen) setIssue(y, i, s => { ...s, sighting: Watched, starts: s.starts + 1 }) else y
    queue(z, r, kind)
  }

  // --- Linear and the sync ------------------------------------------------------------------------

  // A person creates the issue, or moves it to another status at any time.
  action createIssue(i: int, s: IssueStatus): bool = all {
    iss(i).linear == NoIssue,
    WAITING.contains(s),
    S1::w' = setIssue(w, i, x => { ...x, linear: s }).tick(),
  }

  action moveIssue(i: int, s: IssueStatus): bool = all {
    iss(i).linear != NoIssue,
    iss(i).linear != s,
    STATUSES.contains(s),
    S1::w' = setIssue(w, i, x => { ...x, linear: s }).tick(),
  }

  // The sync writes the issue when Linear has a newer version, then sight().
  def sightNew(i: int): bool = WAITING.contains(iss(i).linear) and iss(i).sighting == NoSighting and watchesOf(i).size() == 0
  action sync(i: int): bool = {
    val x = iss(i)
    all {
      x.linear != NoIssue,
      x.linear != x.cache,
      val y = { ...x, cache: x.linear, hint: NoHint }
      val z = if (not(WAITING.contains(x.linear)) and x.sighting == SightingOpen) { ...y, sighting: NoSighting }
        else if (sightNew(i)) { ...y, sighting: SightingOpen, decision: NoSightingAction, decidedBy: Nobody, decidedHint: NoHint, starts: 0 }
        else y
      S1::w' = setIssue(w, i, _ => z).tick(),
    }
  }

  action hint(i: int, h: Hint): bool = all {
    iss(i).sighting == SightingOpen,
    iss(i).hint == NoHint,
    h != NoHint,
    S1::w' = setIssue(w, i, x => { ...x, hint: h }).tick(),
  }

  // --- The user and the overseer ------------------------------------------------------------------

  // The checks of POST /sightings/:id/decision, of startWatch, and the overseer's rule.
  def canDecide(d: Answerer, i: int, a: SightingAction): bool = and {
    iss(i).sighting == SightingOpen,
    a != NoSightingAction,
    a == Dev implies SIGHTING_DEV_STATUSES.contains(iss(i).cache),
    a == Scope implies not(isClosed(iss(i).cache)),
    a != Dismiss implies openWatchesOf(i).size() == 0,
    d == ByUser or (iss(i).hint == HintDev and a == Dev) or (iss(i).hint == HintScoping and a == Scope),
  }
  // Only the dev run of Dev gets fromSighting.
  action decide(d: Answerer, i: int, a: SightingAction, watch: int, r: int): bool = {
    val y = setIssue(w, i, x => { ...x, decision: a, decidedBy: d, decidedHint: x.hint })
    all {
      canDecide(d, i, a),
      if (a == Dismiss) S1::w' = setIssue(y, i, x => { ...x, sighting: Dismissed }).tick()
      else all {
        ISSUE_WATCHES.contains(watch),
        not(w.watchStarted.get(watch)),
        free(watch, r),
        val z = startWatch(y, watch, r, i, if (a == Dev) DevRun else Scoping)
        S1::w' = z.setRun(r, x => { ...x, fromSighting: a == Dev }).tick(),
      },
    }
  }

  // POST /watches with an issue, for example Start dev run on the issue page.
  def canCreateWatch(i: int, kind: RunKind): bool = and {
    Set(Scoping, DevRun).contains(kind),
    kind == DevRun implies DEV_STATUSES.contains(iss(i).cache),
    kind == Scoping implies not(isClosed(iss(i).cache)),
    openWatchesOf(i).size() == 0,
  }
  action createWatch(i: int, kind: RunKind, watch: int, r: int): bool = all {
    canCreateWatch(i, kind),
    ISSUE_WATCHES.contains(watch),
    not(w.watchStarted.get(watch)),
    free(watch, r),
    S1::w' = startWatch(w, watch, r, i, kind).tick(),
  }

  def canStartRun(watch: int, kind: RunKind): bool = and {
    isOpen(watch),
    Set(Scoping, DevRun).contains(kind),
    kind == DevRun implies DEV_STATUSES.contains(iss(w.watchIssue.get(watch)).cache),
    kind == Scoping implies not(isClosed(iss(w.watchIssue.get(watch)).cache)),
    activeRuns(w, watch).size() == 0,
  }
  action startRun(watch: int, r: int, kind: RunKind): bool = all {
    canStartRun(watch, kind),
    free(watch, r),
    S1::w' = queue(w, r, kind).tick(),
  }

  // Scoping complete: the click of the user or the overseer, or autoPublish.
  def canComplete(i: int): bool = and {
    draftOpen(i),
    iss(i).publishing == 0,
    // requireNotStopped: the runner publishes with the run of the draft.
    not(w.runs.get(iss(i).draftRun).stopped),
    not(outdated(i)),
    iss(i).spec,
    openQuestionsOf(i).size() == 0,
  }
  action complete(i: int): bool = all {
    canComplete(i),
    S1::w' = setIssue(w, i, x => { ...x, publishing: x.draftRun }).tick(),
  }

  // draftWaitRun() in watches.ts: the waiting scoping run of the watch that holds its open draft, with no publish
  // and no wakeup that waits. Mark done ends it done.
  def draftWaits(watch: int): Set[int] = runsOf(watch).filter(r => and {
    w.runs.get(r).kind == Scoping,
    w.runs.get(r).status == Waiting,
    issueOf(r) != 0,
    iss(issueOf(r)).draftRun == r,
    draftOpen(issueOf(r)),
    iss(issueOf(r)).publishing != r,
    pending(w).forall(k => k.runId != r),
  })
  // The world with the runs of draftWaits done: the checks of Mark done skip them.
  def endDraftWaits(watch: int): World = draftWaits(watch).fold(w, (x, r) => setRun(x, r, y => { ...y, status: Done }))

  def canMarkDone(watch: int): bool = and {
    isOpen(watch),
    not(doneBlocked(endDraftWaits(watch), watch)),
    not(messageWaits(watch)),
  }
  action markDone(watch: int): bool = {
    val y = endDraftWaits(watch)
    all {
      canMarkDone(watch),
      S1::w' = { ...y, watchDone: y.watchDone.set(watch, true) }.tick(),
    }
  }

  def canReopen(watch: int): bool = and {
    w.watchStarted.get(watch),
    w.watchDone.get(watch),
    w.watchIssue.get(watch) != 0 implies openWatchesOf(w.watchIssue.get(watch)).size() == 0,
  }
  action reopen(watch: int): bool = all {
    canReopen(watch),
    S1::w' = { ...w, watchDone: w.watchDone.set(watch, false) }.tick(),
  }

  // A user message. The latest run with a session gets a chat-reply wakeup, also for the messages that waited. A
  // stopped run gets no wakeup (addWakeup), and the message waits.
  action sendMessage(watch: int): bool = {
    val r = latestRun(watch)
    all {
      isOpen(watch),
      if (r != 0 and w.runs.get(r).session and canWake(w, r))
        S1::w' = { ...w, msgWaits: w.msgWaits.set(watch, false),
          wakeups: w.wakeups.union(Set({ id: w.clock, reason: ChatReply, runId: r, ref: 0, acked: false, delivered: true, given: 0 })) }.tick()
      else S1::w' = { ...w, msgWaits: w.msgWaits.set(watch, true) }.tick(),
    }
  }

  // --- The runner and the agent -------------------------------------------------------------------

  // The claim. A dev run reads the live status of its issue, and a scoping run reads if its issue is closed. The
  // session of the run wakes the messages that wait, when the run is the latest of its watch.
  // fromSighting picks the statuses of the dev run.
  def devStatusesOf(r: int): Set[IssueStatus] = if (w.runs.get(r).fromSighting) SIGHTING_DEV_RUN_STATUSES else DEV_STATUSES
  def devRefused(r: int): bool = w.runs.get(r).kind == DevRun and not(devStatusesOf(r).contains(iss(issueOf(r)).linear))
  def scopingRefused(r: int): bool = w.runs.get(r).kind == Scoping and issueOf(r) != 0 and isClosed(iss(issueOf(r)).linear)
  action claim(r: int): bool = {
    val x = w.runs.get(r)
    val i = issueOf(r)
    val watch = runWatch.get(r)
    all {
      x.status == Queued,
      if (devRefused(r) or scopingRefused(r)) S1::w' = setRun(w, r, y => { ...y, status: Failed }).tick()
      else {
        val y1 = setRun(w, r, y => { ...y, status: Running, inTurn: true, asked: false, session: true, keepWaiting: false })
        val y2 = if (x.kind == DevRun and iss(i).linear != InProgress) setIssue(y1, i, s => { ...s, linear: InProgress }) else y1
        val y3 = if (x.kind == Scoping and i != 0) setIssue(y2, i, s => { ...s, draftRun: r, published: false }) else y2
        val y4 = if (i != 0 and isClosed(iss(i).linear)) { ...y3, startsOnClosed: y3.startsOnClosed.union(Set(r)) } else y3
        val y5 = if (w.msgWaits.get(watch) and latestRun(watch) == r)
          { ...y4, msgWaits: y4.msgWaits.set(watch, false),
            wakeups: y4.wakeups.union(Set({ id: w.clock, reason: ChatReply, runId: r, ref: 0, acked: false, delivered: true, given: 0 })) }
          else y4
        S1::w' = y5.tick()
      },
    }
  }

  action ask(r: int, q: int, needsUser: bool): bool = S1::ask(r, q, needsUser)
  action answer(d: Answerer, q: int): bool = S1::answer(d, q)
  // A resume reads the live issue of a scoping run on an issue and of a dev run before the change to running. Closed
  // refuses the turn. Other kinds do not read it.
  def resumeRefused(r: int): bool = {
    val k = w.runs.get(r).kind
    issueOf(r) != 0 and (k == Scoping or k == DevRun) and isClosed(iss(issueOf(r)).linear)
  }
  // A turn that starts while the issue is closed in Linear.
  def onClosed(x: World, r: int): World = {
    val i = issueOf(r)
    if (i != 0 and isClosed(iss(i).linear)) { ...x, startsOnClosed: x.startsOnClosed.union(Set(r)) } else x
  }

  // The wakeups of a refused resume. Their ack is delivered, but no turn gave them to the agent.
  pure def refuse(x: World, b: Set[Wakeup]): World = { ...x, refusedOnClosed: x.refusedOnClosed.union(b.map(k => k.id)) }

  // The messages of a refused resume (WT-701). The ack has delivered false and refused true, and the api decides under
  // its write lock (refuseChatIds): a later run of the watch that can still read the messages gets them, else the api
  // withdraws them. No run starts on a closed issue, so a message that waits would block Mark done.
  def refuseChat(r: int, b: Set[Wakeup]): World = refuseChatIds(w, r, b.map(k => k.id))


  // The refused resume of r, in one write: the run fails and its open questions close. Then the runner acks b.
  pure def failRefused(x: World, r: int, b: Set[Wakeup]): World =
    { ...x, wakeups: x.wakeups.map(k => if (b.contains(k)) { ...k, acked: true } else k) }
      .refuse(b)
      .setRun(r, y => { ...y, status: Failed })
      .closeQuestions(r)


  // resume() with the answers (segment 1). The turn of an answer is not a chat turn. The read of the issue comes
  // before the change to running, so a refused resume needs no canResume: it fails the run, then acks the answers.
  // The poll starts the restart wakeup of an interrupted run first: resumeCut.
  action resume(r: int): bool = {
    val b = S1::batch(r)
    val x = w.runs.get(r)
    all {
      b.size() > 0,
      not(hasOpenQuestion(w, r)),
      x.status != Running,
      x.status != Interrupted,
      not(x.stopped),
      if (resumeRefused(r))
        S1::w' = failRefused(w, r, b).tick()
      else all {
        S1::canResume(r),
        S1::w' = { ...w, wakeups: w.wakeups.map(k => if (b.contains(k)) { ...k, given: k.given + 1 } else k) }
          .setRun(r, z => { ...z, status: Running, inTurn: true, asked: false, keepWaiting: false })
          .onClosed(r)
          .tick(),
      },
    }
  }
  action ackStart(r: int): bool = S1::ackStart(r)

  // The runner stops in a turn of r, or the turn ends at a usage limit (reason).
  action interrupt(r: int, reason: WakeupReason): bool = all {
    w.runs.get(r).inTurn,
    Set(RunnerRestarted, UsageLimit).contains(reason),
    S1::w' = interruptRun(w, r, reason, 0),
  }

  // The pending restart or usage-limit wakeups of r.
  def cutWakeups(r: int): Set[Wakeup] =
    pending(w).filter(k => k.runId == r and (k.reason == RunnerRestarted or k.reason == UsageLimit))

  // resume() with the restart or usage-limit wakeup of the interrupted run. The turn goes on: it waits again after
  // the turn when the run has an open question, and else it gets the answers that wait. The runner acks the wakeup
  // at the start of the turn. A refused resume fails the run and closes its open questions, then acks the wakeup.
  action resumeCut(r: int): bool = {
    val b = cutWakeups(r)
    val watch = runWatch.get(r)
    val answers = if (hasOpenQuestion(w, r)) Set() else S1::batch(r)
    all {
      b.size() > 0,
      w.runs.get(r).status == Interrupted,
      // The read of the issue comes before the change to running and its 409, as in resume (WT-701).
      if (resumeRefused(r)) S1::w' = failRefused(w, r, b).tick()
      else all {
        not(w.watchDone.get(watch)),
        activeRuns(w, watch).exclude(Set(r)).size() == 0,
        S1::w' = { ...w, wakeups: w.wakeups.map(k =>
            if (b.contains(k)) { ...k, acked: true, given: k.given + 1 } else if (answers.contains(k)) { ...k, given: k.given + 1 } else k) }
          .setRun(r, x => { ...x, status: Running, inTurn: true, asked: hasOpenQuestion(w, r), keepWaiting: false })
          .onClosed(r)
          .tick(),
      },
    }
  }
  // The overseer ends a waiting run, as in segment 1, but not a dev run with no PR (DEV_RUN_DONE_NEEDS_PR). This
  // def is only the clause of the PR: S1::endWaiting checks the status and the open questions.
  def endWaitingHasPr(r: int): bool = w.runs.get(r).kind == DevRun implies w.runs.get(r).prUrl
  action endWaiting(r: int): bool = all { endWaitingHasPr(r), S1::endWaiting(r) }
  // POST /runs/:id/stop (base.qnt, WT-697).
  action stop(r: int): bool = S1::stop(r)

  action saveSpec(r: int): bool = {
    val i = issueOf(r)
    all {
      w.runs.get(r).inTurn,
      i != 0,
      iss(i).draftRun == r,
      draftOpen(i),
      S1::w' = setIssue(w, i, x => { ...x, spec: true }).tick(),
    }
  }

  // The end of a turn. A turn that asked, and a chat turn on a waiting run, wait again. Else the run that holds
  // an open draft waits for the publish, and autoPublish runs.
  def drafting(r: int): bool = {
    val i = issueOf(r)
    w.runs.get(r).kind == Scoping and i != 0 and iss(i).draftRun == r and draftOpen(i) and not(outdated(i))
  }
  action endTurn(r: int, s: RunStatus): bool = {
    val x = w.runs.get(r)
    val i = issueOf(r)
    all {
      x.inTurn,
      // An error fails the turn before the check of the draft (turn() in packages/runner/src/agent-turn.ts), but not after a question.
      if (x.asked or x.keepWaiting) s == Waiting else if (drafting(r)) Set(Waiting, Failed).contains(s) else Set(Done, Failed).contains(s),
      val y = setRun(w, r, z => { ...z, status: s, inTurn: false, asked: false, keepWaiting: false })
      val auto = s == Waiting and not(x.asked) and not(x.keepWaiting) and drafting(r) and turnWakeups(r).size() == 0 and canComplete(i)
      S1::w' = (if (auto) setIssue(y, i, z => { ...z, publishing: r }) else y).tick(),
    }
  }

  // The read of the issue comes before the change to running, so a refused resume needs no done check and no check
  // of the other runs: the run keeps its status, and refuseChat acks the messages. On an open issue, a 409 of the change
  // to running on a done watch, or on a run that is not the latest of its watch, gives the messages back: the ack has
  // delivered false, and the api gives them to the latest run (giveBack).
  def chatConflict(r: int): bool = {
    val watch = runWatch.get(r)
    w.watchDone.get(watch) or activeRuns(w, watch).exclude(Set(r)).size() > 0
  }
  def chatGivenBack(r: int): bool = {
    val watch = runWatch.get(r)
    w.watchDone.get(watch) or latestRun(watch) != r
  }
  action resumeChat(r: int): bool = {
    val b = chatBatch(r)
    val watch = runWatch.get(r)
    val x = w.runs.get(r)
    all {
      b.size() > 0,
      x.status != Running,
      not(x.stopped),
      if (resumeRefused(r)) S1::w' = refuseChat(r, b).tick()
      else if (Set(Waiting, Done, Failed).contains(x.status) and chatConflict(r)) all {
        chatGivenBack(r),
        S1::w' = giveBack({ ...w, wakeups: w.wakeups.map(k => if (b.contains(k)) { ...k, acked: true, delivered: false } else k) }, r).tick(),
      }
      else all {
        Set(Waiting, Done, Failed).contains(x.status),
        not(w.watchDone.get(watch)),
        activeRuns(w, watch).exclude(Set(r)).size() == 0,
        S1::w' = { ...w, wakeups: w.wakeups.map(k => if (b.contains(k)) { ...k, given: k.given + 1 } else k) }
          .setRun(r, z => { ...z, status: Running, inTurn: true, asked: false, keepWaiting: z.status == Waiting })
          .onClosed(r)
          .tick(),
      },
    }
  }

  action ackChat(r: int): bool = {
    val given = pending(w).filter(k => k.runId == r and k.reason == ChatReply and k.given > 0)
    all {
      given.size() > 0,
      S1::w' = { ...w, wakeups: w.wakeups.map(k => if (given.contains(k)) { ...k, acked: true } else k) }.tick(),
    }
  }

  // The publish by the runner, with no turn of the run at the same time.
  def publishStops(i: int): bool = iss(i).draftRun != iss(i).publishing or openQuestionsOf(i).size() > 0
  action publish(i: int): bool = {
    val x = iss(i)
    val r = x.publishing
    all {
      r != 0,
      not(w.runs.get(r).inTurn),
      if (publishStops(i)) S1::w' = setIssue(w, i, z => { ...z, publishing: 0 }).tick()
      else {
        val moves = Set(Backlog, InScoping).contains(x.linear)
        val linear = if (moves) Todo else x.linear
        val y = setIssue(w, i, z => { ...z, publishing: 0, published: true, linear: linear,
          movedWithOpen: z.movedWithOpen or (moves and openQuestionsOf(i).size() > 0),
          devWatch: if (linear == Todo) runWatch.get(r) else 0 })
        S1::w' = setRun(y, r, z => { ...z, status: Done }).tick()
      },
    }
  }

  // The queue of the dev run after a publish that ended the scoping run done (queueDevRuns in packages/runner/src/wakeup-actions.ts). With
  // dev_after_scoping auto, a dev run in the watch of the scoping run, when Linear has the issue in Todo and the
  // api takes the run: the copy has it in DEV_STATUSES, and the watch is open with no active run. Else, and with
  // manual, no run. The code waits for a sync first. The model leaves out the children of an epic.
  action queueDev(i: int, r: int, auto: bool): bool = {
    val watch = iss(i).devWatch
    val y = setIssue(w, i, z => { ...z, devWatch: 0 })
    all {
      watch != 0,
      if (auto and iss(i).linear == Todo and canStartRun(watch, DevRun)) all {
        free(watch, r),
        S1::w' = queue(y, r, DevRun).tick(),
      }
      else S1::w' = y.tick(),
    }
  }

  action step = {
    nondet i = ISSUES.oneOf()
    nondet s = STATUSES.oneOf()
    nondet h = Set(HintDev, HintScoping).oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet a = Set(Scope, Dev, Dismiss).oneOf()
    nondet watch = WATCHES.oneOf()
    nondet r = RUNS.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet kind = Set(Scoping, DevRun).oneOf()
    nondet rs = Set(Waiting, Done, Failed).oneOf()
    nondet needsUser = Bool.oneOf()
    nondet auto = Bool.oneOf()
    nondet cut = Set(RunnerRestarted, UsageLimit).oneOf()
    any {
      createIssue(i, s), moveIssue(i, s), sync(i), hint(i, h),
      decide(d, i, a, watch, r), createWatch(i, kind, watch, r),
      startRun(watch, r, kind), complete(i), markDone(watch), reopen(watch), sendMessage(watch),
      claim(r), ask(r, q, needsUser), answer(d, q), resume(r), ackStart(r), endWaiting(r),
      saveSpec(r), endTurn(r, rs), resumeChat(r), ackChat(r), publish(i), queueDev(i, r, auto), stop(r),
      interrupt(r, cut), resumeCut(r),
    }
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // An issue has at most one watch that is not done.
  val oneOpenWatchPerIssue = ISSUES.forall(i => openWatchesOf(i).size() <= 1)

  // A sighting starts at most one watch.
  val oneStartPerSighting = ISSUES.forall(i => iss(i).starts <= 1)

  // An open sighting is for an issue that waits for work in the store, and that has no watch.
  val openSightingWaits = ISSUES.forall(i => iss(i).sighting == SightingOpen implies (WAITING.contains(iss(i).cache) and watchesOf(i).size() == 0))

  // The publish moves an issue out of Scoping only with no open question (ADR 0003).
  val noMoveWithOpen = ISSUES.forall(i => not(iss(i).movedWithOpen))

  // No dev run starts a turn on an issue that is Done or Canceled in Linear.
  val noDevOnClosed = w.startsOnClosed.forall(r => w.runs.get(r).kind != DevRun)

  // No scoping run starts a turn on an issue that is Done or Canceled in Linear.
  val noScopingOnClosed = w.startsOnClosed.forall(r => w.runs.get(r).kind != Scoping)

  // An answer or a message that the store records as delivered went to a turn, or a resume refused the answer on a
  // closed issue (WT-674). The ack of a refused message is not delivered (WT-701). deliveredMeansGiven of segment 1
  // has no closed issue.
  val deliveredMeansGiven = w.wakeups.forall(k => (k.acked and k.delivered) implies (k.given >= 1 or w.refusedOnClosed.contains(k.id)))

  // The overseer decides a sighting only as Jev's hint says.
  val overseerFollowsHint = ISSUES.forall(i => iss(i).decidedBy == ByOverseer implies or {
    iss(i).decision == Dev and iss(i).decidedHint == HintDev,
    iss(i).decision == Scope and iss(i).decidedHint == HintScoping,
  })

  // A watch with an issue that is done has no chat-reply wakeup that waits for its agent. A message with no wakeup can
  // stay on a done watch: Mark done skips it while the store has the issue closed, and a sync can then write the issue
  // open again (WT-898).
  val doneWatchHasNoMessage = ISSUE_WATCHES.forall(watch => w.watchDone.get(watch) implies not(chatPending(watch)))

  // A message that the stop of its run or a refused resume gave back waits again, until a later message wakes it. A
  // message that the api withdrew at a refused resume (refusedOnClosed) does not wait.
  val givenBackWaits = WATCHES.forall(watch => w.wakeups.forall(k => and {
    k.reason == ChatReply, runWatch.get(k.runId) == watch, k.acked, not(k.delivered), not(w.refusedOnClosed.contains(k.id)),
    not(w.wakeups.exists(j => j.reason == ChatReply and runWatch.get(j.runId) == watch and j.id > k.id)),
  } implies w.msgWaits.get(watch)))

  // Each answer has one wakeup, except an answer to a question of a stopped run, and an answer from watchtower to a
  // question of a run that a refused resume failed (WT-704). Only the stop drops an answer.
  val noLostAnswer = QUESTIONS.forall(q => {
    val question = w.questions.get(q)
    val stopped = w.runs.get(question.runId).stopped
    val closed = question.answeredBy == ByWatchtower
    question.status == Answered implies and {
      S1::answerWakeups(q).size() == 1 or ((stopped or closed) and S1::answerWakeups(q).size() == 0),
      S1::answerWakeups(q).forall(k => (k.acked and not(k.delivered)) implies stopped),
    }
  })

  // A run of an open draft waits with no question, and a run of an out-of-date draft waits for the overseer, so
  // waitingHasReason of segment 1 is not in inv.
  val inv = and {
    baseRules(w),
    S1::openQuestionHasActiveRun,
    noLostAnswer,
    S1::answerGivenOnce,
    deliveredMeansGiven,
    S1::overseerAnswersOnlyClear,
    oneOpenWatchPerIssue,
    oneStartPerSighting,
    openSightingWaits,
    noMoveWithOpen,
    noDevOnClosed,
    noScopingOnClosed,
    overseerFollowsHint,
    doneWatchHasNoMessage,
    givenBackWaits,
  }

  // --- Witnesses ---------------------------------------------------------------------------------

  // A new issue in Scoping becomes a sighting. Jev hints scoping, and the overseer scopes. The run asks, the
  // user answers, the run saves the spec, and the publish at the end of the turn moves the issue to Todo.
  run scopeToTodoTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .expect(iss(1).sighting == SightingOpen)
      .then(hint(1, HintScoping))
      .expect(not(canDecide(ByOverseer, 1, Dev)))
      .then(decide(ByOverseer, 1, Scope, 2, 2))
      .expect(and { iss(1).sighting == Watched, w.runs.get(2).status == Queued })
      .then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(answer(ByUser, 1)).then(resume(2)).then(ackStart(2))
      .then(saveSpec(2)).then(endTurn(2, Waiting))
      .expect(iss(1).publishing == 2)
      .then(publish(1))
      .expect(and { inv, iss(1).linear == Todo, iss(1).published, w.runs.get(2).status == Done })
      .then(sync(1)).then(markDone(2))
      .expect(and { inv, iss(1).cache == Todo, iss(1).sighting == Watched })

  // A scoping run on issue 1 in watch 2 ends done at the publish, with the issue in Todo.
  run devPublished =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decide(ByUser, 1, Scope, 2, 2))
      .then(claim(2)).then(saveSpec(2)).then(endTurn(2, Waiting)).then(publish(1))
      .expect(and { iss(1).linear == Todo, iss(1).devWatch == 2, w.runs.get(2).status == Done })

  // With dev_after_scoping auto, the dev run goes in the watch of the scoping run after a sync.
  run devAfterScopingTest =
    devPublished.then(sync(1)).then(queueDev(1, 6, true))
      .expect(and { inv, w.runs.get(6).status == Queued, w.runs.get(6).kind == DevRun, iss(1).devWatch == 0 })

  // With manual, no run.
  run devAfterScopingManualTest =
    devPublished.then(sync(1)).then(queueDev(1, 6, false))
      .expect(and { inv, w.runs.get(6).status == NoRun, iss(1).devWatch == 0 })

  // The copy does not have the issue in DEV_STATUSES: the api refuses the run, and the queue drops it.
  run devAfterScopingRefusedTest =
    devPublished.then(queueDev(1, 6, true))
      .expect(and { inv, w.runs.get(6).status == NoRun, iss(1).devWatch == 0 })

  // The publish keeps an issue In Progress: no dev run after it.
  run devAfterScopingKeptTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decide(ByUser, 1, Scope, 2, 2))
      .then(claim(2)).then(saveSpec(2)).then(moveIssue(1, InProgress)).then(endTurn(2, Waiting)).then(publish(1))
      .expect(and { inv, iss(1).linear == InProgress, iss(1).published, iss(1).devWatch == 0 })

  // A new issue in Todo goes straight to dev. The claim moves it to In Progress.
  run straightToDevTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(hint(1, HintDev))
      .then(decide(ByOverseer, 1, Dev, 2, 2)).then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Running, w.runs.get(2).kind == DevRun, iss(1).linear == InProgress })

  // The user decides when an issue is ready for dev (ADR 0003): Dev on a sighting also takes an issue in Scoping. The
  // dev run has fromSighting, and the claim moves the issue to In Progress.
  run devInScopingTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .expect(and { canDecide(ByUser, 1, Dev), canDecide(ByUser, 1, Scope) })
      .then(decide(ByUser, 1, Dev, 2, 2))
      .expect(and { w.runs.get(2).kind == DevRun, w.runs.get(2).fromSighting })
      .then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Running, iss(1).linear == InProgress })

  // Dev on a sighting also takes an issue in Backlog (ADR 0003). The dev run has fromSighting, and the claim moves
  // the issue to In Progress.
  run devFromBacklogSightingTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .expect(canDecide(ByUser, 1, Dev))
      .then(decide(ByUser, 1, Dev, 2, 2))
      .expect(and { w.runs.get(2).kind == DevRun, w.runs.get(2).fromSighting })
      .then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Running, iss(1).linear == InProgress })

  // A dev run that is not from a sighting needs DEV_STATUSES. The api refuses it while the store has the issue in
  // Backlog. When Linear has the issue in Backlog at the claim, the claim fails the run.
  run devNotFromSightingOnBacklogTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .expect(not(canCreateWatch(1, DevRun)))
      .then(moveIssue(1, Todo)).then(sync(1)).then(createWatch(1, DevRun, 2, 2))
      .expect(not(w.runs.get(2).fromSighting))
      .then(moveIssue(1, Backlog)).then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Failed, iss(1).linear == Backlog })

  // The user cancels the issue after the sync of Todo. The dev decision passes on the store, and the claim
  // reads Linear and fails the run with no turn.
  run devOnCanceledFailsTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(moveIssue(1, IssueCanceled))
      .then(decide(ByUser, 1, Dev, 2, 2)).then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Failed, w.startsOnClosed == Set() })

  // A dismiss changes only the sighting. A dismissed issue gets no new sighting.
  run dismissTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .then(decide(ByUser, 1, Dismiss, 0, 0))
      .then(moveIssue(1, InScoping)).then(sync(1))
      .expect(and { inv, iss(1).sighting == Dismissed, iss(1).linear == InScoping, watchesOf(1).size() == 0 })

  // An issue that leaves the waiting statuses loses its open sighting. Back in Backlog, it gets a new one.
  run sightingGoesTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1)).then(hint(1, HintScoping))
      .then(moveIssue(1, InProgress)).then(sync(1))
      .expect(iss(1).sighting == NoSighting)
      .then(moveIssue(1, Backlog)).then(sync(1))
      .expect(and { inv, iss(1).sighting == SightingOpen, iss(1).hint == NoHint })

  // A watch on an issue keeps the second watch out. After Mark done, a new watch can start, and the reopen of the
  // first watch is refused.
  run oneOpenWatchTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .then(createWatch(1, Scoping, 2, 2))
      .expect(and { iss(1).sighting == Watched, not(canCreateWatch(1, Scoping)) })
      .then(claim(2)).then(endTurn(2, Waiting)).then(endWaiting(2)).then(markDone(2))
      .then(createWatch(1, Scoping, 3, 3))
      .expect(and { inv, not(canReopen(2)), openWatchesOf(1) == Set(3) })

  // A sighting starts one watch. After the watch is done, the sighting takes no second decision.
  run oneStartTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2))
      .then(claim(2)).then(endTurn(2, Waiting)).then(endWaiting(2)).then(markDone(2))
      .expect(and { inv, not(canDecide(ByUser, 1, Scope)), iss(1).starts == 1 })

  // A wakeup of the waiting run of the draft keeps the run active, and blocks Mark done.
  run markDoneDraftWakeupTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2))
      .then(claim(2)).then(endTurn(2, Waiting)).then(sendMessage(2))
      .expect(and { draftWaits(2) == Set(), not(canMarkDone(2)) })

  // A turn with an error fails a run that holds a draft, and the draft stays open. Scoping complete still
  // publishes, and the publish ends the failed run done.
  run failedDraftPublishesTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2)).then(endTurn(2, Failed))
      .expect(and { w.runs.get(2).status == Failed, draftOpen(1), canComplete(1) })
      .then(complete(1)).then(publish(1))
      .expect(and { inv, w.runs.get(2).status == Done, iss(1).published })

  // While a publish of the draft waits for the runner, the stop of the waiting run of the draft is refused (canStop
  // in base.qnt).
  run stopWhilePublishTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2)).then(endTurn(2, Waiting))
      .expect(and { iss(1).publishing == 2, w.runs.get(2).status == Waiting, not(canStop(w, 2)) })

  // A scoping run with no spec waits for the publish of its draft, and Scoping complete is refused. Mark done ends
  // the run done, and the draft stays open. The overseer can also close the issue in Linear and end the run first.
  run noSpecWaitsTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(endTurn(2, Waiting))
      .expect(and { w.runs.get(2).status == Waiting, not(canComplete(1)), iss(1).publishing == 0, draftWaits(2) == Set(2) })
      .then(markDone(2))
      .expect(and { inv, w.runs.get(2).status == Done, w.watchDone.get(2), draftOpen(1) })
  run noSpecEndWaitingTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(endTurn(2, Waiting))
      .then(moveIssue(1, IssueCanceled)).then(endWaiting(2)).then(markDone(2))
      .expect(and { inv, w.watchDone.get(2), iss(1).linear == IssueCanceled })

  // A closed issue in the store makes the draft out of date: the next turn ends the run done. The user opens the issue
  // again in Linear before the next sync, so the resume reads an open issue and starts the turn.
  run outdatedDraftTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(moveIssue(1, IssueCanceled)).then(sync(1)).then(moveIssue(1, InScoping))
      .expect(not(canComplete(1)))
      .then(answer(ByUser, 1)).then(resume(2)).then(ackStart(2)).then(endTurn(2, Done))
      .expect(and { inv, w.runs.get(2).status == Done, not(iss(1).published) })

  // An open question stops Scoping complete.
  run completeNeedsNoQuestionTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .expect(and { not(canComplete(1)), iss(1).publishing == 0 })

  // A user message after Scoping complete resumes the run before the publish, and the turn asks. The publish
  // then stops on the open question, and the issue stays in Scoping.
  run questionAfterCompleteTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2))
      .then(sendMessage(2)).then(endTurn(2, Waiting))
      // A message waits for a turn, so autoPublish does not publish. The user clicks Scoping complete.
      .expect(iss(1).publishing == 0)
      .then(complete(1)).then(resumeChat(2)).then(ackChat(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(publish(1))
      .expect(and { inv, iss(1).linear == InScoping, not(iss(1).published), iss(1).publishing == 0 })
      .then(answer(ByUser, 1)).then(resume(2)).then(ackStart(2)).then(endTurn(2, Waiting)).then(publish(1))
      .expect(and { inv, iss(1).linear == Todo, iss(1).published })

  // A message that waits keeps the watch open until its turn.
  run messageBlocksDoneTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2))
      // The run has no session yet: the message waits for it.
      .then(sendMessage(2))
      .expect(and { w.msgWaits.get(2), pending(w).size() == 0 })
      .then(claim(2))
      .expect(and { not(w.msgWaits.get(2)), pending(w).size() == 1 })
      .then(endTurn(2, Waiting)).then(endWaiting(2))
      .expect(not(canMarkDone(2)))
      .then(resumeChat(2)).then(ackChat(2)).then(endTurn(2, Waiting)).then(endWaiting(2))
      .expect(and { inv, canMarkDone(2) })

  // The stop of a run that has a chat-reply wakeup gives the message back (giveBackMessage). The run is the latest of
  // its watch, so the message waits, and Mark done stays blocked.
  run stopMessageWaitsTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2))
      .then(claim(2)).then(endTurn(2, Waiting)).then(sendMessage(2))
      .expect(pending(w).size() == 1)
      .then(stop(2))
      .expect(and { inv, givenBackWaits, w.msgWaits.get(2), not(canMarkDone(2)) })

  // The user cancels the issue in Linear, and the sync did not run yet. The scope decision passes on the store, and
  // the claim reads Linear and fails the scoping run with no turn (WT-592).
  run scopingOnClosedTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(moveIssue(1, IssueCanceled))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2))
      .expect(and { inv, w.runs.get(2).status == Failed, not(w.runs.get(2).inTurn), w.startsOnClosed == Set() })

  // The user cancels the issue while the scoping run waits for an answer. The resume of the answer reads Linear,
  // fails the run with no turn and acks the answer (WT-674).
  run scopingResumeOnClosedTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(moveIssue(1, IssueCanceled)).then(answer(ByUser, 1)).then(resume(2))
      .expect(and {
        inv, w.runs.get(2).status == Failed, not(w.runs.get(2).inTurn), iss(1).publishing == 0,
        S1::answerWakeups(1).forall(k => k.acked and k.given == 0), w.startsOnClosed == Set(),
      })

  // The user closes the issue while the scoping run waits for the publish. A message gets no turn, and the run keeps
  // its status (WT-674). The run is the latest of its watch, so the api withdraws the message: it does not wait, and
  // Mark done can run (WT-701).
  run scopingChatOnClosedTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(endTurn(2, Waiting))
      .then(moveIssue(1, IssueDone)).then(sendMessage(2)).then(resumeChat(2))
      .expect(and {
        inv, w.runs.get(2).status == Waiting, not(w.runs.get(2).inTurn), not(messageWaits(2)), canMarkDone(2),
        w.wakeups.forall(k => k.acked and not(k.delivered) and k.given == 0 and w.refusedOnClosed.contains(k.id)),
        w.startsOnClosed == Set(),
      })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // The same for a dev run: an answer on a closed issue fails the run, and a message leaves the run as it is (WT-674).
  run devResumeOnClosedTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2))
      .then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(moveIssue(1, IssueDone)).then(answer(ByUser, 1)).then(resume(2))
      .expect(and { inv, w.runs.get(2).status == Failed, not(w.runs.get(2).inTurn), w.startsOnClosed == Set() })
  run devChatOnClosedTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2))
      .then(claim(2)).then(endTurn(2, Done))
      .then(moveIssue(1, IssueCanceled)).then(sendMessage(2)).then(resumeChat(2))
      .expect(and {
        inv, w.runs.get(2).status == Done, not(w.runs.get(2).inTurn), not(messageWaits(2)), canMarkDone(2),
        w.wakeups.forall(k => k.acked and not(k.delivered) and w.refusedOnClosed.contains(k.id)), w.startsOnClosed == Set(),
      })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // A message to the scoping run waits for its resume, and the dev run after the publish starts. The user then closes
  // the issue. The resume reads the issue before the change to running and its 409 (another run is active), and
  // refuses the message. The dev run is the latest run of the watch, and it can read the message: the api gives the
  // message back to the dev run (WT-701). The resume of the dev run after its turn refuses the message again. That run
  // is the latest, so the api withdraws the message, and Mark done can run.
  run chatOnClosedLaterRunTest =
    devPublished
      .then(sendMessage(2)).then(sync(1)).then(queueDev(1, 6, true)).then(claim(6))
      .then(moveIssue(1, IssueDone)).then(resumeChat(2))
      .expect(and {
        inv, w.runs.get(2).status == Done, w.runs.get(6).status == Running,
        w.wakeups.exists(k => k.runId == 2 and k.acked and not(k.delivered)), w.wakeups.forall(k => k.runId == 2 implies not(w.refusedOnClosed.contains(k.id))),
        chatBatch(6).size() == 1, not(w.msgWaits.get(2)), messageWaits(2), not(canMarkDone(2)),
      })
      .then(endTurn(6, Done)).then(resumeChat(6))
      .expect(and { inv, w.runs.get(6).status == Done, not(messageWaits(2)), canMarkDone(2) })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // A message to the scoping run waits for its resume, and the sync queues the dev run after the publish. The user then
  // closes the issue, and the claim of the dev run fails with no session. The resume of the scoping run refuses the
  // message. The dev run is the latest run of the watch, but it cannot read the message, so the api withdraws the
  // message: it does not wait for good, and Mark done can run (WT-898).
  run chatOnClosedFailedLaterRunTest =
    devPublished
      .then(sendMessage(2)).then(sync(1)).then(queueDev(1, 6, true))
      .then(moveIssue(1, IssueDone)).then(claim(6))
      .expect(and { inv, w.runs.get(6).status == Failed, not(w.runs.get(6).session) })
      .then(resumeChat(2))
      .expect(and {
        inv, w.runs.get(2).status == Done, latestRun(2) == 6,
        w.wakeups.forall(k => k.runId == 2 implies (k.acked and not(k.delivered) and w.refusedOnClosed.contains(k.id))),
        not(w.msgWaits.get(2)), not(messageWaits(2)), canMarkDone(2),
      })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // WT-898 path 1: the user closes the issue, the resume of the scoping run refuses the message, and the message goes
  // back to the queued dev run, whose claim then fails with no session. Mark done stays blocked until the sync of the
  // closed issue, and the message stays.
  run givenBackFailedClaimTest =
    devPublished
      .then(sendMessage(2)).then(sync(1)).then(queueDev(1, 6, true))
      .then(moveIssue(1, IssueDone)).then(resumeChat(2))
      .expect(and { inv, w.runs.get(6).status == Queued, w.msgWaits.get(2), messageWaits(2) })
      .then(claim(6))
      .expect(and { inv, w.runs.get(6).status == Failed, not(w.runs.get(6).session), w.msgWaits.get(2), not(canMarkDone(2)) })
      .then(sync(1))
      .expect(and { inv, w.msgWaits.get(2), not(messageWaits(2)), canMarkDone(2) })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2), w.msgWaits.get(2) })

  // WT-898 path 2. The issue is open at the resume of the scoping run, and the dev run is queued: the change to running
  // gets a 409, the scoping run is not the latest of its watch, and the runner gives the message back with a plain
  // delivered false. The claim of the dev run then fails on the closed issue with no session.
  run conflictGivenBackFailedClaimTest =
    devPublished
      .then(sendMessage(2)).then(sync(1)).then(queueDev(1, 6, true)).then(resumeChat(2))
      .expect(and {
        inv, w.runs.get(6).status == Queued, w.msgWaits.get(2), messageWaits(2),
        w.wakeups.forall(k => k.runId == 2 implies (k.acked and not(k.delivered) and not(w.refusedOnClosed.contains(k.id)))),
      })
      .then(moveIssue(1, IssueDone)).then(claim(6))
      .expect(and { inv, w.runs.get(6).status == Failed, not(w.runs.get(6).session), not(canMarkDone(2)) })
      .then(sync(1))
      .expect(and { inv, not(messageWaits(2)), canMarkDone(2) })

  // WT-898 path 3. The claim of the dev run fails on the closed issue, then the user sends a message: the latest run has
  // no session, so the message waits for no run. With no sync, the store has the issue open, and Mark done stays
  // blocked.
  run messageAfterFailedClaimNoSyncTest =
    devPublished
      .then(sync(1)).then(queueDev(1, 6, true)).then(moveIssue(1, IssueDone)).then(claim(6))
      .then(sendMessage(2))
      .expect(and { inv, w.runs.get(6).status == Failed, w.msgWaits.get(2), pending(w) == Set(), not(canMarkDone(2)) })
  run messageAfterFailedClaimTest =
    messageAfterFailedClaimNoSyncTest.then(sync(1))
      .expect(and { inv, not(messageWaits(2)), canMarkDone(2) })

  // A message that Mark done skipped on a closed issue waits again when a sync writes the issue open: the done watch
  // has it, and a reopen of the watch is blocked by it at Mark done.
  run reopenedIssueMessageWaitsTest =
    devPublished
      .then(sync(1)).then(queueDev(1, 6, true)).then(moveIssue(1, IssueDone)).then(claim(6))
      .then(sendMessage(2)).then(sync(1)).then(markDone(2))
      .then(moveIssue(1, Todo)).then(sync(1))
      .expect(and { inv, w.watchDone.get(2), messageWaits(2) })
      .then(reopen(2))
      .expect(and { inv, not(canMarkDone(2)) })

  // The store has the issue as Done: POST /watches and Start run refuse a scoping run on it (WT-592).
  run scopingOnClosedStoreTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(endTurn(2, Waiting)).then(endWaiting(2)).then(markDone(2))
      .then(moveIssue(1, IssueDone)).then(sync(1))
      .expect(and { inv, not(canCreateWatch(1, Scoping)) })
      .then(reopen(2))
      .expect(and { inv, not(canStartRun(2, Scoping)) })

  // The runner stops in the turn of a scoping run that asked, and the user closes the issue. The resume of the restart
  // wakeup reads Linear and fails the run. The same write answers the open question from watchtower, with no wakeup,
  // so Mark done passes (WT-704).
  run scopingRestartOnClosedTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(ask(2, 1, false)).then(interrupt(2, RunnerRestarted))
      .expect(and { inv, w.runs.get(2).status == Interrupted, w.questions.get(1).status == Open, not(canMarkDone(2)) })
      .then(moveIssue(1, IssueCanceled)).then(resumeCut(2))
      .expect(and {
        inv, S1::openQuestionHasActiveRun, w.runs.get(2).status == Failed, not(w.runs.get(2).inTurn),
        w.questions.get(1).status == Answered, w.questions.get(1).answeredBy == ByWatchtower,
        S1::answerWakeups(1) == Set(), pending(w) == Set(), w.startsOnClosed == Set(), canMarkDone(2),
      })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // On an open issue, the resume of the restart wakeup goes on with the turn, and the run waits for the answer again.
  run scopingRestartOnOpenTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(ask(2, 1, false)).then(interrupt(2, UsageLimit))
      .then(resumeCut(2)).then(endTurn(2, Waiting))
      .expect(and { inv, w.runs.get(2).status == Waiting, w.questions.get(1).status == Open, pending(w) == Set() })

  // The runner stops in each turn of a scoping run that asked. The interrupt after LIMIT restarts in a row fails the
  // run, and the same write answers the open question from watchtower, with no wakeup, so Mark done passes (WT-897).
  run interruptLimitClosesQuestionTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(ask(2, 1, false))
      .then(interrupt(2, RunnerRestarted)).then(resumeCut(2))
      .then(interrupt(2, RunnerRestarted)).then(resumeCut(2))
      .then(interrupt(2, RunnerRestarted)).then(resumeCut(2))
      .expect(and { inv, restartsInARow(w, 2) == LIMIT, w.runs.get(2).inTurn, w.questions.get(1).status == Open })
      .then(interrupt(2, RunnerRestarted))
      .expect(and {
        inv, S1::openQuestionHasActiveRun, w.runs.get(2).status == Failed, not(w.runs.get(2).inTurn),
        w.questions.get(1).status == Answered, w.questions.get(1).answeredBy == ByWatchtower,
        S1::answerWakeups(1) == Set(), pending(w) == Set(), canMarkDone(2),
      })
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // The user stops the scoping run that holds the draft: Scoping complete is refused (requireNotStopped).
  run stopDraftTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .then(decide(ByUser, 1, Scope, 2, 2)).then(claim(2)).then(saveSpec(2))
      .then(stop(2))
      .expect(and { inv, w.runs.get(2).stopped, draftOpen(1), iss(1).spec, not(canComplete(1)) })

  // The overseer cannot end a waiting dev run with no PR: the api refuses the done (DEV_RUN_DONE_NEEDS_PR). It stops the
  // run.
  run overseerCannotEndDevRunTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decide(ByUser, 1, Dev, 2, 2))
      .then(claim(2)).then(ask(2, 1, false)).then(endTurn(2, Waiting))
      .then(answer(ByUser, 1))
      .expect(and {
        inv, w.runs.get(2).kind == DevRun, w.runs.get(2).status == Waiting, not(w.runs.get(2).prUrl),
        not(hasOpenQuestion(w, 2)), not(endWaitingHasPr(2)),
      })
      .then(stop(2))
      .expect(and { inv, w.runs.get(2).stopped, w.runs.get(2).status == Failed })
}
