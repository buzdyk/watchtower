// Segment 4: the implementation run. A dev run takes a Todo issue to a PR, or hands it back to Scoping.
//
// Models: the start of a dev run by the user or the overseer, the order of the dev runs (ADR 0018, ADR 0020), the
// claim, the live status check, the hold and the stack, the hold check of the queue, the sync of the issue
// store, the agent turn (edit, commit, git push, open_pr, hand_back), the end of the turn, and a chat turn on
// a done or failed dev run. A Fix here of an extraction is a user message to the latest run of the watch: the
// chat turn of userMessage. Watch 1 is a chat, and gets no dev run. Watches 3 and 4 have the same issue, so
// the model has two watches on one issue. The model keeps the run check of the api on the issue, and leaves
// out the check of one open watch on each issue (requireNoOpenWatch).
// Leaves out: the questions and the processes (segments 1 and 2): one runner, and no stop, crash or usage
// limit. The handoff after a dev run and the merge (segment 3). Extractions (segment 5): the Dev link of an
// extraction starts a dev run with no status check (insertRun). An open_pr call that fails after the push.
// The primary checkout: a branch exists on origin. The time of the sync: a sync is one step.
// The worktree of the issue (.worktrees/<key>): the model keeps the changes and the commits on the run, so a
// new dev run starts with no changes and no commits. In the code it takes the worktree of the earlier run, with
// its changes and commits. An error after the make of the worktree: the code keeps the branch, so a later run
// takes its base and is not held. The model holds such a run more often than the code, and breaks no rule.
// Maps to the code (packages/runner/src unless named):
//   startDev     POST /watches/:id/runs {"kind":"implementation"} (startRun in packages/api/src/routes/watches.ts),
//                and POST /runs (packages/api/src/routes/runs.ts). requireDevStatus: the issue store has the
//                issue in DEV_STATUSES (Todo or In Progress, packages/contract/src/schemas.ts). insertRun:
//                requireChatFits, and requireNoActiveRun on the issue and on the watch.
//   startOther   insertRun of a scoping run on the issue: the same run checks, and no status check.
//   claim        POST /runs/claim (runs.ts): a queued run with an empty heldBy. The model leaves out the
//                order of the claim (the oldest first).
//   begin        work() (packages/runner/src/claim.ts): the live Linear status must be in DEV_STATUSES, else
//                the run fails. Then order.of with atClaim (orderOf in packages/runner/src/order.ts, pickOrder):
//                a held run goes back to the queue with heldBy. Else the run keeps its branch and its base,
//                ensureWorktree makes the worktree, and the issue goes to In Progress. ok false: an error
//                before the turn fails the run.
//   holdCheck    holdQueued() (claim.ts) with order.check(): the copy of the blockers in the api. A held run
//                stays held while the last sync is not newer than the hold (updatedAt), or the copy does not
//                have the issue.
//   blockerDev   a dev run of a blocker is queued, or ends: the runs of the blocker in the api (blockerRuns in
//                order.ts).
//   sync         the sync of the issue store (packages/runner/src/sync.ts): the copy takes Linear.
//   edit, commit the agent changes files in its worktree and commits on its branch.
//   gitPush      git push from Bash: the push gate (checkGit in packages/runner/src/gate.ts) blocks it.
//   openPr       open_pr (createIssueTools in packages/runner/src/issue-tools.ts): no uncommitted changes and a
//                commit ahead of the base, else an error. Then the push of the branch of the run, the PR into
//                the base (onOrigin of r.base, else main), setPr of the watch, prUrl of the run, In Review.
//   handBack     hand_back (issue-tools.ts): the issue goes to Scoping, and stopAfterHandBack ends the turn.
//   endTurn      the end of turn() (agent-turn.ts) and run() (turns.ts): a chat turn on a failed dev run that
//                is not fixed stays failed. Else missingPr (agent-turn.ts): a dev run with no PR and no hand back
//                fails. err: the turn ended with an error.
//   userMessage  addUserMessage (packages/api/src/routes/messages.ts): a chat-reply wakeup for the latest run of
//                the watch with a session. resume() (poll.ts): the change to running checks the watch and the active runs
//                (PATCH /runs/:id), and sets chatBefore.
//   markDone     POST /watches/:id/done with the checks of the base.
module implementation {
  import base.* from "./base"

