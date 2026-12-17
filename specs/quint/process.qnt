// The composition: the whole process in one state machine (WT-42).
//
// Models: the actions of the six segments on one world, with all the actors. The user and a person in Linear and
// GitHub, the overseer, Jev, the agent of each run, two runners, and the supervisor of the ops runs. One issue can
// go the whole way: the sighting, the decision, the scoping run with its questions, the draft and the publish to
// Todo, the dev run that the publish queues, open_pr and In Review, the handoff, the merge, and the merge check that
// ends the watch. Each turn runs in a process of segment 2, so a crash, a stop, the lease and the heartbeat check
// cut the turns of each kind of run. The extractions of a watch block Mark done and the end of the watch, and a Fix
// here resumes the latest run of the watch.
// Leaves out: of segment 2, the lost link (partitionStep): a crash and a stop cut the turns here. Of segment 3, the
// limit of the merge runs and the findings of a review round: a handoff turn opens and closes a round. main moves at
// most twice. The push of a merge run comes at its done end, and each send of the replies of an answer run pushes.
// Of segment 4, the blockers, the hold and the stack: no issue of the model has a blocker. Edits: commit gives the
// branch a commit with no changes left. The push gate.
// Of segment 5, Scope and Dev of an extraction, the auto actions of Jev, the unfix of the user, and a filing that
// fails: the runner files an extraction in one step. The merge check unfixes as unfixMerged does. agentFixed is one
// step for the GitHub read of fix_extraction and its api call, as in extractions.qnt. Of segment 6, the publish steps one by one.
// Of ADR 0028, the dev run that ends done with a document of its issue and no PR, and moves the issue to In Review:
// the model fails each dev run that ends with no PR.
// A person moves an issue in Linear only to Done or Canceled: another move by a person can break each rule of the
// issue status, so the model checks the moves of the process. GitHub moves the issue to Done at the merge.
// Maps to the code: each action names the action of the segment that it composes. The checks that cross segments are
// the claim (work() in packages/runner/src/claim.ts: the live status for a scoping and a dev run, watchPr in
// agent-turn.ts for a handoff, merge or answer run), the resume (resume() in poll.ts: the live issue of a scoping and a
// dev run, the change to running with requireNoActiveRun), insertRun (packages/api/src/store/runs.ts), and Mark done
// (doneBlocker in packages/api/src/store/watches.ts).
module process {
  import base.* from "./base"

  var w: World

  // --- Ids ---------------------------------------------------------------------------------------

  // Watches 2 and 3 take an issue. Watch 4 is the watch of the ops run 4 of the supervisor. Watch 1 does not start: a
  // chat is no watch (ADR 0038).
  pure val ISSUE_WATCHES = Set(2, 3)
  pure val OPS_WATCH = 4
  pure val OPS_RUN = 4
  // The kinds that a person starts in a watch.
  pure val USER_KINDS = Set(Scoping, DevRun, Answer)
  // WAITING in sightings.ts, DEV_STATUSES and SIGHTING_DEV_STATUSES in packages/contract/src/schemas/runs.ts.
  pure val WAITING = Set(Backlog, InScoping, Todo)
  pure val DEV_STATUSES = Set(Todo, InProgress)
  pure val SIGHTING_DEV_STATUSES = Set(Backlog, InScoping, Todo)
  // SIGHTING_DEV_RUN_STATUSES in packages/runner/src/claim.ts: the live statuses in which the claim takes the dev
  // run of Dev on a sighting.
  pure val SIGHTING_DEV_RUN_STATUSES = SIGHTING_DEV_STATUSES.union(DEV_STATUSES)
  pure val CLOSED = Set(IssueDone, IssueCanceled)
  pure def isClosed(s: IssueStatus): bool = CLOSED.contains(s)
  // main moves at most twice.
  pure val MAX_SHA = 3
  pure val EXT_DECISIONS = Set(FileAction, DropAction, FixAction)

  // Runner 1 holds the lease, and the supervisor is up. Runner 2 starts later.
  pure val upProc: Proc = { up: true, linked: true, turns: Set(), delivered: Set() }
  action init = w' = { ...emptyWorld, procs: emptyWorld.procs.set(1, upProc).set(SUPERVISOR, upProc), leaseHolder: 1 }

  // --- Reads -------------------------------------------------------------------------------------

  def at(r: int): Run = w.runs.get(r)
  def iss(i: int): Issue = w.issues.get(i)
  def proc(p: int): Proc = w.procs.get(p)
  def pr(watch: int): Pr = w.prs.get(watch)
  def ext(e: int): Extraction = w.extractions.get(e)

  pure def issueIn(x: World, r: int): int = x.watchIssue.get(runWatch.get(r))
  def issueOf(r: int): int = issueIn(w, r)
  def isOpen(watch: int): bool = w.watchStarted.get(watch) and not(w.watchDone.get(watch))
  def watchesOf(i: int): Set[int] = WATCHES.filter(x => w.watchStarted.get(x) and w.watchIssue.get(x) == i)
  def openWatchesOf(i: int): Set[int] = watchesOf(i).filter(x => not(w.watchDone.get(x)))
  def free(watch: int, r: int): bool = runWatch.get(r) == watch and at(r).status == NoRun

  // The active runs of an issue (runs_active_issue_unique).
  pure def activeOfIssue(x: World, i: int): Set[int] =
    if (i == 0) Set() else RUNS.filter(r => issueIn(x, r) == i and isActive(x.runs.get(r).status))

  // The open questions of the issue, from any run (questions.issue).
  def openQuestionsOf(i: int): Set[int] = QUESTIONS.filter(q => w.questions.get(q).status == Open and issueOf(w.questions.get(q).runId) == i)

  // The latest run of the watch, 0 for none.
  def latestRun(watch: int): int = latestRunOf(w, watch)

  // --- Reads of the processes (segment 2) --------------------------------------------------------

  def reaches(p: int): bool = proc(p).up and proc(p).linked
  def works(p: int): bool = reaches(p) and (p == SUPERVISOR or w.leaseHolder == p)
  def mine(p: int, r: int): bool = (p == SUPERVISOR) == (at(r).kind == Ops)
  def held(p: int): bool = p != SUPERVISOR and w.usagePause
  def liveTurn(r: int): bool = PROCS.exists(p => reaches(p) and proc(p).turns.contains(r))
  def current(p: int, r: int): bool = at(r).inTurn and at(r).turnBy == p and proc(p).turns.contains(r)

  // --- Reads of the draft (segment 6) ------------------------------------------------------------

  def draftOpen(i: int): bool = iss(i).draftRun != 0 and not(iss(i).published)
  def outdated(i: int): bool = or {
    isClosed(iss(i).cache),
    RUNS.exists(r => and {
      issueOf(r) == i, runExists(w, r), at(r).kind == DevRun, at(r).createdAt > at(iss(i).draftRun).createdAt,
    }),
  }
  def drafting(r: int): bool = {
    val i = issueOf(r)
    at(r).kind == Scoping and i != 0 and iss(i).draftRun == r and draftOpen(i) and not(outdated(i))
  }
  def turnWakeups(r: int): Set[Wakeup] =
    pending(w).filter(k => k.runId == r and k.given == 0 and (k.reason == ChatReply or k.reason == QuestionAnswered))
  // requireNotStopped: the runner publishes with the run of the draft, and a stopped run gets no wakeup.
  def canComplete(i: int): bool = and {
    draftOpen(i), iss(i).publishing == 0, not(at(iss(i).draftRun).stopped), not(outdated(i)), iss(i).spec, openQuestionsOf(i).size() == 0,
  }

  // --- Reads of the PR (segment 3) ---------------------------------------------------------------

  def quiet(watch: int): bool = activeRuns(w, watch).size() == 0 and not(w.watchDone.get(watch))
  def handoffCounted(watch: int): bool = runsOf(watch).exists(r =>
    at(r).kind == Handoff and at(r).status != NoRun and at(r).status != Failed and at(r).updatedAt >= pr(watch).id)
  // After a merge run (WT-715): a handoff run of the PR that is still to come, or that ended done after each merge run
  // of the PR that ended done. A done handoff run before the merge run reviewed an older head, and a failed one does
  // not count.
  def handoffAfterMerge(watch: int): bool = runsOf(watch).exists(r => and {
    at(r).kind == Handoff, at(r).updatedAt >= pr(watch).id,
    isActive(at(r).status) or (at(r).status == Done and runsOf(watch).forall(m =>
      (at(m).kind == Merge and at(m).status == Done and at(m).forPr == pr(watch).id) implies at(m).createdAt < at(r).createdAt)),
  })
  // The last dev run of the watch ended done with a PR.
  def devDoneFor(watch: int): bool = runsOf(watch).exists(r => and {
    at(r).kind == DevRun, at(r).status == Done, at(r).prUrl,
    runsOf(watch).forall(q => (at(q).kind == DevRun and runExists(w, q)) implies at(q).createdAt <= at(r).createdAt),
  })
  def handoffDoneFor(watch: int): bool =
    runsOf(watch).exists(r => at(r).kind == Handoff and at(r).status == Done and at(r).forPr == pr(watch).id)
  // The newest round of the PR is closed, and it covers the head (newestRound and mergeVerdict in
  // packages/runner/src/merge-check.ts and packages/contract/src/merge.ts).
  def roundAtHead(watch: int): bool = pr(watch).roundBy != 0 and pr(watch).roundClosed and pr(watch).coversAt == pr(watch).pushedAt
  // The reviewer run of the newest round ended done, with no hand back (reviewerRun in merge-check.ts and the reviewer
  // row of mergeVerdict). A run that closed its round and then failed, also by a stop, holds the PR.
  def reviewerDone(watch: int): bool = {
    val r = pr(watch).roundBy
    if (r == 0) false else at(r).status == Done and not(at(r).handedBack)
  }
  // The questions of the watch that wait: open, of a run that is not stopped, in a watch that is not done (openQuestions
  // of packages/api/src/routes/in-progress.ts). The done half mirrors questionWaits of the api, and no state of the model
  // reaches it: doneBlocked keeps a watch with an open question of a run that is not stopped from done, and the model has
  // no reopenForRun that leaves the watch done. canMerge also needs quiet(watch), which needs a watch that is not done.
  def watchAsks(watch: int): bool =
    not(w.watchDone.get(watch)) and runsOf(watch).exists(r => hasOpenQuestion(w, r) and not(at(r).stopped))
  // queueHandoff in queue-handoff.ts: a merged PR, a counted handoff run, after a merge run the checks of the dev run
  // and of the open PR, and an issue in Scoping (a hand back left it there). After a merge run, only the handoff runs
  // of handoffAfterMerge count. The model leaves out the hand back of a handoff run (ADR 0039).
  def handoffSkipped(watch: int): bool = or {
    pr(watch).mergedSeen,
    if (pr(watch).dueByMerge)
      handoffAfterMerge(watch) or not(devDoneFor(watch)) or pr(watch).status != PrOpen
    else handoffCounted(watch),
    w.watchIssue.get(watch) != 0 and iss(w.watchIssue.get(watch)).linear == InScoping,
  }

  // --- Reads of the extractions (segment 5) ------------------------------------------------------

  pure def worktreeIn(x: World, r: int): bool =
    r != 0 and Set(DevRun, Handoff, Merge).contains(x.runs.get(r).kind) and not(Set(NoRun, Queued).contains(x.runs.get(r).status))
  def unfiledOf(watch: int): Set[int] = EXTRACTIONS.filter(e => ext(e).watch == watch and ext(e).status == Unfiled)
  def isUnfiled(e: int): bool = ext(e).status == Unfiled and not(ext(e).fileWakeup)
  def fixHereOk(e: int): bool = {
    val watch = ext(e).watch
    and { not(w.watchDone.get(watch)), not(pr(watch).mergedSeen), worktreeIn(w, latestRun(watch)) }
  }
  def overseerChoice(e: int): ExtractionAction = {
    val x = ext(e)
    if (not(x.hinted)) NoAction
    else if (x.small and fixHereOk(e)) FixAction
    else if (x.hint == FixAction and not(fixHereOk(e))) NoAction
    else if (EXT_DECISIONS.contains(x.hint)) x.hint
    else NoAction
  }