  var w: World

  // Each issue is in Todo in Linear, and the issue store does not have it yet.
  action init = w' = { ...emptyWorld, issues: ISSUES.mapBy(_ => { ...noIssue, linear: Todo }) }

  // The watches with an issue. Watch 1 is a chat.
  pure val DEV_WATCHES = Set(2, 3, 4)
  pure val issueOf: int -> int = Map(1 -> 0, 2 -> 1, 3 -> 2, 4 -> 2)
  // The "blocked by" relations in Linear. Blocker 3 is in another team.
  pure val blockedBy: int -> Set[int] = Map(1 -> Set(1), 2 -> Set(1, 2, 3))
  pure val OTHER_TEAM = Set(3)
  // DEV_STATUSES in packages/contract/src/schemas.ts.
  pure val DEV_STATUSES = Set(Todo, InProgress)
  // The branch main. Each other branch has the id of its issue or of its blocker.
  pure val MAIN = 0

  // --- Reads -------------------------------------------------------------------------------------

  pure def runIssue(r: int): int = issueOf.get(runWatch.get(r))
  pure def issueRuns(i: int): Set[int] = RUNS.filter(r => runIssue(r) == i)
  pure def activeOfIssue(x: World, i: int): Set[int] = issueRuns(i).filter(r => isActive(x.runs.get(r).status))

  def at(r: int): Run = w.runs.get(r)
  def issue(i: int): IssueStatus = w.issues.get(i).linear
  def isDev(r: int): bool = at(r).kind == Implementation and at(r).status != NoRun
  // A turn of the agent of a dev run that did not hand back. A hand back stops the turn.
  def inDevTurn(r: int): bool = at(r).inTurn and at(r).kind == Implementation and not(at(r).turnHandedBack)

  // onOrigin: the base when origin has its branch, else main.
  pure def onOrigin(x: World, base: int): int = if (base != MAIN and x.blockers.get(base).branch) base else MAIN

  // The order of a dev run (orderOf and pickOrder in order.ts): its base and the blockers that hold it. open
  // gives the blockers that the read takes as open: Linear at the claim, the copy in the check of the queue.
  // An earlier dev run of the issue made its branch: the run takes its base, and is never held. An open blocker
  // with an active dev run and no branch on origin holds the run (ADR 0020). The api gives its runs to both reads.
  pure def orderOf(x: World, r: int, open: int -> bool): (int, Set[int]) = {
    val i = runIssue(r)
    if (x.issueBranch.get(i) >= 0) (onOrigin(x, x.issueBranch.get(i)), Set())
    else {
      val team = blockedBy.get(i).filter(b => not(OTHER_TEAM.contains(b)) and open.get(b))
      val based = team.filter(b => x.blockers.get(b).branch)
      val coming = team.filter(b => x.blockerActive.get(b) and not(x.blockers.get(b).branch))
      if (coming.size() > 0) (MAIN, if (based.size() > 1) coming.union(based) else coming)
      else if (based.size() == 0) (MAIN, Set())
      else if (based.size() == 1) (based.fold(MAIN, (_a, b) => b), Set())
      else (MAIN, based)
    }
  }
  def liveOrder(r: int): (int, Set[int]) = orderOf(w, r, BLOCKERS.mapBy(b => w.blockers.get(b).open))
  def copyOrder(r: int): (int, Set[int]) = orderOf(w, r, w.blockerCopy)

  // The latest run of the watch: it gets the chat messages.
  def latest(r: int): bool = runsOf(runWatch.get(r)).forall(o => o == r or w.runs.get(o).status == NoRun or w.runs.get(o).createdAt < at(r).createdAt)

  // --- Writes ------------------------------------------------------------------------------------

  pure def setIssue(x: World, i: int, s: IssueStatus): World = { ...x, issues: x.issues.setBy(i, y => { ...y, linear: s }) }

  // --- The api -----------------------------------------------------------------------------------

  // insertRun: no active run of the issue, and none in the watch. requireNotDone and requireChatFits.
  def canInsert(watch: int): bool = and {
    DEV_WATCHES.contains(watch),
    not(w.watchDone.get(watch)),
    activeRuns(w, watch).size() == 0,
    activeOfIssue(w, issueOf.get(watch)).size() == 0,
  }
  // requireDevStatus reads the issue store, not Linear.
  def canStartDev(watch: int): bool = canInsert(watch) and DEV_STATUSES.contains(w.issues.get(issueOf.get(watch)).cache)