  // --- Reads of Mark done ------------------------------------------------------------------------

  pure def messageWaitsIn(x: World, watch: int): bool =
    x.msgWaits.get(watch) or pending(x).exists(k => k.reason == ChatReply and runWatch.get(k.runId) == watch)
  def messageWaits(watch: int): bool = messageWaitsIn(w, watch)
  // draftWaitRun: the waiting scoping run that holds its open draft, with no publish and no wakeup. Mark done ends it.
  def draftWaits(watch: int): Set[int] = runsOf(watch).filter(r => and {
    at(r).kind == Scoping, at(r).status == Waiting, issueOf(r) != 0, iss(issueOf(r)).draftRun == r,
    draftOpen(issueOf(r)), iss(issueOf(r)).publishing != r, pending(w).forall(k => k.runId != r),
  })
  def endDraftWaits(watch: int): World = draftWaits(watch).fold(w, (x, r) => setRun(x, r, y => { ...y, status: Done }))
  // The checks of doneBlocker before the unfiled check.
  def otherBlock(watch: int): bool = doneBlocked(endDraftWaits(watch), watch) or messageWaits(watch)
  // otherBlock after a write that changes only the extractions and the wakeups: the merge check reads it after the
  // unfix.
  def otherBlockIn(x: World, watch: int): bool = doneBlocked(endDraftWaits(watch), watch) or messageWaitsIn(x, watch)
  def canMarkDone(watch: int): bool = isOpen(watch) and not(otherBlock(watch)) and unfiledOf(watch).size() == 0

  // --- Writes ------------------------------------------------------------------------------------

  pure def setIssue(x: World, i: int, f: Issue => Issue): World = { ...x, issues: x.issues.setBy(i, f) }
  pure def setLinear(x: World, i: int, s: IssueStatus): World = setIssue(x, i, y => { ...y, linear: s })
  pure def setProc(x: World, p: int, f: Proc => Proc): World = { ...x, procs: x.procs.setBy(p, f) }
  pure def setPr(x: World, watch: int, f: Pr => Pr): World = { ...x, prs: x.prs.setBy(watch, f) }
  pure def setExt(x: World, e: int, f: Extraction => Extraction): World = { ...x, extractions: x.extractions.setBy(e, f) }
  pure def ackIds(x: World, ids: Set[int]): World = { ...x, wakeups: x.wakeups.map(k => if (ids.contains(k.id)) { ...k, acked: true } else k) }
  pure def wakeupOf(x: World, r: int, reason: WakeupReason, ref: int): Wakeup =
    { id: x.clock, reason: reason, runId: r, ref: ref, acked: false, delivered: true, given: 0 }

  // insertRun: a queued run, with its createdAt, and the PR and the commit of main for a handoff, merge or answer run.
  pure def queue(x: World, r: int, kind: RunKind): World =
    setRun(x, r, _ => { ...noRun, status: Queued, kind: kind, createdAt: x.clock, baseSha: x.mainSha, forPr: x.prs.get(runWatch.get(r)).id })

  // insertRun and its checks: an open watch, no active run in the watch and none of the issue, requireDevStatus and
  // requireOpenIssue on the issue store.
  def canInsert(watch: int, kind: RunKind): bool = {
    val i = w.watchIssue.get(watch)
    and {
      isOpen(watch),
      activeRuns(w, watch).size() == 0,
      activeOfIssue(w, i).size() == 0,
      kind == DevRun implies (i != 0 and DEV_STATUSES.contains(iss(i).cache)),
      kind == Scoping implies (i != 0 and not(isClosed(iss(i).cache))),
      Set(Handoff, Merge, Answer).contains(kind) implies i != 0,
    }
  }

  // startWatch: a watch and its first run. The open sighting of the issue becomes watched.
  pure def startWatch(x: World, watch: int, r: int, i: int, kind: RunKind): World = {
    val y = { ...x, watchStarted: x.watchStarted.set(watch, true), watchIssue: x.watchIssue.set(watch, i) }
    val z = if (i != 0 and x.issues.get(i).sighting == SightingOpen) setIssue(y, i, s => { ...s, sighting: Watched, starts: s.starts + 1 }) else y
    queue(z, r, kind)
  }

  // The start of a turn of p on r (startTurn of segment 2): the batch goes to the agent, and onStart acks it. A failed
  // ack leaves the batch in the delivered set of p. A turn on an issue that Linear has closed is recorded, and a turn
  // of a dev run on an issue that Linear has In Review.
  pure def beginTurn(x: World, p: int, r: int, batch: Set[Wakeup], ackOk: bool, f: Run => Run): World = {
    val ids = batch.map(k => k.id)
    val i = issueIn(x, r)
    val y = { ...x, wakeups: x.wakeups.map(k => if (ids.contains(k.id)) { ...k, given: k.given + 1, acked: ackOk } else k) }
    val z = setRun(y, r, v => f({ ...v, status: Running, inTurn: true, asked: false, turnBy: p, session: true }))
      .setProc(p, q => { ...q, turns: q.turns.union(Set(r)), delivered: if (ackOk) q.delivered else q.delivered.union(ids) })
    val z2 = if (i != 0 and isClosed(x.issues.get(i).linear)) { ...z, startsOnClosed: z.startsOnClosed.union(Set(r)) } else z
    if (i != 0 and x.runs.get(r).kind == DevRun and x.issues.get(i).linear == InReview)
      { ...z2, devTurnsInReview: z2.devTurnsInReview.union(Set(r)) }
    else z2
  }

  // The end of a watch (Mark done and the merge check): the waiting runs of a draft end done.
  def closeWatch(watch: int): World = {
    val y = endDraftWaits(watch)
    { ...y, watchDone: y.watchDone.set(watch, true) }
  }

  // fileExtraction of the api: unfiled, and a file-extraction wakeup.
  pure def fileIt(x: World, e: int, by: Decider): World =
    setExt(x, e, y => { ...y, status: Unfiled, error: false, fileWakeup: true, fileThen: NoThen, decidedBy: by, decision: FileAction })

  // unfixMerged in markMerged: each fixing extraction of the watch is unfiled again, and a chat-reply wakeup of its
  // Fix here message with no ack is withdrawn (withdrawMessage).
  pure def unfixAll(x: World, watch: int): World = EXTRACTIONS.fold(x, (acc, e) => {
    val z = acc.extractions.get(e)
    if (z.watch == watch and z.status == Fixing) {
      val y = setExt(acc, e, v => { ...v, status: Unfiled, error: false, decidedBy: Undecided, decision: NoAction })
      { ...y, wakeups: y.wakeups.map(k => if (k.reason == ChatReply and k.ref == e and not(k.acked)) { ...k, acked: true, delivered: false } else k) }
    } else acc
  })

  // A user message for the latest run of the watch (addUserMessage): a chat-reply wakeup when the run has a session
  // and is not stopped (addWakeup), else the message waits.
  def message(x: World, watch: int, ref: int): World = {
    val r = latestRun(watch)
    if (r != 0 and at(r).session and canWake(w, r))
      { ...x, msgWaits: x.msgWaits.set(watch, false), wakeups: x.wakeups.union(Set(wakeupOf(w, r, ChatReply, ref))) }
    else { ...x, msgWaits: x.msgWaits.set(watch, true) }
  }

  // --- The processes (segment 2) -----------------------------------------------------------------

  action start(p: int): bool = all {
    not(proc(p).up),
    w' = setProc(w, p, _ => upProc).tick(),
  }

  // No write to the api: the runs of its turns stay running with no turn, and the delivered set is lost.
  action crash(p: int): bool = all {
    proc(p).up,
    val y = RUNS.fold(w, (x, r) => if (x.runs.get(r).turnBy == p) { ...x, runs: x.runs.setBy(r, z => { ...z, inTurn: false, turnBy: 0 }) } else x)
    w' = setProc(y, p, _ => { up: false, linked: false, turns: Set(), delivered: Set() }).tick(),
  }

  // SIGTERM: the acks of the delivered set, the interrupts of the turns, and the lease goes back.
  action stopProc(p: int): bool = all {
    reaches(p),
    val y = proc(p).turns.fold(ackIds(w, proc(p).delivered), (x, r) => interruptRun(x, r, RunnerRestarted, p))
    val z = setProc(y, p, _ => { up: false, linked: false, turns: Set(), delivered: Set() })
    w' = { ...z, leaseHolder: if (w.leaseHolder == p) 0 else w.leaseHolder }.tick(),
  }

  action takeLease(p: int): bool = all {
    RUNNERS.contains(p),
    reaches(p),
    w.leaseHolder != p,
    w.leaseHolder == 0 or (not(reaches(w.leaseHolder)) and proc(w.leaseHolder).turns.size() == 0),
    w' = { ...w, leaseHolder: p }.tick(),
  }

  action heartbeatCheck(p: int, r: int): bool = all {
    works(p), mine(p, r), at(r).status == Running, not(liveTurn(r)),
    w' = interruptRun(w, r, RunnerRestarted, 0),
  }

  action usageLimit(p: int, r: int): bool = all {
    current(p, r),
    w' = interruptRun(setProc(w, p, q => { ...q, turns: q.turns.exclude(Set(r)) }), r, UsageLimit, p),
  }