  pure def queue(x: World, r: int, kind: RunKind): World =
    setRun(x, r, _ => { ...noRun, status: Queued, kind: kind, createdAt: x.clock })

  // The user or the overseer starts a dev run.
  action startDev(watch: int, r: int): bool = all {
    canStartDev(watch),
    runWatch.get(r) == watch,
    at(r).status == NoRun,
    w' = queue(w, r, Implementation).tick(),
  }

  // A scoping run on the issue: it takes the issue and the watch, as a dev run does.
  action startOther(watch: int, r: int): bool = all {
    canInsert(watch),
    runWatch.get(r) == watch,
    at(r).status == NoRun,
    w' = queue(w, r, Scoping).tick(),
  }

  // The claim skips a held run.
  def canClaim(r: int): bool = at(r).status == Queued and at(r).heldBy == Set()
  action claim(r: int): bool = all {
    canClaim(r),
    // A dev run first gets its order and its worktree in begin. A scoping run starts its turn.
    w' = setRun(w, r, x => { ...x, status: Running, inTurn: x.kind != Implementation, claimedHeld: x.heldBy != Set() }).tick(),
  }

  action endOther(r: int, s: RunStatus): bool = all {
    at(r).inTurn,
    at(r).kind != Implementation,
    Set(Done, Failed).contains(s),
    w' = setRun(w, r, x => { ...x, status: s, inTurn: false }).tick(),
  }

  action markDone(watch: int): bool = all {
    not(w.watchDone.get(watch)),
    not(doneBlocked(w, watch)),
    w' = { ...w, watchDone: w.watchDone.set(watch, true) }.tick(),
  }

  // --- The runner --------------------------------------------------------------------------------

  // A claimed dev run before its turn: running, with no turn and no session yet.
  def claimedDev(r: int): bool = at(r).kind == Implementation and at(r).status == Running and not(at(r).inTurn) and not(at(r).session)

  // The live status check at the claim: Linear decides, not the issue store.
  def liveDevStatus(r: int): bool = DEV_STATUSES.contains(issue(runIssue(r)))

  action begin(r: int, ok: bool): bool = {
    val i = runIssue(r)
    val order = liveOrder(r)
    all {
      claimedDev(r),
      if (not(liveDevStatus(r))) w' = setRun(w, r, x => { ...x, status: Failed }).tick()
      else if (order._2 != Set()) w' = setRun(w, r, x => { ...x, status: Queued, heldBy: order._2 }).tick()
      else if (not(ok)) w' = setRun(w, r, x => { ...x, status: Failed }).tick()
      else {
        // An issue with a branch keeps its base, so only an issue with no branch can wait for a blocker.
        val coming = w.issueBranch.get(i) < 0 and blockedBy.get(i).exists(b => and {
          not(OTHER_TEAM.contains(b)), w.blockers.get(b).open, w.blockerActive.get(b), not(w.blockers.get(b).branch),
        })
        val y = setRun(w, r, x => {
          ...x, inTurn: true, session: true, base: order._1, startedHeld: order._2 != Set(), startedOnComing: coming,
        })
        w' = setIssue({ ...y, issueBranch: y.issueBranch.set(i, order._1) }, i, InProgress).tick()
      },
    }
  }

  // The check of the queue writes heldBy only when it changes.
  def checkedHold(r: int): Set[int] = {
    val x = at(r)
    if (w.issueBranch.get(runIssue(r)) >= 0) Set()
    else if (x.heldBy != Set() and w.lastSync <= x.updatedAt) x.heldBy
    // Only the Dev link of an extraction (segment 5) queues a dev run on an issue that the copy does not
    // have. In this segment, the branch is not reachable.
    else if (w.issues.get(runIssue(r)).cache == NoIssue) x.heldBy
    else copyOrder(r)._2
  }
  action holdCheck(r: int): bool = all {
    at(r).kind == Implementation,
    at(r).status == Queued,
    checkedHold(r) != at(r).heldBy,
    w' = setRun(w, r, x => { ...x, heldBy: checkedHold(r) }).tick(),
  }

  action sync: bool = all {
    w' = { ...w, issues: ISSUES.mapBy(i => { ...w.issues.get(i), cache: w.issues.get(i).linear }), blockerCopy: BLOCKERS.mapBy(b => w.blockers.get(b).open), lastSync: w.clock }.tick(),
  }

  // --- Linear and GitHub -------------------------------------------------------------------------

  // The user moves the issue in Linear.
  action moveIssue(i: int, s: IssueStatus): bool = all {
    s != NoIssue,
    w' = setIssue(w, i, s).tick(),
  }

  // A blocker closes or opens in Linear, and its branch comes to origin or goes.
  action changeBlocker(b: int, v: Blocker): bool = all {
    w.blockers.get(b) != v,
    w' = { ...w, blockers: w.blockers.set(b, v) }.tick(),
  }

  // A dev run of a blocker becomes active, or ends. The model leaves out its watch and its issue.
  action blockerDev(b: int, a: bool): bool = all {
    w.blockerActive.get(b) != a,
    w' = { ...w, blockerActive: w.blockerActive.set(b, a) }.tick(),
  }

  // --- The agent ---------------------------------------------------------------------------------

  action edit(r: int): bool = all {
    inDevTurn(r),
    w' = setRun(w, r, x => { ...x, dirty: true }).tick(),
  }

  action commit(r: int): bool = all {
    inDevTurn(r),
    at(r).dirty,
    w' = setRun(w, r, x => { ...x, dirty: false, ahead: true }).tick(),
  }

  // The push gate blocks each git push from Bash in a dev run. Only open_pr pushes.
  pure def bashPushAllowed(k: RunKind): bool = false
  action gitPush(r: int, branch: int): bool = all {
    inDevTurn(r),
    bashPushAllowed(at(r).kind),
    w' = setRun(w, r, x => { ...x, pushed: x.pushed.union(Set(branch)) }).tick(),
  }

  // open_pr pushes only the branch of the run.
  def canOpenPr(r: int): bool = not(at(r).dirty) and at(r).ahead
  action openPr(r: int): bool = {
    val i = runIssue(r)
    val watch = runWatch.get(r)
    all {
      inDevTurn(r),
      if (not(canOpenPr(r))) w' = setRun(w, r, x => { ...x, turnPr: PrError }).tick()
      else {
        val y = setRun(w, r, x => { ...x, pushed: x.pushed.union(Set(i)), prUrl: true, prInto: onOrigin(w, x.base), turnPr: PrOk })
        val z = if (y.prs.get(watch).status == PrOpen) y else { ...y, prs: y.prs.set(watch, { ...noPr, status: PrOpen, id: w.clock }) }
        w' = setIssue(z, i, InReview).tick()
      },
    }
  }

  action handBack(r: int): bool = all {
    inDevTurn(r),
    w' = setIssue(setRun(w, r, x => { ...x, handedBack: true, turnHandedBack: true }), runIssue(r), InScoping).tick(),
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
  action endTurn(r: int, err: bool): bool = all {
    at(r).inTurn,
    at(r).kind == Implementation,
    w' = setRun(w, r, x => { ...x, status: outcome(x, err), inTurn: false, chatBefore: NoRun, turnPr: NoCall, turnHandedBack: false }).tick(),
  }

  // --- The user ----------------------------------------------------------------------------------

  // A user message, or the message of a Fix here, resumes the latest run of the watch when it has a session.
  // The change to running needs a watch that is not done, and no other active run. In the model, each watch has
  // one issue, so the check of the issue also covers the check of the watch.
  def canChat(r: int): bool = {
    val watch = runWatch.get(r)
    and {
      isDev(r),
      Set(Done, Failed).contains(at(r).status),
      at(r).session,
      latest(r),
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).size() == 0,
      activeOfIssue(w, runIssue(r)).size() == 0,
    }
  }
  action userMessage(r: int): bool = all {
    canChat(r),
    w' = setRun(w, r, x => { ...x, status: Running, inTurn: true, chatBefore: x.status, turnPr: NoCall, turnHandedBack: false }).tick(),
  }