  action reset: bool = all { w.usagePause, w' = { ...w, usagePause: false }.tick() }

  // --- The claim and the resume of a run (segments 2, 4 and 6) -----------------------------------

  // The live checks of work(): a dev run needs DEV_STATUSES in Linear. A scoping run on an issue, and a handoff, merge
  // or answer run (WT-717), need an issue that is not closed. A handoff, merge or answer run also needs an open PR of
  // the watch (watchPr), checked before the worktree (WT-970). A refused claim fails the run with no worktree and no turn.
  // The dev run of Dev on a sighting (fromSighting) also takes Backlog and Scoping: SIGHTING_DEV_RUN_STATUSES (ADR 0003).
  def devStatusesOf(r: int): Set[IssueStatus] = if (at(r).fromSighting) SIGHTING_DEV_RUN_STATUSES else DEV_STATUSES
  def claimRefused(r: int): bool = {
    val i = issueOf(r)
    or {
      at(r).kind == DevRun and not(devStatusesOf(r).contains(iss(i).linear)),
      Set(Scoping, Handoff, Merge, Answer).contains(at(r).kind) and i != 0 and isClosed(iss(i).linear),
      Set(Handoff, Merge, Answer).contains(at(r).kind) and pr(runWatch.get(r)).status != PrOpen,
    }
  }

  action claim(p: int, r: int): bool = {
    val x = at(r)
    val i = issueOf(r)
    val watch = runWatch.get(r)
    all {
      works(p), mine(p, r), not(held(p)), x.status == Queued,
      if (claimRefused(r)) w' = setRun(w, r, y => { ...y, status: Failed }).tick()
      else {
        val y1 = beginTurn(w, p, r, Set(), true, y => { ...y, keepWaiting: false })
        // The dev run moves the issue to In Progress, and the scoping run opens the draft.
        val y2 = if (x.kind == DevRun and iss(i).linear != InProgress) setLinear(y1, i, InProgress) else y1
        val y3 = if (x.kind == Scoping and i != 0) setIssue(y2, i, s => { ...s, draftRun: r, published: false }) else y2
        // The session of the latest run wakes the messages that wait.
        val y4 = if (w.msgWaits.get(watch) and latestRun(watch) == r)
          { ...y3, msgWaits: y3.msgWaits.set(watch, false), wakeups: y3.wakeups.union(Set(wakeupOf(w, r, ChatReply, 0))) }
          else y3
        w' = y4.tick()
      },
    }
  }

  // The wakeups of r that p can give to a turn: the answers only when the run has no open question.
  def batchOf(p: int, r: int): Set[Wakeup] = pending(w).filter(k => and {
    k.runId == r,
    not(proc(p).delivered.contains(k.id)),
    k.reason != QuestionAnswered or not(hasOpenQuestion(w, r)),
  })

  // The change to running: the run is not running and not stopped, the watch is not done, and no other run of the
  // watch or of the issue is active.
  def canResume(p: int, r: int): bool = and {
    works(p), mine(p, r), not(held(p)),
    batchOf(p, r).size() > 0,
    Set(Waiting, Interrupted, Done, Failed).contains(at(r).status),
    not(at(r).stopped),
    not(w.watchDone.get(runWatch.get(r))),
    activeRuns(w, runWatch.get(r)).exclude(Set(r)).size() == 0,
    activeOfIssue(w, issueOf(r)).exclude(Set(r)).size() == 0,
  }

  // A resume reads the live issue of a scoping run on an issue and of a dev run (WT-674), and of a handoff, merge or
  // answer run (WT-717), before the change to running and its 409: a closed issue starts no turn. A resume of a
  // handoff, merge or answer run also reads the PR of the watch again after the change to running (runPr in
  // agent-turn.ts): a PR that is not open starts no turn (TurnError).
  def closedRefused(r: int): bool =
    issueOf(r) != 0 and Set(Scoping, DevRun, Handoff, Merge, Answer).contains(at(r).kind) and isClosed(iss(issueOf(r)).linear)
  def prRefused(r: int): bool = Set(Handoff, Merge, Answer).contains(at(r).kind) and pr(runWatch.get(r)).status != PrOpen
  def resumeRefused(r: int): bool = closedRefused(r) or prRefused(r)

  // The acks of a resume that a closed issue refuses, with no turn (WT-701). A message gets an ack with delivered false
  // and refused true, and the api decides under its write lock (refuseChatIds in base.qnt): a later run of the watch
  // that can still read the message gets it (giveBack), else the api withdraws it. No run starts on a closed issue, so
  // a message that waits would block Mark done. An answer gets an ack that is delivered. Only messages keep the status
  // of the run.
  def refuseClosed(r: int, b: Set[Wakeup]): World = {
    val chats = b.filter(k => k.reason == ChatReply).map(k => k.id)
    val ids = b.map(k => k.id).exclude(chats)
    val y = { ...ackIds(w, ids), refusedOnClosed: w.refusedOnClosed.union(ids) }
    val g = refuseChatIds(y, r, chats)
    if (b.forall(k => k.reason == ChatReply)) g else setRun(g, r, x => { ...x, status: Failed })
  }

  action resume(p: int, r: int, ackOk: bool): bool = {
    val b = batchOf(p, r)
    val ids = b.map(k => k.id)
    val x = at(r)
    val cutOnly = b.forall(k => k.reason == RunnerRestarted or k.reason == UsageLimit)
    val chatOnly = b.forall(k => k.reason == ChatReply)
    all {
      works(p), mine(p, r), not(held(p)),
      b.size() > 0,
      Set(Waiting, Interrupted, Done, Failed).contains(x.status),
      not(x.stopped),
      // A restart or usage-limit wakeup of a run that is not interrupted: the ack only.
      if (cutOnly and x.status != Interrupted) all { canResume(p, r), w' = ackIds(w, ids).tick() }
      // A closed issue: the acks with no turn, also when the watch is done or another run is active.
      else if (closedRefused(r)) w' = refuseClosed(r, b).tick()
      else all {
        canResume(p, r),
        // A PR that is not open: the acks with no turn. Only messages keep the status of the run.
        if (prRefused(r)) {
          val y = { ...ackIds(w, ids), refusedOnClosed: w.refusedOnClosed.union(ids) }
          w' = (if (chatOnly) y else setRun(y, r, z => { ...z, status: Failed })).tick()
        }
        else w' = beginTurn(w, p, r, b, ackOk, z => {
          ...z,
          keepWaiting: x.status == Waiting and chatOnly,
          chatBefore: if (Set(Done, Failed).contains(x.status) and b.exists(k => k.reason == ChatReply)) x.status else NoRun,
          turnPr: NoCall,
          turnHandedBack: false,
        }).tick(),
      },
    }
  }

  // The ack of a later poll after a failed ack.
  action ack(p: int, id: int): bool = all {
    reaches(p),
    proc(p).delivered.contains(id),
    w' = setProc(ackIds(w, Set(id)), p, q => { ...q, delivered: q.delivered.exclude(Set(id)) }).tick(),
  }

  // The end of a turn: a turn that asked, and a chat turn on a waiting run, wait. A dev run takes the outcome of
  // segment 4. A run that holds an open draft waits for the publish, and autoPublish runs. A dev run that ends done
  // with a PR and did not hand back, and a merge run that ends done, make the handoff of the PR due (handoffDue in
  // turns.ts). The PR is the PR of open_pr in this turn, else the PR of the run: a chat turn with no open_pr call
  // also makes it due. The end of a done merge run is its push.
  action endTurn(p: int, r: int, s: RunStatus, err: bool): bool = {
    val x = at(r)
    val i = issueOf(r)
    val watch = runWatch.get(r)
    all {
      current(p, r),
      if (x.asked or x.keepWaiting) s == Waiting
      else if (x.kind == DevRun) s == outcome(x, err)
      else if (drafting(r)) Set(Waiting, Failed).contains(s)
      else Set(Done, Failed).contains(s),
      val y = setRun(w, r, z => {
        ...z, status: s, inTurn: false, asked: false, keepWaiting: false, turnBy: 0,
        chatBefore: NoRun, turnPr: NoCall, turnHandedBack: false,
      }).setProc(p, q => { ...q, turns: q.turns.exclude(Set(r)) })
      val auto = s == Waiting and not(x.asked) and not(x.keepWaiting) and drafting(r) and turnWakeups(r).size() == 0 and canComplete(i)
      val y2 = if (auto) setIssue(y, i, z => { ...z, publishing: r }) else y
      val y3 =
        if (x.kind == DevRun and s == Done and (x.turnPr == PrOk or x.prUrl) and not(x.turnHandedBack)) setPr(y2, watch, q => { ...q, handoffDue: true, dueByMerge: false })
        else if (x.kind == Merge and s == Done and pr(watch).status == PrOpen)
          setPr(y2, watch, q => { ...q, behind: false, conflicts: false, pushedAt: w.clock, handoffDue: true, dueByMerge: true,
            mergePushes: q.mergePushes + 1 })
        else y2
      w' = y3.tick(),
    }
  }

  // --- The agent ---------------------------------------------------------------------------------

  action ask(r: int, q: int, needsUser: bool): bool = all {
    at(r).inTurn,
    w.questions.get(q).status == NoQuestion,
    w' = w
      .setQuestion(q, _ => { ...noQuestion, runId: r, status: Open, needsUser: needsUser, askedAt: w.clock })
      .setRun(r, x => { ...x, asked: true })
      .tick(),
  }

  action saveSpec(r: int): bool = {
    val i = issueOf(r)
    all { at(r).inTurn, i != 0, iss(i).draftRun == r, draftOpen(i), w' = setIssue(w, i, x => { ...x, spec: true }).tick() }
  }

  def inDevTurn(r: int): bool = at(r).inTurn and at(r).kind == DevRun and not(at(r).turnHandedBack)

  action commit(r: int): bool = all { inDevTurn(r), not(at(r).ahead), w' = setRun(w, r, x => { ...x, ahead: true }).tick() }

  // open_pr: the push of the branch, the PR of the watch, and In Review.
  action openPr(r: int): bool = {
    val i = issueOf(r)
    val watch = runWatch.get(r)
    all {
      inDevTurn(r),
      if (not(at(r).ahead)) w' = setRun(w, r, x => { ...x, turnPr: PrError }).tick()
      else {
        val y = setRun(w, r, x => { ...x, prUrl: true, turnPr: PrOk, pushed: x.pushed.union(Set(i)) })
        val z = if (pr(watch).status == PrOpen) setPr(y, watch, q => { ...q, pushedAt: w.clock })
          else setPr(y, watch, _ => { ...noPr, status: PrOpen, id: w.clock, pushedAt: w.clock })
        w' = setLinear(z, i, InReview).tick()
      },
    }
  }

  action handBack(r: int): bool = all {
    inDevTurn(r),
    w' = setLinear(setRun(w, r, x => { ...x, handedBack: true, turnHandedBack: true }), issueOf(r), InScoping).tick(),
  }

  // A turn of a handoff run on the open PR of its watch, also a chat turn after the run ended.
  def inHandoffTurn(r: int): bool = at(r).inTurn and at(r).kind == Handoff and pr(runWatch.get(r)).status == PrOpen

  // push_branch of a handoff run: a new head.
  action pushBranch(r: int): bool = all {
    inHandoffTurn(r),
    w' = setPr(w, runWatch.get(r), q => { ...q, pushedAt: w.clock }).tick(),
  }

  // A turn of a handoff run on the open PR of its watch. The api holds the same rule: it opens a round only for a
  // handoff run (packages/api/src/routes/reviews.ts). The runner tools hold it too: the runner gives open_review and
  // close_review only to a handoff run (packages/runner/src/tools.ts).
  def canOpenReview(r: int): bool = inHandoffTurn(r)
  // The api closes a round only for its reviewer run, and only for a handoff run.
  def canCloseReview(r: int): bool = canOpenReview(r) and pr(runWatch.get(r)).roundBy == r

  // open_review: the newest round of the PR, with this run as the reviewer. The round is open.
  action openReview(r: int): bool = all {
    canOpenReview(r),
    w' = setPr(w, runWatch.get(r), q => { ...q, roundBy: r, roundClosed: false, sentInRound: false }).tick(),
  }

  // close_review: only the reviewer run closes its round, at the head. The model leaves out the findings, and a close
  // of a round that is not the newest.
  action closeReview(r: int): bool = all {
    canCloseReview(r),
    w' = setPr(w, runWatch.get(r), q => { ...q, roundClosed: true, coversAt: q.pushedAt, reviewedAt: w.clock }).tick(),
  }

  // save_replies of an answer run: the reply round at the pinned head. A new save replaces the round that waits.
  action saveReplies(r: int): bool = all {
    at(r).inTurn, at(r).kind == Answer, pr(runWatch.get(r)).status == PrOpen,
    w' = setPr(w, runWatch.get(r), q => { ...q, replies: r, repliesAt: q.pushedAt }).tick(),
  }

  action record(e: int, r: int, small: bool): bool = all {
    ext(e).status == NoExtraction,
    ISSUE_WATCHES.contains(runWatch.get(r)),
    at(r).inTurn,
    not(w.watchDone.get(runWatch.get(r))),
    w' = setExt(w, e, _ => { ...noExtraction, status: Unfiled, watch: runWatch.get(r), byRun: r, small: small }).tick(),
  }

  // fix_extraction calls the api only while GitHub says that the PR did not merge, and the fixed route refuses after
  // the api stored the merge (409).
  def canAgentFixed(e: int, r: int): bool = and {
    ext(e).status == Fixing, at(r).inTurn, runWatch.get(r) == ext(e).watch,
    pr(ext(e).watch).status != PrMerged, not(pr(ext(e).watch).mergedSeen),
  }
  action agentFixed(e: int, r: int): bool = all {
    canAgentFixed(e, r),
    w' = setExt(w, e, x => { ...x, status: Fixed, fixedAfterMerge: pr(x.watch).status == PrMerged }).tick(),
  }

  // --- Linear, GitHub and Jev --------------------------------------------------------------------

  action createIssue(i: int, s: IssueStatus): bool = all {
    iss(i).linear == NoIssue, WAITING.contains(s),
    w' = setLinear(w, i, s).tick(),
  }

  // A person or the overseer closes the issue in Linear.
  action closeIssue(i: int, s: IssueStatus): bool = all {
    iss(i).linear != NoIssue, not(isClosed(iss(i).linear)), isClosed(s),
    w' = setLinear(w, i, s).tick(),
  }

  // The sync of the issue store, then sight().
  action sync(i: int): bool = {
    val x = iss(i)
    all {
      x.linear != NoIssue,
      x.linear != x.cache,
      val y = { ...x, cache: x.linear, hint: NoHint }
      val z = if (not(WAITING.contains(x.linear)) and x.sighting == SightingOpen) { ...y, sighting: NoSighting }
        else if (WAITING.contains(x.linear) and x.sighting == NoSighting and watchesOf(i).size() == 0)
          { ...y, sighting: SightingOpen, decision: NoSightingAction, decidedBy: Nobody, decidedHint: NoHint, starts: 0 }
        else y
      w' = setIssue(w, i, _ => z).tick(),
    }
  }

  action hintSighting(i: int, h: Hint): bool = all {
    iss(i).sighting == SightingOpen, iss(i).hint == NoHint, h != NoHint,
    w' = setIssue(w, i, x => { ...x, hint: h }).tick(),
  }

  action hintExtraction(e: int, a: ExtractionAction): bool = all {
    isUnfiled(e), not(ext(e).hinted), EXT_DECISIONS.union(Set(NoAction)).contains(a),
    w' = setExt(w, e, x => { ...x, hinted: true, hint: a }).tick(),
  }

  action mainMoves(conflicted: Set[int]): bool = all {
    w.mainSha < MAX_SHA,
    val y = ISSUE_WATCHES.fold(w, (x, watch) =>
      if (x.prs.get(watch).status == PrOpen) setPr(x, watch, q => { ...q, behind: true, conflicts: q.conflicts or conflicted.contains(watch) }) else x)
    w' = { ...y, mainSha: w.mainSha + 1 }.tick(),
  }

  // A person closes the PR on GitHub.
  action closePr(watch: int): bool = all { pr(watch).status == PrOpen, w' = setPr(w, watch, q => { ...q, status: PrClosed }).tick() }

  // The merge on GitHub by the user, the overseer or the merge check of the runner. GitHub moves the issue to Done.
  // The merge check of the runner (mergeVerdict): no active run, the newest round closed at the head, its reviewer run
  // done with no hand back, and no question of the watch that waits. The overseer merges after a done handoff run,
  // only when the newest round is closed at the head: it reads the newest round of the PR live (GET /reviews, the
  // oversee skill).
  def canMerge(d: Answerer, watch: int): bool = and {
    pr(watch).status == PrOpen,
    not(pr(watch).conflicts),
    if (d == ByRunner) quiet(watch) and roundAtHead(watch) and reviewerDone(watch) and not(watchAsks(watch))
    else d == ByUser or (d == ByOverseer and handoffDoneFor(watch) and roundAtHead(watch) and activeRuns(w, watch).size() == 0),
  }
  action mergePr(d: Answerer, watch: int): bool = all {
    canMerge(d, watch),
    val y = setPr(w, watch, q => { ...q, status: PrMerged, mergedBy: d, mergedAfterHandoff: handoffDoneFor(watch),
      mergedAtRound: q.reviewedAt > q.pushedAt })
    w' = setLinear(y, w.watchIssue.get(watch), IssueDone).tick(),
  }

  // --- The runner: the queues, the publish, the filing and the merge check -----------------------

  // Send of the user on the reply round, then sendReplies in send-replies.ts with no turn, after the turn of the run
  // (exclusive). A PR that is not open, or a head that moved since the save, fails the send with no push. Else the
  // runner pushes the commits of the answer run: the model takes each send as a new head. The send does not read
  // the round of a handoff run: the poll checks only that the answer run is not in a turn, and the api route of the
  // send does not check for an active run. A send while the newest round is open sets sentInRound.
  action sendReplies(watch: int): bool = {
    val r = pr(watch).replies
    val y = setPr(w, watch, q => { ...q, replies: 0 })
    val roundOpen = pr(watch).roundBy != 0 and not(pr(watch).roundClosed)
    all {
      r != 0, not(at(r).inTurn),
      if (pr(watch).status == PrOpen and pr(watch).pushedAt == pr(watch).repliesAt)
        w' = setPr(y, watch, q => { ...q, pushedAt: w.clock, sentInRound: q.sentInRound or roundOpen }).tick()
      else w' = y.tick(),
    }
  }

  action complete(i: int): bool = all { canComplete(i), w' = setIssue(w, i, x => { ...x, publishing: x.draftRun }).tick() }

  action publish(i: int): bool = {
    val x = iss(i)
    val r = x.publishing
    all {
      r != 0,
      not(at(r).inTurn),
      if (x.draftRun != r or openQuestionsOf(i).size() > 0) w' = setIssue(w, i, z => { ...z, publishing: 0 }).tick()
      else {
        val moves = Set(Backlog, InScoping).contains(x.linear)
        val linear = if (moves) Todo else x.linear
        val y = setIssue(w, i, z => { ...z, publishing: 0, published: true, linear: linear,
          movedWithOpen: z.movedWithOpen or (moves and openQuestionsOf(i).size() > 0),
          devWatch: if (linear == Todo) runWatch.get(r) else 0 })
        w' = setRun(y, r, z => { ...z, status: Done }).tick()
      },
    }
  }

  // queueDevRuns after the publish, with dev_after_scoping auto.
  action queueDev(i: int, r: int): bool = {
    val watch = iss(i).devWatch
    val y = setIssue(w, i, z => { ...z, devWatch: 0 })
    all {
      watch != 0,
      if (iss(i).linear == Todo and canInsert(watch, DevRun)) all { free(watch, r), w' = queue(y, r, DevRun).tick() }
      else w' = y.tick(),
    }
  }

  action queueHandoff(watch: int, r: int): bool = all {
    pr(watch).handoffDue,
    free(watch, r),
    val y = setPr(w, watch, q => { ...q, handoffDue: false, dueByMerge: false })
    w' = (if (not(handoffSkipped(watch)) and canInsert(watch, Handoff))
      queue(setPr(y, watch, q => { ...q, autoHandoffs: q.autoHandoffs + 1 }), r, Handoff) else y).tick(),
  }

  action queueMerge(watch: int, r: int): bool = all {
    pr(watch).status == PrOpen, pr(watch).behind, pr(watch).conflicts,
    canInsert(watch, Merge),
    not(runsOf(watch).exists(m => at(m).kind == Merge and runExists(w, m) and at(m).baseSha == w.mainSha)),
    free(watch, r),
    w' = queue(w, r, Merge).tick(),
  }

  // The runner creates the Linear issue of the extraction and links it, and acks the wakeup.
  action fileExtraction(e: int): bool = all {
    ext(e).fileWakeup, ext(e).status == Unfiled,
    w' = setExt(w, e, x => { ...x, status: Filed, issue: e, inLinear: true, fileWakeup: false }).tick(),
  }

  // endMergedWatch: the checks of Mark done. Each call first sets each fixing extraction of the watch back to unfiled
  // (unfixMerged). When the unfiled check is the only block, the runner files the leftovers.
  def canCheckMerged(watch: int): bool = and { isOpen(watch), pr(watch).status == PrMerged, not(pr(watch).mergeDone) }
  action checkMerged(watch: int): bool = all {
    canCheckMerged(watch),
    val y = unfixAll(setPr(w, watch, q => { ...q, mergedSeen: true }), watch)
    if (otherBlockIn(y, watch)) w' = y.tick()
    else if (EXTRACTIONS.exists(e => y.extractions.get(e).watch == watch and y.extractions.get(e).status == Unfiled))
      w' = EXTRACTIONS.fold(y, (acc, e) => {
        val x = acc.extractions.get(e)
        if (x.watch == watch and x.status == Unfiled and not(x.fileWakeup) and not(x.error)) fileIt(acc, e, DecidedByWatchtower) else acc
      }).tick()
    else w' = setPr(closeWatch(watch), watch, q => { ...q, mergedSeen: true, mergeDone: true, mergeEnds: q.mergeEnds + 1 }).tick(),
  }

  // --- The user and the overseer -----------------------------------------------------------------

  // POST /sightings/:id/decision. The overseer decides only as the hint says.
  def canDecideSighting(d: Answerer, i: int, a: SightingAction): bool = and {
    iss(i).sighting == SightingOpen,
    a != NoSightingAction,
    // Dev only in Backlog, Scoping or Todo (SIGHTING_DEV_STATUSES, ADR 0003).
    a == Dev implies SIGHTING_DEV_STATUSES.contains(iss(i).cache),
    a == Scope implies not(isClosed(iss(i).cache)),
    a != Dismiss implies openWatchesOf(i).size() == 0,
    d == ByUser or (iss(i).hint == HintDev and a == Dev) or (iss(i).hint == HintScoping and a == Scope),
  }
  action decideSighting(d: Answerer, i: int, a: SightingAction, watch: int, r: int): bool = {
    val y = setIssue(w, i, x => { ...x, decision: a, decidedBy: d, decidedHint: x.hint })
    all {
      canDecideSighting(d, i, a),
      if (a == Dismiss) w' = setIssue(y, i, x => { ...x, sighting: Dismissed }).tick()
      else all {
        ISSUE_WATCHES.contains(watch), not(w.watchStarted.get(watch)), free(watch, r),
        // Only the dev run of Dev gets fromSighting.
        val z = startWatch(y, watch, r, i, if (a == Dev) DevRun else Scoping)
        w' = z.setRun(r, x => { ...x, fromSighting: a == Dev }).tick(),
      },
    }
  }

  // POST /watches with an issue.
  def canCreateWatch(i: int, kind: RunKind): bool = and {
    iss(i).cache != NoIssue,
    Set(Scoping, DevRun).contains(kind),
    kind == DevRun implies DEV_STATUSES.contains(iss(i).cache),
    kind == Scoping implies not(isClosed(iss(i).cache)),
    openWatchesOf(i).size() == 0,
    activeOfIssue(w, i).size() == 0,
  }
  action createWatch(i: int, kind: RunKind, watch: int, r: int): bool = all {
    canCreateWatch(i, kind), ISSUE_WATCHES.contains(watch), not(w.watchStarted.get(watch)), free(watch, r),
    w' = startWatch(w, watch, r, i, kind).tick(),
  }

  // The ops watch and its run, for the supervisor.
  action startOps: bool = all {
    not(w.watchStarted.get(OPS_WATCH)),
    w' = startWatch(w, OPS_WATCH, OPS_RUN, 0, Ops).tick(),
  }

  // POST /watches/:id/runs: a run that the user starts in the watch. insertRun does not read the PR: the claim of an
  // answer run on a PR that is not open fails the run (watchPr).
  action startRun(watch: int, r: int, kind: RunKind): bool = all {
    USER_KINDS.contains(kind),
    canInsert(watch, kind),
    free(watch, r),
    w' = queue(w, r, kind).tick(),
  }

  // The user, or the overseer when the PR has no handoff run or no closed round covers the head, starts the handoff.
  // canInsert: the watch has no active run, so no queued handoff run. insertRun does not read the PR, and the claim
  // fails the run on a PR that is not open.
  def canStartHandoff(d: Answerer, watch: int): bool = and {
    canInsert(watch, Handoff), d == ByUser or not(handoffCounted(watch)) or not(roundAtHead(watch)),
  }
  action startHandoff(d: Answerer, watch: int, r: int): bool = all {
    canStartHandoff(d, watch), free(watch, r),
    w' = queue(w, r, Handoff).tick(),
  }

  // The overseer answers only a question that does not need a person.
  def canAnswer(d: Answerer, q: int): bool = and {
    w.questions.get(q).status == Open,
    d == ByUser or (d == ByOverseer and not(w.questions.get(q).needsUser)),
  }
  action answer(d: Answerer, q: int): bool = {
    val question = w.questions.get(q)
    val wake = if (canWake(w, question.runId)) Set(wakeupOf(w, question.runId, QuestionAnswered, q)) else Set()
    all {
      canAnswer(d, q),
      w' = { ...w, wakeups: w.wakeups.union(wake) }
        .setQuestion(q, x => { ...x, status: Answered, answeredBy: d, answeredAt: w.clock })
        .tick(),
    }
  }

  action deferQuestion(q: int): bool = all {
    w.questions.get(q).status == Open, w.questions.get(q).needsUser, not(w.questions.get(q).deferred),
    w' = setQuestion(w, q, x => { ...x, deferred: true }).tick(),
  }

  // POST /extractions/:id/file, /drop and /fix-here. The overseer takes the action of its choice, and never decides
  // a deferred extraction.
  def canDecideExtraction(d: Answerer, e: int, a: ExtractionAction): bool = and {
    EXT_DECISIONS.contains(a),
    if (a == FileAction) Set(Unfiled, Dropped).contains(ext(e).status) and not(ext(e).fileWakeup) and not(w.watchDone.get(ext(e).watch))
    else if (a == DropAction) isUnfiled(e)
    else isUnfiled(e) and fixHereOk(e),
    d == ByUser or (not(ext(e).deferred) and isUnfiled(e) and overseerChoice(e) == a),
  }
  action decideExtraction(d: Answerer, e: int, a: ExtractionAction): bool = {
    val by = if (d == ByOverseer) DecidedByOverseer else DecidedByUser
    all {
      canDecideExtraction(d, e, a),
      if (a == FileAction) w' = fileIt(w, e, by).tick()
      else if (a == DropAction) w' = setExt(w, e, y => { ...y, status: Dropped, decidedBy: by, decision: DropAction }).tick()
      else {
        val y = setExt(w, e, z => { ...z, status: Fixing, decidedBy: by, decision: FixAction, fixWorktree: worktreeIn(w, latestRun(z.watch)) })
        w' = message(y, ext(e).watch, e).tick()
      },
    }
  }

  def canDeferExtraction(e: int): bool = isUnfiled(e) and ext(e).hinted and not(ext(e).deferred) and overseerChoice(e) == NoAction
  action deferExtraction(e: int): bool = all { canDeferExtraction(e), w' = setExt(w, e, x => { ...x, deferred: true }).tick() }

  action sendMessage(watch: int): bool = all { isOpen(watch), w' = message(w, watch, 0).tick() }

  // The overseer ends a waiting run that has no open question. The api refuses the done of a dev run with no PR from
  // outside the runner (DEV_RUN_DONE_NEEDS_PR): the overseer stops such a run.
  def canEndWaiting(r: int): bool = and {
    at(r).status == Waiting, not(hasOpenQuestion(w, r)),
    at(r).kind == DevRun implies at(r).prUrl,
  }
  action endWaiting(r: int): bool = all {
    canEndWaiting(r),
    w' = setRun(w, r, x => { ...x, status: Done }).tick(),
  }

  action stop(r: int): bool = all { canStop(w, r), w' = stopRun(w, r).tick() }

  action markDone(watch: int): bool = all { canMarkDone(watch), w' = closeWatch(watch).tick() }

  def canReopen(watch: int): bool = and {
    w.watchStarted.get(watch), w.watchDone.get(watch),
    w.watchIssue.get(watch) != 0 implies openWatchesOf(w.watchIssue.get(watch)).size() == 0,
  }
  action reopen(watch: int): bool = all { canReopen(watch), w' = { ...w, watchDone: w.watchDone.set(watch, false) }.tick() }

  // --- The step ----------------------------------------------------------------------------------

  // The actions that take an issue on its way. Each group picks only its own choices.
  action progress = any {
    { nondet p = PROCS.oneOf() nondet r = RUNS.oneOf() nondet ackOk = Bool.oneOf() any { claim(p, r), resume(p, r, ackOk) } },
    { nondet p = PROCS.oneOf() nondet r = RUNS.oneOf() nondet s = Set(Waiting, Done, Failed).oneOf() nondet err = Bool.oneOf()
      endTurn(p, r, s, err) },
    { nondet r = RUNS.oneOf() nondet q = QUESTIONS.oneOf() nondet needsUser = Bool.oneOf() ask(r, q, needsUser) },
    { nondet r = RUNS.oneOf() any { saveSpec(r), commit(r), openPr(r), handBack(r) } },
    { nondet r = RUNS.oneOf() any { pushBranch(r), openReview(r), closeReview(r), saveReplies(r) } },
    { nondet e = EXTRACTIONS.oneOf() nondet r = RUNS.oneOf() nondet small = Bool.oneOf() any { record(e, r, small), agentFixed(e, r) } },
    { nondet i = ISSUES.oneOf() nondet s = WAITING.oneOf() createIssue(i, s) },
    { nondet i = ISSUES.oneOf() any { sync(i), complete(i), publish(i) } },
    { nondet i = ISSUES.oneOf() nondet h = Set(HintDev, HintScoping).oneOf() hintSighting(i, h) },
    { nondet e = EXTRACTIONS.oneOf() nondet a = EXT_DECISIONS.union(Set(NoAction)).oneOf() hintExtraction(e, a) },
    { nondet watch = ISSUE_WATCHES.oneOf() nondet d = Set(ByUser, ByOverseer, ByRunner).oneOf() any { mergePr(d, watch), checkMerged(watch), sendReplies(watch) } },
    { nondet i = ISSUES.oneOf() nondet r = RUNS.oneOf() queueDev(i, r) },
    { nondet watch = ISSUE_WATCHES.oneOf() nondet r = runsOf(watch).oneOf() any { queueHandoff(watch, r), queueMerge(watch, r) } },
    { nondet e = EXTRACTIONS.oneOf() any { fileExtraction(e), deferExtraction(e) } },
    { nondet d = Set(ByUser, ByOverseer).oneOf() nondet e = EXTRACTIONS.oneOf() nondet a = EXT_DECISIONS.oneOf() decideExtraction(d, e, a) },
    { nondet d = Set(ByUser, ByOverseer).oneOf() nondet i = ISSUES.oneOf() nondet a = Set(Scope, Dev, Dismiss).oneOf()
      nondet watch = ISSUE_WATCHES.oneOf() nondet r = runsOf(watch).oneOf() decideSighting(d, i, a, watch, r) },
    { nondet i = ISSUES.oneOf() nondet kind = Set(Scoping, DevRun).oneOf() nondet watch = ISSUE_WATCHES.oneOf()
      nondet r = runsOf(watch).oneOf() createWatch(i, kind, watch, r) },
    { nondet d = Set(ByUser, ByOverseer).oneOf() nondet q = QUESTIONS.oneOf() any { answer(d, q), deferQuestion(q) } },
  }

  // The actions that cut, close or turn aside: the processes, a person in Linear and GitHub, main, the stop, the
  // messages, Mark done, and the other runs.
  action noise = any {
    { nondet p = PROCS.oneOf() any { start(p), crash(p), stopProc(p), takeLease(p) } },
    { nondet p = PROCS.oneOf() nondet r = RUNS.oneOf() any { heartbeatCheck(p, r), usageLimit(p, r) } },
    { nondet p = PROCS.oneOf() nondet id = proc(p).delivered.union(Set(-1)).oneOf() ack(p, id) },
    reset,
    { nondet r = RUNS.oneOf() any { endWaiting(r), stop(r) } },
    { nondet i = ISSUES.oneOf() nondet s = CLOSED.oneOf() closeIssue(i, s) },
    { nondet conflicted = ISSUE_WATCHES.powerset().oneOf() mainMoves(conflicted) },
    { nondet watch = ISSUE_WATCHES.oneOf() closePr(watch) },
    { nondet watch = WATCHES.oneOf() nondet r = runsOf(watch).oneOf() nondet kind = USER_KINDS.oneOf() startRun(watch, r, kind) },
    { nondet watch = ISSUE_WATCHES.oneOf() nondet r = runsOf(watch).oneOf() nondet d = Set(ByUser, ByOverseer).oneOf() startHandoff(d, watch, r) },
    startOps,
    { nondet watch = WATCHES.oneOf() any { sendMessage(watch), markDone(watch), reopen(watch) } },
  }

  // The way of an issue from a new issue in Todo to the merge by the runner: the same actions as in progress, with
  // only the choices that go on. The claim takes a queued run, and the other actions of a run take a run in a turn.
  action way = any {
    { nondet i = ISSUES.oneOf() any { createIssue(i, Todo), sync(i) } },
    { nondet i = ISSUES.oneOf() nondet watch = ISSUE_WATCHES.oneOf() nondet r = runsOf(watch).oneOf() decideSighting(ByUser, i, Dev, watch, r) },
    { nondet p = PROCS.filter(p => works(p)).oneOf() nondet r = RUNS.filter(r => at(r).status == Queued and mine(p, r)).oneOf() claim(p, r) },
    { nondet r = RUNS.filter(r => at(r).inTurn).oneOf()
      any { commit(r), openPr(r), openReview(r), closeReview(r), endTurn(at(r).turnBy, r, Done, false) } },
    { nondet watch = ISSUE_WATCHES.oneOf() nondet r = runsOf(watch).oneOf() any { queueHandoff(watch, r), mergePr(ByRunner, watch) } },
  }

  // way has four times the weight of progress, and progress three times the weight of noise. With this weight, a merge
  // by the runner comes in about one of 20 traces of 100 steps (quint run --witnesses on 10 seeds of 1000 traces: 4.6
  // to 6.8 percent). Then the simulator checks the rules after a merge by the runner: mergeEndsOnce, doneWatchIsIdle of
  // the base, noRunOnClosed on the issue that the merge moves to Done, and oneHandoffPerPr up to the merge.
  action step = any {
    progress, progress, progress,
    way, way, way, way, way, way, way, way, way, way, way, way,
    noise,
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // An issue in Todo has no open question. Gap: a scoping run on an issue in Todo asks, and the issue stays in Todo
  // (scopingOnTodoAsksTest). The publish moves no issue to Todo with an open question (noMoveWithOpen).
  val todoNoOpenQuestion = ISSUES.forall(i => iss(i).linear == Todo implies openQuestionsOf(i).size() == 0)

  // No run starts a turn for an issue that is Done or Canceled in Linear. The claim and each resume of a scoping, dev,
  // handoff, merge or answer run read the live issue (claimRefused, resumeRefused), and a closed issue starts no turn.
  val noRunOnClosed = w.startsOnClosed == Set()

  // The rule of In Review (ADR 0003): the issue has a PR, open or closed (inReviewHasPr, in inv). A claim of a new
  // dev run starts no turn while Linear has the issue In Review (claimRefused). These rules stay out of inv by design:
  // - inReviewHasOpenPr: a person closes the PR on GitHub, and nothing moves the issue. The user reopens the PR or
  //   moves the issue in Linear (ADR 0024, closedPrInReviewTest).
  // - inReviewNoDevRun and noDevTurnInReview: a Fix here or a user message resumes the done dev run of the PR, and the
  //   issue stays In Review while the run is active (fixHereInReviewTest).
  // This rule stays out of inv because of a gap:
  // - inReviewNoQueuedDev: the user queues a dev run while the store still has the issue in Todo
  //   (staleDevQueuedTest). The claim fails the run and starts no turn.
  // inReviewHasPr holds only because the model leaves out the dev run that ends done with a document of its issue and
  // no PR (ADR 0028, missingPr in agent-turn.ts): that run moves the issue to In Review with no PR.
  val inReviewHasOpenPr = ISSUES.forall(i => iss(i).linear == InReview implies watchesOf(i).exists(x => pr(x).status == PrOpen))
  val inReviewNoDevRun = ISSUES.forall(i => iss(i).linear == InReview implies activeOfIssue(w, i).forall(r => at(r).kind != DevRun))
  val inReviewHasPr = ISSUES.forall(i => iss(i).linear == InReview implies watchesOf(i).exists(x => pr(x).status != NoPr))
  val inReviewNoQueuedDev = ISSUES.forall(i => iss(i).linear == InReview implies
    activeOfIssue(w, i).forall(r => not(at(r).kind == DevRun and at(r).status == Queued)))
  val noDevTurnInReview = w.devTurnsInReview == Set()

  // At most one active run for an issue, and in a watch (oneActivePerWatch of the base).
  val oneActivePerIssue = ISSUES.forall(i => activeOfIssue(w, i).size() <= 1)

  // Every answer reaches its run or a dropped watch. Each answer has one wakeup, except an answer to a question of a
  // stopped run. A pending answer waits in a watch that is not done. An acked answer went to a turn, or a resume
  // refused it on a closed issue, or the stop of its run dropped it.
  def answerWakeups(q: int): Set[Wakeup] = w.wakeups.filter(k => k.reason == QuestionAnswered and k.ref == q)
  val answerReaches = QUESTIONS.forall(q => {
    val question = w.questions.get(q)
    val stopped = at(question.runId).stopped
    question.status == Answered implies and {
      answerWakeups(q).size() == 1 or (stopped and answerWakeups(q).size() == 0),
      answerWakeups(q).forall(k => {
        val watch = runWatch.get(k.runId)
        if (not(k.acked)) not(w.watchDone.get(watch))
        else if (k.delivered) k.given >= 1 or w.refusedOnClosed.contains(k.id)
        else stopped
      }),
    }
  })

  // The known gap of segment 2 (WT-588): a crash after a failed ack gives the answer to a second turn.
  val answerGivenOnce = w.wakeups.forall(k => k.reason == QuestionAnswered implies k.given <= 1)

  // A merge by the overseer comes only after a handoff run of the PR ended done. A person can merge on GitHub at any
  // time. mergeAfterHandoff and overseerMergesReviewedHead are assumptions, not results: they restate the checks of
  // canMerge for ByOverseer, so they cannot fail. The overseer merges on GitHub (`.claude/skills/oversee/merge.sh`),
  // which the api does not mark (ADR 0040), so only the prompt of the overseer keeps to them. The merge check of the
  // runner merges only after the reviewer run of the newest round ended done, so a handoff run that closes its round
  // and then fails holds the PR (runnerHoldsAfterFailedHandoffTest).
  // runnerMergesAfterHandoff stays out of inv. Gap: the user merges the PR in a turn of the dev run, the turn opens a
  // new PR on the watch, and the done handoff run of the old PR reviews the new PR in a chat turn
  // (runnerMergesNewPrTest). The rule waits for a fix of the code: the merge check takes only a handoff run of the
  // current PR (WT-915).
  val mergeAfterHandoff = ISSUE_WATCHES.forall(x => (pr(x).status == PrMerged and pr(x).mergedBy == ByOverseer) implies pr(x).mergedAfterHandoff)
  val runnerMergesAfterHandoff = ISSUE_WATCHES.forall(x => (pr(x).status == PrMerged and pr(x).mergedBy == ByRunner) implies pr(x).mergedAfterHandoff)

  // The merge check of the runner merges only a head that a closed round covers: a round of the PR closed after the
  // last push. canMerge reads the newest round, and this rule reads the clocks of the close and of the push.
  // runnerMergesReviewedHead follows from roundAtHead in canMerge, so it cannot fail: only closeReview sets coversAt,
  // to the pushedAt of that time, and reviewedAt to the clock. Each push sets pushedAt to a new clock, so
  // coversAt == pushedAt gives reviewedAt > pushedAt. The overseer also reads the round at the head, so it does not
  // merge the head of a merge run after the handoff (overseerWaitsForRoundTest).
  val runnerMergesReviewedHead = ISSUE_WATCHES.forall(x => (pr(x).status == PrMerged and pr(x).mergedBy == ByRunner) implies pr(x).mergedAtRound)
  val overseerMergesReviewedHead = ISSUE_WATCHES.forall(x => (pr(x).status == PrMerged and pr(x).mergedBy == ByOverseer) implies pr(x).mergedAtRound)
  // The reviewer of each round of a PR is a handoff run: a dev, scoping, merge or answer run opens no round, so the
  // merge check reads only a round of a handoff run.
  val reviewerIsHandoff = ISSUE_WATCHES.forall(x => pr(x).roundBy != 0 implies at(pr(x).roundBy).kind == Handoff)
  // The runner merges no head that a send of the replies pushed while the round was open. Gap: the send of the
  // replies of an answer run pushes while a handoff run has its round open, and close_review takes the new head.
  // runnerMergesReviewedHead holds, but the runner merges a head that the reviewer did not see (sendDuringRoundTest).
  val runnerMergesNoSendInRound = ISSUE_WATCHES.forall(x => (pr(x).status == PrMerged and pr(x).mergedBy == ByRunner) implies not(pr(x).sentInRound))

  // The overseer never decides an item that needs a person: a question that needs a person, a deferred extraction,
  // and a sighting against the hint. This rule is an assumption, not a result: it restates the checks of canAnswer,
  // canDecideExtraction, canDeferExtraction and canDecideSighting, so it cannot fail. The api stores "user" for the
  // overseer and for a person, so only the prompt of the overseer keeps to it.
  val overseerLeavesPersonItems = and {
    QUESTIONS.forall(q => w.questions.get(q).answeredBy == ByOverseer implies not(w.questions.get(q).needsUser)),
    EXTRACTIONS.forall(e => ext(e).deferred implies ext(e).decidedBy != DecidedByOverseer),
    ISSUES.forall(i => iss(i).decidedBy == ByOverseer implies or {
      iss(i).decision == Dev and iss(i).decidedHint == HintDev,
      iss(i).decision == Scope and iss(i).decidedHint == HintScoping,
    }),
  }

  // The rules of the segments that hold in the composition.
  val oneTurnPerRun = RUNS.forall(r => PROCS.filter(p => proc(p).up and proc(p).turns.contains(r)).size() <= 1)
  val claimersKeepToTheirRuns = PROCS.forall(p => proc(p).turns.forall(r => mine(p, r)))
  val turnHasProcess = RUNS.forall(r => at(r).inTurn implies (at(r).status == Running and proc(at(r).turnBy).turns.contains(r)))
  val oneOpenWatchPerIssue = ISSUES.forall(i => openWatchesOf(i).size() <= 1)
  val noMoveWithOpen = ISSUES.forall(i => not(iss(i).movedWithOpen))
  // A fix after the merge of the PR is not in the PR: the api does not mark it fixed.
  val fixInPr = EXTRACTIONS.forall(e => ext(e).status == Fixed implies not(ext(e).fixedAfterMerge))
  // The merge closes no watch with a fixing extraction: the merge check unfixes it first.
  val noFixingAfterMergeDone = EXTRACTIONS.forall(e => ext(e).status == Fixing implies not(pr(ext(e).watch).mergeDone))
  val doneNoUnfiled = EXTRACTIONS.forall(e => ext(e).status == Unfiled implies not(w.watchDone.get(ext(e).watch)))
  val mergeEndsOnce = ISSUE_WATCHES.forall(x => pr(x).mergeEnds <= 1 and (pr(x).mergeDone implies pr(x).status == PrMerged))
  // The runner queues one handoff run of a PR, one more after a handoff run of the PR failed, and one more for each
  // merge run of the PR that ended done. queueHandoff in queue-handoff.ts does not count a failed handoff run, so the
  // next done turn of the dev run queues the handoff again (handoffAgainAfterFailedHandoffTest). After a merge run, a
  // done handoff run before it does not count: the merge run pushed a head that no round covers. The user can
  // start more from the watch page. The rule counts each handoff run of the PR that failed once: a chat message or an
  // answer can resume a failed run later (resumedFailedHandoffTest).
  def failedHandoffs(watch: int): int =
    runsOf(watch).filter(r => at(r).kind == Handoff and at(r).failedOnce and at(r).forPr == pr(watch).id).size()
  val oneHandoffPerPr = ISSUE_WATCHES.forall(x => pr(x).autoHandoffs <= 1 + failedHandoffs(x) + pr(x).mergePushes)
  // The overseer cannot end a waiting dev run with no PR (overseerCannotEndDevRunTest). The model fails each other dev
  // run that ends with no PR: it leaves out the done end with a document (ADR 0028).
  val devDoneHasPrOrHandBack = RUNS.forall(r => (at(r).kind == DevRun and at(r).status == Done) implies (at(r).prUrl or at(r).handedBack))

  val inv = and {
    baseRules(w),
    noRunOnClosed,
    inReviewHasPr,
    oneActivePerIssue,
    answerReaches,
    mergeAfterHandoff,
    overseerMergesReviewedHead,
    runnerMergesReviewedHead,
    reviewerIsHandoff,
    overseerLeavesPersonItems,
    oneTurnPerRun,
    claimersKeepToTheirRuns,
    turnHasProcess,
    oneOpenWatchPerIssue,
    noMoveWithOpen,
    doneNoUnfiled,
    fixInPr,
    noFixingAfterMergeDone,
    mergeEndsOnce,
    oneHandoffPerPr,
    devDoneHasPrOrHandBack,
  }

  // --- Witnesses ---------------------------------------------------------------------------------

  // A new issue in Scoping: a sighting, the hint, and the overseer scopes it in watch 2. The scoping run asks, the
  // user answers, the run saves the spec, and autoPublish moves the issue to Todo. The sync, then the dev run.
  action scoped = init
    .then(createIssue(1, InScoping)).then(sync(1)).then(hintSighting(1, HintScoping))
    .then(decideSighting(ByOverseer, 1, Scope, 2, 2))
    .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false))
    .then(answer(ByUser, 1)).then(resume(1, 2, true))
    .then(saveSpec(2)).then(endTurn(1, 2, Waiting, false))
    .then(publish(1)).then(sync(1)).then(queueDev(1, 6))

  // The dev run commits, open_pr opens the PR, and the run ends done.
  action prOpen = scoped.then(claim(1, 6)).then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))

  // The runner queues the handoff after the dev run, and the handoff ends done: its round covers the head.
  action handedOff =
    prOpen.then(queueHandoff(2, 7)).then(claim(1, 7)).then(openReview(7)).then(closeReview(7)).then(endTurn(1, 7, Done, false))

  // One issue goes the whole way: sighting, scoping, question and answer, Todo, dev run, PR, handoff, the merge by
  // the merge check of the runner, and the watch ends done.
  run wholeWayTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1))
      .expect(iss(1).sighting == SightingOpen)
      .then(hintSighting(1, HintScoping)).then(decideSighting(ByOverseer, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false))
      .expect(and { inv, at(2).status == Waiting, not(canComplete(1)) })
      .then(answer(ByUser, 1)).then(resume(1, 2, true))
      .then(saveSpec(2)).then(endTurn(1, 2, Waiting, false))
      .expect(iss(1).publishing == 2)
      .then(publish(1))
      .expect(and { inv, iss(1).linear == Todo, at(2).status == Done, todoNoOpenQuestion })
      .then(sync(1)).then(queueDev(1, 6))
      .expect(and { at(6).status == Queued, at(6).kind == DevRun })
      .then(claim(1, 6))
      .expect(iss(1).linear == InProgress)
      .then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .expect(and { inv, iss(1).linear == InReview, pr(2).status == PrOpen, pr(2).handoffDue, inReviewHasOpenPr, inReviewNoDevRun })
      .expect(not(canMerge(ByRunner, 2)))
      .then(queueHandoff(2, 7)).then(claim(1, 7)).then(openReview(7)).then(pushBranch(7))
      .expect(not(canMerge(ByRunner, 2)))
      .then(closeReview(7)).then(endTurn(1, 7, Done, false))
      .then(mergePr(ByRunner, 2))
      .expect(and { iss(1).linear == IssueDone, pr(2).mergedAtRound })
      .then(checkMerged(2))
      .expect(and {
        inv, w.watchDone.get(2), pr(2).mergeDone, at(7).status == Done,
        todoNoOpenQuestion, noRunOnClosed, overseerMergesReviewedHead, answerGivenOnce,
      })

  // The same way with a crash of runner 1 in the turn of the dev run. Runner 2 starts, takes the lease, finds the run
  // stale and resumes it, and the issue still goes the whole way.
  run crashWholeWayTest =
    scoped
      .then(claim(1, 6)).then(commit(6))
      .then(crash(1))
      .expect(and { inv, at(6).status == Running, not(at(6).inTurn), not(canResume(1, 6)) })
      .then(start(2)).then(takeLease(2)).then(heartbeatCheck(2, 6))
      .expect(at(6).status == Interrupted)
      .then(resume(2, 6, true))
      .then(openPr(6)).then(endTurn(2, 6, Done, false))
      .then(queueHandoff(2, 7)).then(claim(2, 7)).then(openReview(7)).then(closeReview(7)).then(endTurn(2, 7, Done, false))
      .then(mergePr(ByRunner, 2)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2), iss(1).linear == IssueDone, at(6).status == Done, answerGivenOnce })