  // The runs that step picks from: each run that exists, and the first free run of each watch.
  def pickable: Set[int] = RUNS.filter(x => at(x).status != NoRun).union(
    DEV_WATCHES.map(watch => runsOf(watch).filter(x => at(x).status == NoRun).fold(0, (a, b) => if (a == 0 or b < a) b else a))
  ).exclude(Set(0))

  // step picks a run that exists more often, so that the random traces reach the PR and the chat turns.
  action step = {
    nondet watch = DEV_WATCHES.oneOf()
    nondet r = pickable.oneOf()
    nondet i = ISSUES.oneOf()
    nondet b = BLOCKERS.oneOf()
    nondet ok = Bool.oneOf()
    nondet err = Bool.oneOf()
    nondet s = Set(Done, Failed).oneOf()
    nondet st = Set(Backlog, InScoping, Todo, InProgress, InReview, IssueDone, IssueCanceled).oneOf()
    nondet v = Set({ open: true, branch: true }, { open: true, branch: false }, { open: false, branch: true }, { open: false, branch: false }).oneOf()
    nondet branch = Set(MAIN, 1, 2).oneOf()
    any {
      startDev(watch, r), startOther(watch, r), claim(r), endOther(r, s), markDone(watch),
      begin(r, ok), holdCheck(r),
      sync, moveIssue(i, st), changeBlocker(b, v), blockerDev(b, ok),
      edit(r), commit(r), gitPush(r, branch), openPr(r), handBack(r), endTurn(r, err), userMessage(r),
    }
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // At most one active run for an issue (runs_active_issue_unique).
  val oneActivePerIssue = ISSUES.forall(i => activeOfIssue(w, i).size() <= 1)

  // A dev run never pushes main. It pushes only the branch of its issue.
  val devNeverPushesMain = RUNS.forall(r => at(r).kind == Implementation implies not(at(r).pushed.contains(MAIN)))
  val devPushesOwnBranch = RUNS.forall(r => at(r).kind == Implementation implies at(r).pushed.subseteq(Set(runIssue(r))))

  // A dev run ends done only with a PR or a hand back.
  val doneHasPrOrHandBack = RUNS.forall(r => (isDev(r) and at(r).status == Done) implies (at(r).prUrl or at(r).handedBack))

  // A held run does not start: only a queued run is held, the claim does not take it, and no dev run starts
  // while Linear holds it.
  val heldDoesNotStart = RUNS.forall(r => and {
    at(r).heldBy != Set() implies at(r).status == Queued,
    not(at(r).claimedHeld),
    not(at(r).startedHeld),
  })

  // No dev run starts while an open blocker in its team has an active dev run and no branch on origin (ADR 0020).
  val notStartedOnComing = RUNS.forall(r => not(at(r).startedOnComing))

  // A stacked dev run starts off the branch of a blocker of its issue in its team.
  val stackedOnBlocker = RUNS.forall(r => (isDev(r) and at(r).base != MAIN) implies
    (blockedBy.get(runIssue(r)).contains(at(r).base) and not(OTHER_TEAM.contains(at(r).base))))

  // The PR of a dev run goes into its base, or into main when origin does not have the base.
  val prIntoBase = RUNS.forall(r => at(r).prUrl implies (at(r).prInto == at(r).base or at(r).prInto == MAIN))

  val inv = and {
    baseRules(w),
    oneActivePerIssue,
    devNeverPushesMain,
    devPushesOwnBranch,
    doneHasPrOrHandBack,
    heldDoesNotStart,
    notStartedOnComing,
    stackedOnBlocker,
    prIntoBase,
  }

  // --- Witnesses ---------------------------------------------------------------------------------

  // Todo, In Progress, In Review: the agent commits, open_pr pushes the branch, and the run ends done.
  run reviewPathTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .expect(and { issue(1) == InProgress, at(2).inTurn, at(2).base == MAIN })
      .then(edit(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Done, issue(1) == InReview, at(2).pushed == Set(1), w.prs.get(2).status == PrOpen })

  // Todo, In Progress, Scoping: the agent hands back, and the run ends done with no PR. The api then refuses a
  // dev run on the issue.
  run handBackTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(handBack(2))
      .expect(not(inDevTurn(2)))
      .then(endTurn(2, true))
      .then(sync)
      .expect(and { inv, at(2).status == Done, not(at(2).prUrl), issue(1) == InScoping, not(canStartDev(2)) })

  // A dev run ends with no PR and fails. A chat turn opens the PR and fixes it.
  run chatFixesTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(edit(2)).then(endTurn(2, false))
      .expect(and { at(2).status == Failed, canChat(2) })
      .then(userMessage(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Done, issue(1) == InReview })

  // A chat turn that hands back also fixes the failed run.
  run chatHandsBackTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(endTurn(2, false))
      .then(userMessage(2)).then(handBack(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Done, issue(1) == InScoping })

  // A chat turn that opens no PR and does not hand back leaves the run failed. A failed open_pr also does.
  run chatNoFixTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(endTurn(2, false))
      .then(userMessage(2)).then(endTurn(2, false))
      .expect(at(2).status == Failed)
      .then(userMessage(2)).then(edit(2)).then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Failed, at(2).pushed == Set() })

  // Open item of WT-39: a failed dev run leaves the issue In Progress, with no active run. The api accepts a new
  // dev run on it.
  run failedStaysInProgressTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(endTurn(2, false)).then(sync)
      .expect(and { inv, at(2).status == Failed, issue(1) == InProgress, activeOfIssue(w, 1) == Set(), canStartDev(2) })

  // The api refuses a dev run while the issue store does not have the issue in Todo or In Progress. In Review
  // is refused too.
  run apiRefusesTest =
    init
      .expect(not(canStartDev(2)))
      .then(moveIssue(1, InReview)).then(sync)
      .expect(not(canStartDev(2)))
      .then(moveIssue(1, Todo))
      .expect(not(canStartDev(2)))
      .then(sync)
      .expect(and { inv, canStartDev(2) })

  // The issue store is one sync old. The claim reads Linear, and fails the run of an issue in Scoping.
  run liveStatusTest =
    init.then(sync)
      .then(startDev(2, 2)).then(moveIssue(1, InScoping)).then(claim(2)).then(begin(2, true))
      .expect(and { inv, at(2).status == Failed, not(at(2).session), issue(1) == InScoping })

  // Two open blockers with a branch hold the run. A close of a blocker frees it only after a sync, and the run
  // is then stacked on the branch of the other blocker.
  run holdTest =
    init.then(sync)
      .then(changeBlocker(1, { open: true, branch: true })).then(changeBlocker(2, { open: true, branch: true }))
      .then(startDev(3, 3)).then(claim(3)).then(begin(3, true))
      .expect(and { at(3).status == Queued, at(3).heldBy == Set(1, 2), issue(2) == Todo, not(canClaim(3)) })
      .then(changeBlocker(1, { open: false, branch: true }))
      .expect(checkedHold(3) == Set(1, 2))
      .then(sync).then(holdCheck(3))
      .expect(canClaim(3))
      .then(claim(3)).then(begin(3, true))
      .expect(and { inv, at(3).inTurn, at(3).base == 2, issue(2) == InProgress })

  // An open blocker with an active dev run and no branch on origin holds the run (ADR 0020). Its branch comes on
  // origin: after a sync, the check frees the run, and the claim stacks it on that branch.
  run activeBlockerTest =
    init.then(sync)
      .then(blockerDev(1, true))
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .expect(and { at(2).status == Queued, at(2).heldBy == Set(1), not(canClaim(2)) })
      .then(changeBlocker(1, { open: true, branch: true }))
      .expect(checkedHold(2) == Set(1))
      .then(sync).then(holdCheck(2))
      .expect(canClaim(2))
      .then(claim(2)).then(begin(2, true))
      .expect(and { inv, at(2).inTurn, at(2).base == 1 })

  // The dev run of the blocker ends with no branch on origin: the check frees the run, and it starts off main.
  run activeBlockerEndsTest =
    init.then(sync)
      .then(startDev(2, 2)).then(blockerDev(1, true))
      .then(holdCheck(2))
      .expect(and { at(2).heldBy == Set(1), not(canClaim(2)) })
      .then(blockerDev(1, false)).then(sync).then(holdCheck(2))
      .expect(canClaim(2))
      .then(claim(2)).then(begin(2, true))
      .expect(and { inv, at(2).inTurn, at(2).base == MAIN })

  // The claim holds the run from Linear while the copy is older. The check of the queue does not free the run
  // before a sync that is newer than the hold.
  run staleCopyTest =
    init
      .then(changeBlocker(1, { open: false, branch: true })).then(changeBlocker(2, { open: true, branch: true })).then(sync)
      .then(startDev(3, 3)).then(changeBlocker(1, { open: true, branch: true })).then(claim(3)).then(begin(3, true))
      .expect(and { at(3).heldBy == Set(1, 2), copyOrder(3)._2 == Set(), checkedHold(3) == Set(1, 2) })
      .then(sync)
      .expect(and { inv, checkedHold(3) == Set(1, 2) })

  // The check of the queue holds a free queued run from the copy, and the claim then skips it.
  run checkHoldsTest =
    init.then(sync)
      .then(startDev(3, 3))
      .then(changeBlocker(1, { open: true, branch: true })).then(changeBlocker(2, { open: true, branch: true }))
      .then(holdCheck(3))
      .expect(and { inv, at(3).heldBy == Set(1, 2), not(canClaim(3)) })

  // One open blocker with a branch stacks the run. Its PR goes into that branch, or into main when origin no
  // longer has it.
  run stackTest =
    init.then(sync)
      .then(changeBlocker(1, { open: true, branch: true }))
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .expect(at(2).base == 1)
      .then(edit(2)).then(commit(2)).then(openPr(2))
      .expect(at(2).prInto == 1)
      .then(endTurn(2, false))
      .then(userMessage(2)).then(changeBlocker(1, { open: false, branch: false }))
      .then(edit(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).prInto == MAIN, at(2).status == Done })

  // A blocker in another team does not hold the run and is no base.
  run otherTeamTest =
    init.then(sync)
      .then(changeBlocker(1, { open: true, branch: true })).then(changeBlocker(3, { open: true, branch: true }))
      .then(startDev(3, 3)).then(claim(3)).then(begin(3, true))
      .expect(and { inv, at(3).inTurn, at(3).base == 1 })

  // A later dev run of the issue takes the base of the earlier run that made the branch, and is not held
  // (ADR 0018).
  run earlierBranchTest =
    init.then(sync)
      .then(startDev(3, 3)).then(claim(3)).then(begin(3, true)).then(endTurn(3, false))
      .then(changeBlocker(1, { open: true, branch: true })).then(changeBlocker(2, { open: true, branch: true }))
      .then(startDev(3, 9)).then(claim(9)).then(begin(9, true))
      .expect(and { inv, at(9).inTurn, at(9).base == MAIN })

  // One active run for an issue: a run on the issue in watch 3 stops a run on it in watch 4.
  run oneRunPerIssueTest =
    init.then(sync)
      .then(startDev(3, 3))
      .expect(and { not(canInsert(4)), not(canStartDev(4)) })
      .then(claim(3)).then(begin(3, true)).then(endTurn(3, false))
      .then(startOther(4, 4))
      .expect(and { inv, not(canChat(3)), not(canStartDev(3)) })

  // The push gate blocks a git push from Bash. A failed open_pr pushes nothing, and the run fails.
  run gateTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(edit(2))
      .expect(and { not(bashPushAllowed(Implementation)), not(canOpenPr(2)) })
      .then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Failed, at(2).pushed == Set(), issue(1) == InProgress })

  // Fix here: the user message resumes the done dev run. The agent commits the fix, and open_pr pushes the
  // branch of the watch again.
  run fixHereTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(edit(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .then(userMessage(2)).then(edit(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Done, at(2).pushed == Set(1), w.prs.get(2).id == 6 })

  // A chat turn on a done dev run that opens no PR leaves it done.
  run chatOnDoneTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true))
      .then(edit(2)).then(commit(2)).then(openPr(2)).then(endTurn(2, false))
      .then(userMessage(2)).then(endTurn(2, false))
      .expect(and { inv, at(2).status == Done })

  // A chat message goes only to the latest run of the watch, and only when its agent has a session.
  run chatLatestTest =
    init.then(sync)
      .then(startDev(2, 2)).then(claim(2)).then(begin(2, true)).then(endTurn(2, false))
      .then(startDev(2, 6)).then(claim(6)).then(begin(6, false))
      .expect(and { inv, not(canChat(2)), not(canChat(6)) })
}