  // A crash in the scoping run while the answer waits: the answer reaches the turn of runner 2, once.
  run crashAnswerTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false))
      .then(answer(ByOverseer, 1)).then(resume(1, 2, true))
      .then(crash(1)).then(start(2)).then(takeLease(2)).then(heartbeatCheck(2, 2)).then(resume(2, 2, true))
      .then(saveSpec(2)).then(endTurn(2, 2, Waiting, false)).then(publish(1))
      .expect(and { inv, answerGivenOnce, iss(1).linear == Todo, answerWakeups(1).forall(k => k.acked and k.given == 1) })

  // The overseer defers a question that needs a person and an extraction with no clear winner. It cannot decide
  // them, and the user does.
  run overseerDefersTest =
    scoped
      .then(claim(1, 6)).then(record(1, 6, false)).then(ask(6, 2, true)).then(endTurn(1, 6, Waiting, false))
      .then(deferQuestion(2)).then(hintExtraction(1, NoAction)).then(deferExtraction(1))
      .expect(and {
        inv, not(canAnswer(ByOverseer, 2)), EXT_DECISIONS.forall(a => not(canDecideExtraction(ByOverseer, 1, a))),
        not(canMarkDone(2)),
      })
      .then(answer(ByUser, 2)).then(decideExtraction(ByUser, 1, FileAction)).then(fileExtraction(1))
      .expect(and {
        inv, w.questions.get(2).answeredBy == ByUser, ext(1).decidedBy == DecidedByUser, ext(1).status == Filed,
        ext(1).deferred, w.questions.get(2).deferred,
      })
      .then(resume(1, 6, true)).then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .expect(and { inv, iss(1).linear == InReview })

  // The merge files the leftover extraction of the watch, and a later check ends the watch.
  run leftoverTest =
    scoped
      .then(claim(1, 6)).then(record(1, 6, false)).then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .then(mergePr(ByUser, 2)).then(checkMerged(2))
      .expect(and { inv, not(w.watchDone.get(2)), ext(1).fileWakeup, ext(1).decidedBy == DecidedByWatchtower })
      .then(fileExtraction(1)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2) })

  // The user stops the scoping run that holds the draft: Scoping complete is refused, and the issue stays in Scoping.
  run stopDraftTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(saveSpec(2))
      .then(stop(2))
      .expect(and { inv, at(2).stopped, draftOpen(1), iss(1).spec, not(canComplete(1)), iss(1).linear == InScoping })

  // Dev on a sighting of an issue in Backlog or Scoping (ADR 0003): the dev run has fromSighting, and the claim takes
  // it and moves the issue to In Progress.
  run devFromSighting(s: IssueStatus): bool =
    init
      .then(createIssue(1, s)).then(sync(1))
      .expect(canDecideSighting(ByUser, 1, Dev))
      .then(decideSighting(ByUser, 1, Dev, 2, 2))
      .expect(and { at(2).kind == DevRun, at(2).fromSighting })
      .then(claim(1, 2))
      .expect(and { inv, at(2).status == Running, at(2).inTurn, iss(1).linear == InProgress })

  run devFromBacklogSightingTest = devFromSighting(Backlog)

  run devFromScopingSightingTest = devFromSighting(InScoping)

  // The watch of a scoping run on an issue in Backlog takes no dev run from the user: a run that the user starts is not
  // from a sighting, and insertRun refuses a dev run while the store has the issue in Backlog (requireDevStatus). The
  // watch takes a scoping run after the stop of the first one.
  run devWatchNeedsDevStatusTest =
    init
      .then(createIssue(1, Backlog)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .expect(not(at(2).fromSighting))
      .then(claim(1, 2)).then(stop(2))
      .expect(and { inv, iss(1).cache == Backlog, not(canInsert(2, DevRun)), canInsert(2, Scoping) })

  // The stop of a run that has a chat-reply wakeup gives the message back (giveBackMessage). The run is the latest of
  // its watch, so the message waits, and Mark done stays blocked.
  run stopMessageWaitsTest =
    scoped
      .then(claim(1, 6)).then(ask(6, 2, false)).then(endTurn(1, 6, Waiting, false))
      .then(sendMessage(2)).then(stop(6))
      .expect(and { inv, w.msgWaits.get(2), messageWaits(2), not(canMarkDone(2)) })

  // A closed issue: the claim of a dev run and the resume of a scoping run read Linear, and start no turn.
  run closedDevClaimTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decideSighting(ByUser, 1, Dev, 2, 2))
      .then(closeIssue(1, IssueDone)).then(claim(1, 2))
      .expect(and { inv, at(2).status == Failed, not(at(2).inTurn), noRunOnClosed, iss(1).linear == IssueDone })
  run closedIssueTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false))
      .then(closeIssue(1, IssueCanceled)).then(answer(ByUser, 1)).then(resume(1, 2, true))
      .expect(and { inv, at(2).status == Failed, noRunOnClosed, answerWakeups(1).forall(k => k.acked and k.given == 0) })

  // A message to the done scoping run waits for its resume, and the dev run starts. The user then closes the issue.
  // The resume reads the issue before the change to running and its 409, and refuses the message. The dev run is the
  // latest run of the watch, and it can read the message: the dev run gets the message (giveBack, WT-701).
  run closedChatLaterRunTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(saveSpec(2)).then(endTurn(1, 2, Waiting, false)).then(publish(1))
      .then(sendMessage(2)).then(sync(1)).then(queueDev(1, 6)).then(claim(1, 6))
      .then(closeIssue(1, IssueDone)).then(resume(1, 2, true))
      .expect(and {
        inv, at(2).status == Done, at(6).status == Running,
        w.wakeups.exists(k => k.runId == 2 and k.acked and not(k.delivered)),
        pending(w).exists(k => k.runId == 6 and k.reason == ChatReply), messageWaits(2),
      })

  // A message to the waiting scoping run, and the user closes the issue. The resume refuses the message. The run is the
  // latest of its watch, so the api withdraws the message: it does not wait, and the run keeps its status (WT-701).
  run closedChatWithdrawnTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false)).then(answer(ByUser, 1))
      .then(resume(1, 2, true)).then(endTurn(1, 2, Waiting, false))
      .then(sendMessage(2)).then(closeIssue(1, IssueDone)).then(resume(1, 2, true))
      .expect(and {
        inv, at(2).status == Waiting, not(at(2).inTurn), not(messageWaits(2)),
        w.wakeups.forall(k => k.reason == ChatReply implies (k.acked and not(k.delivered) and w.refusedOnClosed.contains(k.id))),
      })

  // The user cancels the issue while its PR is open. The claim of the handoff run reads the issue, and the run fails
  // with no turn (WT-717).
  run handoffOnClosedTest =
    prOpen.then(closeIssue(1, IssueCanceled)).then(queueHandoff(2, 7)).then(claim(1, 7))
      .expect(and { inv, at(7).status == Failed, not(at(7).inTurn), noRunOnClosed })

  // A handoff that the user merged before: the claim finds no open PR before it makes the worktree, and the run fails
  // with no worktree, no fetch and no turn. The error names the merged PR (WT-970).
  run handoffAfterMergeTest =
    prOpen.then(mergePr(ByUser, 2)).then(queueHandoff(2, 7)).then(claim(1, 7))
      .expect(and { inv, at(7).status == Failed, not(at(7).inTurn), noRunOnClosed })
      .then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2) })

  // A handoff on a PR that a person closed on GitHub with no merge: the claim finds no open PR before it makes the
  // worktree, and the run fails with no turn. The error names the closed PR (WT-970).
  run handoffAfterCloseTest =
    prOpen.then(closePr(2)).then(queueHandoff(2, 7)).then(claim(1, 7))
      .expect(and { inv, at(7).status == Failed, not(at(7).inTurn), noRunOnClosed })

  // A dev turn on the open PR, for example a Fix here, opens no round. The handoff run that the runner queues next
  // opens one.
  run devTurnOpensNoRoundTest =
    scoped.then(claim(1, 6)).then(commit(6)).then(openPr(6))
      .expect(and { inv, at(6).inTurn, pr(2).status == PrOpen, not(canOpenReview(6)) })
      .then(endTurn(1, 6, Done, false)).then(queueHandoff(2, 7)).then(claim(1, 7)).then(openReview(7))
      .expect(and { inv, pr(2).roundBy == 7, reviewerIsHandoff })

  // The overseer cannot end a waiting dev run with no PR: the api refuses the done (DEV_RUN_DONE_NEEDS_PR). It stops the
  // run.
  run overseerCannotEndDevRunTest =
    scoped
      .then(claim(1, 6)).then(ask(6, 2, false)).then(endTurn(1, 6, Waiting, false))
      .then(answer(ByUser, 2))
      .expect(and { inv, at(6).status == Waiting, not(at(6).prUrl), not(hasOpenQuestion(w, 6)), not(canEndWaiting(6)) })
      .then(stop(6))
      .expect(and { inv, at(6).stopped, at(6).status == Failed })

  // A person closes the PR on GitHub, and the issue stays In Review with no open PR. By design: nothing moves the
  // issue, and the user reopens the PR or moves the issue in Linear (ADR 0024).
  run closedPrInReviewTest =
    prOpen.then(closePr(2))
      .expect(and { inv, iss(1).linear == InReview, not(inReviewHasOpenPr) })

  // Fix here resumes the done dev run of the PR, and the issue is In Review with an active dev run. By design: the
  // turn pushes, and the issue stays In Review.
  run fixHereInReviewTest =
    scoped
      .then(claim(1, 6)).then(record(1, 6, false)).then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .then(decideExtraction(ByUser, 1, FixAction)).then(resume(1, 6, true))
      .expect(and { inv, iss(1).linear == InReview, at(6).status == Running, not(inReviewNoDevRun), not(noDevTurnInReview) })
      .then(agentFixed(1, 6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .expect(and { inv, inReviewNoDevRun, ext(1).status == Fixed })

  // --- Gaps: a test that expects the broken rule, and the rule stays out of inv ----------------------

  // Gap: Scope on a sighting of an issue in Todo starts a scoping run, and the issue stays in Todo. The run asks, and
  // the issue in Todo has an open question. ADR 0003: Todo is scoped, with the open decisions answered.
  run scopingOnTodoAsksTest =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false))
      .expect(and { inv, iss(1).linear == Todo, not(todoNoOpenQuestion) })

  // Gap: the same after the publish. A user message resumes the done scoping run, and its turn asks.
  run questionAfterPublishTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(saveSpec(2)).then(endTurn(1, 2, Waiting, false)).then(publish(1))
      .then(sendMessage(2)).then(resume(1, 2, true)).then(ask(2, 1, false))
      .expect(and { inv, iss(1).linear == Todo, not(todoNoOpenQuestion) })

  // The PR merges while the Fix here turn runs. The agent cannot mark the extraction fixed. The merge check sets it
  // back to unfiled, and after the turn the runner files it as a leftover and the merge ends the watch.
  run fixAfterMergeTest =
    scoped
      .then(claim(1, 6)).then(record(1, 6, false)).then(commit(6)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .then(decideExtraction(ByUser, 1, FixAction)).then(resume(1, 6, true))
      .then(mergePr(ByUser, 2))
      .expect(and { inv, ext(1).status == Fixing, not(canAgentFixed(1, 6)) })
      .then(checkMerged(2))
      .expect(and { inv, ext(1).status == Unfiled, not(canAgentFixed(1, 6)), not(w.watchDone.get(2)) })
      .then(endTurn(1, 6, Done, false)).then(checkMerged(2))
      .expect(and { inv, ext(1).fileWakeup })
      .then(fileExtraction(1)).then(checkMerged(2))
      .expect(and { inv, fixInPr, ext(1).status == Filed, pr(2).mergeDone, w.watchDone.get(2) })

  // The dev run of Dev on a sighting opens the PR in run 2, and the handoff run 6 ends done with its round at the head.
  // main moves, and the merge run 7 ends done: it pushes a head that no round covers.
  action mergedAfterHandoff =
    init
      .then(createIssue(1, Todo)).then(sync(1)).then(decideSighting(ByUser, 1, Dev, 2, 2))
      .then(claim(1, 2)).then(commit(2)).then(openPr(2)).then(endTurn(1, 2, Done, false))
      .then(queueHandoff(2, 6)).then(claim(1, 6)).then(openReview(6)).then(closeReview(6)).then(endTurn(1, 6, Done, false))
      .then(mainMoves(Set(2))).then(queueMerge(2, 7)).then(claim(1, 7)).then(endTurn(1, 7, Done, false))

  // After the merge run, the runner queues a second handoff: the done handoff run reviewed an older head. The runner
  // and the overseer cannot merge before its round closes, and can merge after it.
  run overseerWaitsForRoundTest =
    mergedAfterHandoff
      .expect(and { inv, pr(2).handoffDue, not(handoffSkipped(2)), not(canMerge(ByRunner, 2)), not(canMerge(ByOverseer, 2)) })
      .then(queueHandoff(2, 8)).then(claim(1, 8)).then(openReview(8))
      .expect(and { inv, at(8).kind == Handoff, pr(2).autoHandoffs == 2, not(canMerge(ByOverseer, 2)) })
      .then(closeReview(8))
      .expect(not(canMerge(ByOverseer, 2)))
      .then(endTurn(1, 8, Done, false))
      .expect(canMerge(ByOverseer, 2))
      .then(mergePr(ByOverseer, 2))
      .expect(and { inv, mergeAfterHandoff, overseerMergesReviewedHead, pr(2).mergedAtRound })

  // The queue after the merge run fails: the user marks the watch done first, so the create gets 409, and then reopens
  // it. The runner waits, and the overseer cannot merge the head of the merge run. It starts the handoff, and merges
  // after its round closes at the head.
  run overseerStartsHandoffAfterMergeTest =
    mergedAfterHandoff
      .then(markDone(2)).then(queueHandoff(2, 8)).then(reopen(2))
      .expect(and { inv, at(8).status == NoRun, not(pr(2).handoffDue), pr(2).autoHandoffs == 1 })
      .expect(and { not(canMerge(ByRunner, 2)), not(canMerge(ByOverseer, 2)), canStartHandoff(ByOverseer, 2) })
      .then(startHandoff(ByOverseer, 2, 8)).then(claim(1, 8)).then(openReview(8)).then(closeReview(8))
      .then(endTurn(1, 8, Done, false))
      .expect(and { not(canStartHandoff(ByOverseer, 2)), canMerge(ByOverseer, 2) })
      .then(mergePr(ByOverseer, 2))
      .expect(and { inv, overseerMergesReviewedHead })

  // Gap of segment 2 (WT-588) in the composition: a failed ack, then a crash. The answer goes to a second turn.
  run crashDoubleAnswerTest =
    init
      .then(createIssue(1, InScoping)).then(sync(1)).then(decideSighting(ByUser, 1, Scope, 2, 2))
      .then(claim(1, 2)).then(ask(2, 1, false)).then(endTurn(1, 2, Waiting, false))
      .then(answer(ByUser, 1)).then(resume(1, 2, false))
      .then(crash(1)).then(start(1)).then(heartbeatCheck(1, 2)).then(resume(1, 2, true))
      .expect(and { inv, not(answerGivenOnce) })

  // Gap: the user merges the PR while a Fix here turn of the dev run runs, and the turn opens a new PR on the watch. A
  // chat message resumes the done handoff run of the old PR, and its turn opens and closes a round on the new PR. The
  // merge check of the runner merges the new PR, which no handoff run of its own reviewed. The fix of the code: the
  // merge check takes only a handoff run of the current PR (reviewerRun in packages/runner/src/merge-check.ts).
  // The Fix here comes in the first turn of the dev run, so its wakeup is on the dev run before the handoff run exists.
  run runnerMergesNewPrTest =
    scoped
      .then(claim(1, 6)).then(record(1, 6, false)).then(commit(6)).then(openPr(6))
      .then(decideExtraction(ByUser, 1, FixAction)).then(endTurn(1, 6, Done, false))
      .then(queueHandoff(2, 7)).then(claim(1, 7)).then(openReview(7)).then(closeReview(7)).then(endTurn(1, 7, Done, false))
      .then(resume(1, 6, true))
      .then(mergePr(ByUser, 2)).then(openPr(6)).then(endTurn(1, 6, Done, false))
      .expect(and { inv, pr(2).status == PrOpen, at(7).forPr != pr(2).id, not(handoffDoneFor(2)) })
      .then(sendMessage(2)).then(resume(1, 7, true)).then(openReview(7)).then(closeReview(7)).then(endTurn(1, 7, Done, false))
      .expect(and { inv, roundAtHead(2), reviewerDone(2), not(handoffDoneFor(2)), canMerge(ByRunner, 2) })
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, pr(2).mergedBy == ByRunner, not(runnerMergesAfterHandoff) })

  // --- Witnesses of the claim, the handoff queue and the merge check ------------------------------

  // The store still has the issue in Todo while Linear has it In Review, so insertRun takes a dev run
  // (requireDevStatus reads the store). The claim reads Linear and fails the run with no turn.
  run staleDevQueuedTest =
    prOpen
      .expect(iss(1).cache == Todo)
      .then(startRun(2, 7, DevRun))
      .expect(and { inv, not(inReviewNoQueuedDev) })
      .then(claim(1, 7))
      .expect(and { inv, at(7).status == Failed, not(at(7).inTurn), noDevTurnInReview })

  // The send of the replies of an answer run pushes a new head after the round of the handoff. The runner does not
  // merge it.
  run sendRepliesPushTest =
    handedOff
      .expect(canMerge(ByRunner, 2))
      .then(startRun(2, 8, Answer)).then(claim(1, 8)).then(saveReplies(8)).then(endTurn(1, 8, Done, false))
      .then(sendReplies(2))
      .expect(and { inv, not(canMerge(ByRunner, 2)), canMerge(ByUser, 2) })

  // A chat turn on the done handoff run that pushes and opens no new round: the runner does not merge the new head.
  run handoffChatPushTest =
    handedOff
      .then(sendMessage(2)).then(resume(1, 7, true)).then(pushBranch(7)).then(endTurn(1, 7, Done, false))
      .expect(and { inv, at(7).status == Done, not(canMerge(ByRunner, 2)) })

  // The merge check waits while a question of the watch waits. The open question of a stopped run does not wait, so
  // the runner merges.
  run runnerMergesPastStoppedQuestionTest =
    handedOff
      .then(startRun(2, 8, Answer)).then(claim(1, 8)).then(ask(8, 2, true)).then(endTurn(1, 8, Waiting, false))
      .expect(and { inv, watchAsks(2), not(canMerge(ByRunner, 2)) })
      .then(stop(8))
      .expect(and { inv, at(8).stopped, hasOpenQuestion(w, 8), quiet(2), roundAtHead(2), not(watchAsks(2)), canMerge(ByRunner, 2) })
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, pr(2).status == PrMerged, pr(2).mergedBy == ByRunner })

  // The merge check reads only the newest round. A second handoff opens a round and fails before its close: the round
  // of the first handoff still covers the head, but the runner does not merge.
  run runnerReadsNewestRoundTest =
    handedOff
      .then(startHandoff(ByUser, 2, 8)).then(claim(1, 8)).then(openReview(8)).then(endTurn(1, 8, Failed, false))
      .expect(and { inv, quiet(2), pr(2).reviewedAt > pr(2).pushedAt, not(canMerge(ByRunner, 2)) })

  // A turn that opens the PR and then hands back makes no handoff due (handoffDue in turns.ts).
  run handBackNoHandoffTest =
    scoped
      .then(claim(1, 6)).then(commit(6)).then(openPr(6)).then(handBack(6)).then(endTurn(1, 6, Done, false))
      .expect(and { inv, iss(1).linear == InScoping, not(pr(2).handoffDue), at(7).status == NoRun })

  // The dev run opens the PR, and a chat turn hands back before the runner queues the handoff. The issue is in
  // Scoping, so the runner skips the handoff.
  run handBackSkipsHandoffTest =
    prOpen
      .then(sendMessage(2)).then(resume(1, 6, true)).then(handBack(6)).then(endTurn(1, 6, Done, false))
      .expect(pr(2).handoffDue)
      .then(queueHandoff(2, 7))
      .expect(and { inv, iss(1).linear == InScoping, at(7).status == NoRun, pr(2).autoHandoffs == 0 })

  // A message to the done handoff run after the user merged the PR: the resume reads the PR, acks the message and
  // starts no turn. The run stays done.
  run handoffResumeOnMergedPrTest =
    handedOff
      .then(mergePr(ByUser, 2)).then(sendMessage(2)).then(resume(1, 7, true))
      .expect(and { inv, not(at(7).inTurn), at(7).status == Done, pending(w).forall(k => k.runId != 7) })

  // The user starts an answer run on a closed PR: insertRun takes it, and the claim fails it with no turn. The user
  // can also start a handoff run there.
  run answerOnClosedPrTest =
    prOpen
      .then(closePr(2))
      .expect(canStartHandoff(ByUser, 2))
      .then(startRun(2, 7, Answer)).then(claim(1, 7))
      .expect(and { inv, at(7).status == Failed, not(at(7).inTurn) })

  // The user sends a message to the done dev run, and the handoff run fails. The chat turn on the dev run calls no
  // open_pr and ends done: the runner queues a second handoff of the PR, as a failed handoff run does not count
  // after a dev run.
  run handoffAgainAfterFailedHandoffTest =
    prOpen
      .then(sendMessage(2)).then(queueHandoff(2, 7)).then(claim(1, 7)).then(endTurn(1, 7, Failed, false))
      .then(resume(1, 6, true)).then(endTurn(1, 6, Done, false))
      .expect(pr(2).handoffDue)
      .then(queueHandoff(2, 8))
      .expect(and { inv, at(8).kind == Handoff, at(8).status == Queued, pr(2).autoHandoffs == 2 })

  // The handoff run fails, and the runner queues a second handoff after a chat turn of the dev run. Then a chat message
  // resumes the failed handoff run: it is not failed now, but it failed once, and the second handoff stays in the rule.
  run resumedFailedHandoffTest =
    prOpen
      .then(sendMessage(2)).then(queueHandoff(2, 7)).then(claim(1, 7)).then(endTurn(1, 7, Failed, false))
      .then(sendMessage(2)).then(resume(1, 6, true)).then(endTurn(1, 6, Done, false))
      .then(queueHandoff(2, 8)).then(claim(1, 8)).then(endTurn(1, 8, Done, false))
      .then(resume(1, 7, true))
      .expect(and { inv, at(7).status == Running, at(7).failedOnce, pr(2).autoHandoffs == 2 })

  // The handoff run closes its round at the head, then its turn fails, as after a crash. The merge check of the runner
  // does not merge: the reviewer run of the round failed. The user can still merge. A chat turn resumes the run and
  // ends it done: the next merge check merges.
  run runnerHoldsAfterFailedHandoffTest =
    prOpen
      .then(queueHandoff(2, 7)).then(claim(1, 7)).then(openReview(7)).then(closeReview(7)).then(endTurn(1, 7, Failed, false))
      .expect(and { inv, at(7).status == Failed, quiet(2), roundAtHead(2), not(canMerge(ByRunner, 2)), canMerge(ByUser, 2) })
      .then(sendMessage(2)).then(resume(1, 7, true)).then(endTurn(1, 7, Done, false))
      .expect(canMerge(ByRunner, 2))
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, runnerMergesAfterHandoff })

  // Gap: the answer run saves its replies, and the handoff run opens its round. The user sends the replies while the
  // round is open, and the send pushes a new head. close_review takes each head, so the round covers the new head,
  // and the merge check of the runner merges it.
  run sendDuringRoundTest =
    prOpen
      .then(startRun(2, 7, Answer)).then(claim(1, 7)).then(saveReplies(7)).then(endTurn(1, 7, Done, false))
      .then(queueHandoff(2, 8)).then(claim(1, 8)).then(openReview(8))
      .then(sendReplies(2))
      .expect(and { inv, pr(2).sentInRound })
      .then(closeReview(8)).then(endTurn(1, 8, Done, false))
      .expect(canMerge(ByRunner, 2))
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, runnerMergesReviewedHead, not(runnerMergesNoSendInRound) })
}
