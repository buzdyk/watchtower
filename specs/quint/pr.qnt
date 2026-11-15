// Segment 3: the PR stage. Handoff, merge runs, and the merge that ends a watch.
//
// Models: a dev run that ends done with a PR, the handoff that the runner queues after it
// (handoff_after_dev: auto), the merge runs that the runner queues when main moves (merge_main:
// conflicts), the merge of the PR by the user, the overseer or the merge check of the runner (ADR 0021), a PR
// that closes, the merged-PR check that ends the watch once, and a reopen.
// main moves at most 3 times, so that the state stays small.
// Leaves out: the questions and the processes (segments 1 and 2): one runner, and a turn is a claim and an
// end. The issue status, and a hand back. Stacked PRs. Extractions (segment 5), so Mark done has only the
// checks of the base. Of the merge rule: the checks of GitHub, the draft flag, the base, the hold paths, the
// open questions and auto_merge. The model takes them as passed, so the runner merges when the other rows
// pass. The verdict that the merge check stores changes no state of the model.
// Maps to the code (packages/runner/src unless named):
//   devDone         run() (turns.ts): the dev run ends done with the PR of open_pr. The watch takes the PR.
//   queueHandoff    queueHandoff() (turns.ts), after a dev run, or a merge run that ends done with changes of its own
//                   after the newest round (WT-590, ADR 0031). A merge with a conflict has the fix as changes of its own.
//                   A clean merge of main has none: the merge verdict passes its head, and no handoff is due. No handoff when the
//                   api stored a merge of the PR. After a dev run, no handoff when a handoff run that is not failed
//                   has an updatedAt at or after the open of the PR. After a merge run, only an active handoff run
//                   of the PR, one that ended done after the merge run, or one that handed back, until a later dev
//                   run ends done (ADR 0039), counts: the merge run pushed a head that no round covers (WT-715).
//                   The model leaves the hand back out. The last dev run must have ended done with the PR, and prState
//                   (github.ts) must give the PR open. A 409 of the create (another run is active) logs a line, and
//                   the next merge run that ends done tries again.
//   startHandoff    "Start handoff" on the watch page, or POST /watches/:id/runs {"kind":"handoff"}. The overseer
//                   starts one when the PR has no handoff run, or when no closed round covers the head.
//   startAnswer     "Answer review" on the watch page, or POST /runs {"kind":"answer"} (ADR 0025). The run
//                   pushes nothing and does not change the PR.
//   queueMerge      checkMerges() and queueMerge() (pr-flow.ts): a watch with no active run, whose PR is
//                   behind main and has a conflict, and no merge run of the watch for this commit of main. At
//                   most maxMergeRuns merge runs active. queueMergeAlways: merge_main always, also with no conflict.
//   mergePr         the merge on GitHub. The overseer merges only after a handoff run of the PR ends done,
//                   with no active run, when a closed round covers the head. ByRunner: the merge check
//                   (packages/runner/src/merge-check.ts and mergeVerdict in packages/contract/src/merge.ts) merges
//                   an open PR with no conflict of a watch that is not done and has no active run, when a closed
//                   review round covers the head.
//   checkMerged     endMergedWatch() (pr-flow.ts) and POST /watches/:id/merged (markMerged in
//                   packages/api/src/routes/watches.ts): the checks of Mark done, once for each PR.
module pr {
  import base.* from "./base"

  var w: World

  action init = w' = emptyWorld

  // maxMergeRuns of the runner.
  pure val MAX_MERGES = 2
  // The watches with a PR: watch 1 is a chat, and a chat opens no PR (ADR 0019).
  pure val PR_WATCHES = Set(2, 3, 4)

  // --- Reads -------------------------------------------------------------------------------------

  def pr(watch: int): Pr = w.prs.get(watch)
  def free(watch: int, r: int): bool = runWatch.get(r) == watch and w.runs.get(r).status == NoRun
  def quiet(watch: int): bool = activeRuns(w, watch).size() == 0 and not(w.watchDone.get(watch))

  // A handoff run that queueHandoff counts for the PR: not failed, and written at or after its open.
  def handoffCounted(watch: int): bool = runsOf(watch).exists(r => {
    val x = w.runs.get(r)
    x.kind == Handoff and x.status != NoRun and x.status != Failed and x.updatedAt >= pr(watch).id
  })

  // A handoff run of the PR that is still to come: queued or running, written at or after the open of the PR.
  def handoffComing(watch: int): bool = runsOf(watch).exists(r => {
    val x = w.runs.get(r)
    x.kind == Handoff and isActive(x.status) and x.updatedAt >= pr(watch).id
  })

  // The last dev run of the watch ended done with this PR: devDone gives the PR the clock of the end of the run.
  def devDoneFor(watch: int): bool = runsOf(watch).exists(r => {
    val x = w.runs.get(r)
    and {
      x.kind == DevRun,
      x.status == Done,
      x.updatedAt == pr(watch).id,
      runsOf(watch).forall(q => (w.runs.get(q).kind == DevRun and w.runs.get(q).status != NoRun) implies w.runs.get(q).updatedAt <= x.updatedAt),
    }
  })

  // A handoff run of this PR ended done.
  def handoffDoneFor(watch: int): bool =
    runsOf(watch).exists(r => w.runs.get(r).kind == Handoff and w.runs.get(r).status == Done and w.runs.get(r).forPr == pr(watch).id)

  // A closed review round covers the PR head. A handoff run closes its round last, at the PR head, after it marks
  // the PR ready. A merge run of the PR that ends done after it with changes of its own pushes a new head, so the
  // round does not cover it. A clean merge of main after it passes the merge verdict (ownCommits of mergeVerdict).
  def roundAtHead(watch: int): bool = runsOf(watch).exists(h => {
    val x = w.runs.get(h)
    and {
      x.kind == Handoff,
      x.status == Done,
      x.forPr == pr(watch).id,
      runsOf(watch).forall(m => {
        val y = w.runs.get(m)
        (y.kind == Merge and y.status == Done and y.ownChanges and y.forPr == pr(watch).id) implies y.updatedAt < x.updatedAt
      }),
    }
  })

  def activeMerges: int = RUNS.filter(r => w.runs.get(r).kind == Merge and isActive(w.runs.get(r).status)).size()

  // --- Writes ------------------------------------------------------------------------------------

  pure def setPr(x: World, watch: int, f: Pr => Pr): World = { ...x, prs: x.prs.setBy(watch, f) }

  pure def queue(x: World, r: int, kind: RunKind): World =
    setRun(x, r, _ => { ...noRun, status: Queued, kind: kind, baseSha: x.mainSha, forPr: x.prs.get(runWatch.get(r)).id })

  // --- The runs ----------------------------------------------------------------------------------

  // The user or the overseer starts a dev run.
  action startDev(watch: int, r: int): bool = all {
    PR_WATCHES.contains(watch),
    free(watch, r),
    quiet(watch),
    w' = queue(w, r, DevRun).tick(),
  }

  action claim(r: int): bool = all {
    w.runs.get(r).status == Queued,
    w' = setRun(w, r, x => { ...x, status: Running, inTurn: true }).tick(),
  }

  // The dev run ends done with a new PR, behind main or not, with a conflict or not.
  action devDone(r: int, behind: bool, conflicts: bool): bool = {
    val watch = runWatch.get(r)
    all {
      w.runs.get(r).kind == DevRun,
      w.runs.get(r).inTurn,
      behind or not(conflicts),
      val y = setRun(w, r, x => { ...x, status: Done, inTurn: false })
      w' = setPr(y, watch, _ => { ...noPr, status: PrOpen, id: w.clock, behind: behind, conflicts: conflicts, handoffDue: true }).tick(),
    }
  }

  // A handoff, merge or answer run ends, or a dev run fails. A merge run that ends done brings the PR up to
  // main. With a conflict, its fix is a change of its own, and the runner then queues the handoff of the PR (WT-590).
  // A clean merge has no change of its own, and no handoff is due (ADR 0031).
  action endRun(r: int, s: RunStatus): bool = {
    val x = w.runs.get(r)
    val watch = runWatch.get(r)
    val merged = x.kind == Merge and s == Done and pr(watch).conflicts
    all {
      x.inTurn,
      Set(Done, Failed).contains(s),
      x.kind != DevRun or s == Failed,
      val y = setRun(w, r, z => { ...z, status: s, inTurn: false, ownChanges: merged })
      val z = if (merged) setPr(y, watch, p => { ...p, handoffDue: true, dueByMerge: true, mergePushes: p.mergePushes + 1 }) else y
      w' = (if (x.kind == Merge and s == Done and pr(watch).status == PrOpen) setPr(z, watch, p => { ...p, behind: false, conflicts: false }) else z).tick(),
    }
  }

  // The runner queues the handoff after the dev run, and after a merge run that ends done. A 409 leaves the PR
  // with no handoff until the next merge run ends done. After a merge run, only a handoff run that is still to come,
  // or a done handoff run after the merge run (its round covers the head), counts. The last dev run must have ended
  // done with the PR, and the PR must be open on GitHub.
  def handoffSkipped(watch: int): bool = or {
    pr(watch).mergedSeen,
    if (pr(watch).dueByMerge)
      handoffComing(watch) or roundAtHead(watch) or not(devDoneFor(watch)) or pr(watch).status != PrOpen
    else handoffCounted(watch),
  }
  action queueHandoff(watch: int, r: int): bool = all {
    pr(watch).handoffDue,
    free(watch, r),
    val y = setPr(w, watch, p => { ...p, handoffDue: false, dueByMerge: false })
    w' = (if (not(handoffSkipped(watch)) and quiet(watch)) queue(setPr(y, watch, p => { ...p, autoHandoffs: p.autoHandoffs + 1 }), r, Handoff) else y).tick(),
  }

  // The user, or the overseer when the PR has no handoff run or no closed round covers the head, starts the handoff.
  // quiet: the watch has no active run, so no queued handoff run.
  def canStartHandoff(d: Answerer, watch: int): bool = and {
    pr(watch).status == PrOpen,
    quiet(watch),
    d == ByUser or not(handoffCounted(watch)) or not(roundAtHead(watch)),
  }
  action startHandoff(d: Answerer, watch: int, r: int): bool = all {
    canStartHandoff(d, watch),
    free(watch, r),
    w' = queue(w, r, Handoff).tick(),
  }

  // The user starts an answer run on the open PR. It does not count as a handoff.
  action startAnswer(watch: int, r: int): bool = all {
    pr(watch).status == PrOpen,
    quiet(watch),
    free(watch, r),
    w' = queue(w, r, Answer).tick(),
  }

  def canQueueMerge(watch: int): bool = and {
    pr(watch).status == PrOpen,
    pr(watch).behind,
    pr(watch).conflicts,
    quiet(watch),
    activeMerges < MAX_MERGES,
    not(runsOf(watch).exists(r => w.runs.get(r).kind == Merge and w.runs.get(r).status != NoRun and w.runs.get(r).baseSha == w.mainSha)),
  }
  action queueMerge(watch: int, r: int): bool = all {
    canQueueMerge(watch),
    free(watch, r),
    w' = queue(w, r, Merge).tick(),
  }
  // merge_main always: the PR is behind main, with a conflict or not. With no conflict, the merge is clean.
  action queueMergeAlways(watch: int, r: int): bool = all {
    pr(watch).status == PrOpen,
    pr(watch).behind,
    quiet(watch),
    activeMerges < MAX_MERGES,
    not(runsOf(watch).exists(r2 => w.runs.get(r2).kind == Merge and w.runs.get(r2).status != NoRun and w.runs.get(r2).baseSha == w.mainSha)),
    free(watch, r),
    w' = queue(w, r, Merge).tick(),
  }

  // main moves: each open PR is behind it, some with a conflict.
  action mainMoves(conflicted: Set[int]): bool = all {
    w.mainSha < 4,
    val y = PR_WATCHES.fold(w, (x, watch) =>
      if (x.prs.get(watch).status == PrOpen) setPr(x, watch, p => { ...p, behind: true, conflicts: p.conflicts or conflicted.contains(watch) }) else x)
    w' = { ...y, mainSha: w.mainSha + 1 }.tick(),
  }

  // --- GitHub, the user and the overseer -------------------------------------------------------------

  // The runner merges only when the merge rule gives merge: the watch is not done and has no active run, and a
  // closed round covers the head. The overseer also needs a closed round at the head: it reads the newest round of
  // the PR live (GET /reviews, the oversee skill).
  def canMerge(d: Answerer, watch: int): bool = and {
    pr(watch).status == PrOpen,
    not(pr(watch).conflicts),
    if (d == ByRunner) quiet(watch) and roundAtHead(watch)
    else d == ByUser or (d == ByOverseer and handoffDoneFor(watch) and roundAtHead(watch) and activeRuns(w, watch).size() == 0),
  }
  action mergePr(d: Answerer, watch: int): bool = all {
    canMerge(d, watch),
    w' = setPr(w, watch, p => { ...p, status: PrMerged, mergedBy: d, mergedAfterHandoff: handoffDoneFor(watch),
      mergedAtRound: roundAtHead(watch) }).tick(),
  }

  action closePr(watch: int): bool = all {
    pr(watch).status == PrOpen,
    w' = setPr(w, watch, p => { ...p, status: PrClosed }).tick(),
  }

  // The runner sees the merge. The checks of Mark done keep the watch open, and a later check tries again.
  def canCheckMerged(watch: int): bool = and {
    not(w.watchDone.get(watch)),
    pr(watch).status == PrMerged,
    not(pr(watch).mergeDone),
  }
  action checkMerged(watch: int): bool = all {
    canCheckMerged(watch),
    val y = setPr(w, watch, p => { ...p, mergedSeen: true })
    w' = (if (doneBlocked(w, watch)) y
      else setPr({ ...y, watchDone: y.watchDone.set(watch, true) }, watch, p => { ...p, mergeDone: true, mergeEnds: p.mergeEnds + 1 })).tick(),
  }

  action markDone(watch: int): bool = all {
    not(w.watchDone.get(watch)),
    not(doneBlocked(w, watch)),
    w' = { ...w, watchDone: w.watchDone.set(watch, true) }.tick(),
  }

  action reopen(watch: int): bool = all {
    w.watchDone.get(watch),
    w' = { ...w, watchDone: w.watchDone.set(watch, false) }.tick(),
  }

  action step = {
    nondet watch = PR_WATCHES.oneOf()
    nondet r = RUNS.oneOf()
    nondet s = Set(Done, Failed).oneOf()
    nondet d = Set(ByUser, ByOverseer).oneOf()
    nondet m = Set(ByUser, ByOverseer, ByRunner).oneOf()
    nondet behind = Bool.oneOf()
    nondet conflicts = Bool.oneOf()
    nondet conflicted = PR_WATCHES.powerset().oneOf()
    any {
      startDev(watch, r), claim(r), devDone(r, behind, conflicts), endRun(r, s),
      queueHandoff(watch, r), startHandoff(d, watch, r), startAnswer(watch, r), queueMerge(watch, r), queueMergeAlways(watch, r),
      mainMoves(conflicted), mergePr(m, watch), closePr(watch), checkMerged(watch), markDone(watch), reopen(watch),
    }
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // In this model, the runner queues one handoff run of a PR, and one more for each merge run that ends done with
  // changes of its own (mergePushes): the merge run pushes a head that no round covers. A clean merge of main queues
  // none (ADR 0031). The user can start more from the watch page.
  // The code queues more: after a dev run, a failed handoff run does not count (queueHandoff in turns.ts), so a
  // later done turn of the dev run queues the handoff again. This model leaves out the chat turns of a dev run, and
  // a second dev run of the watch opens a new PR (devDone). process.qnt has the bound of the code: oneHandoffPerPr
  // is autoHandoffs <= 1 + failedHandoffs + mergePushes, with handoffAgainAfterFailedHandoffTest.
  val oneHandoffPerPr = PR_WATCHES.forall(watch => pr(watch).autoHandoffs <= 1 + pr(watch).mergePushes)

  // At most MAX_MERGES merge runs active, and one merge run of a watch for each commit of main.
  val mergeRunsBounded = activeMerges <= MAX_MERGES
  val oneMergeRunPerCommit = PR_WATCHES.forall(watch => runsOf(watch).forall(a => runsOf(watch).forall(b =>
    (a != b and w.runs.get(a).kind == Merge and w.runs.get(b).kind == Merge and w.runs.get(a).status != NoRun and w.runs.get(b).status != NoRun)
      implies w.runs.get(a).baseSha != w.runs.get(b).baseSha)))

  // The overseer merges only after a handoff run of the PR ended done.
  val overseerMergesAfterHandoff = PR_WATCHES.forall(watch => pr(watch).mergedBy == ByOverseer implies pr(watch).mergedAfterHandoff)

  // The runner merges only after a handoff run of the PR ended done: only its round covers the head.
  val runnerMergesAfterHandoff = PR_WATCHES.forall(watch => pr(watch).mergedBy == ByRunner implies pr(watch).mergedAfterHandoff)

  // The overseer merges only a head that a closed round covers: not the head of a merge run that ends done after the
  // handoff.
  val overseerMergesReviewedHead = PR_WATCHES.forall(watch => pr(watch).mergedBy == ByOverseer implies pr(watch).mergedAtRound)

  // A merge ends a watch at most once, and only a merge does: a closed PR never.
  val mergeEndsOnce = PR_WATCHES.forall(watch => pr(watch).mergeEnds <= 1)
  val mergeDoneMeansMerged = PR_WATCHES.forall(watch => pr(watch).mergeDone implies pr(watch).status == PrMerged)

  val inv = and {
    baseRules(w),
    oneHandoffPerPr,
    mergeRunsBounded,
    oneMergeRunPerCommit,
    overseerMergesAfterHandoff,
    overseerMergesReviewedHead,
    runnerMergesAfterHandoff,
    mergeEndsOnce,
    mergeDoneMeansMerged,
  }

  // An open PR whose dev run ended done, with no handoff run and nothing that queues one. Only a person or
  // the overseer can start it. The end of a merge run that ends done queues the handoff (WT-590), but the rule
  // stays out of inv. These still leave the PR with no handoff:
  //   - a merge run that fails (failedMergeLosesHandoffTest).
  //   - a Mark done before queueHandoff, and then a reopen (doneLosesHandoffTest).
  //   - a dev run that the user starts before queueHandoff, and that fails (devRetryLosesHandoffTest).
  val handoffLost = PR_WATCHES.exists(watch => and {
    pr(watch).status == PrOpen,
    not(pr(watch).handoffDue),
    quiet(watch),
    not(runsOf(watch).exists(r => w.runs.get(r).kind == Handoff and w.runs.get(r).forPr == pr(watch).id)),
  })

  // --- Witnesses ---------------------------------------------------------------------------------

  // Dev run, PR, handoff, the overseer merges, and the merge ends the watch.
  run fullPathTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mergePr(ByOverseer, 2)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2), pr(2).mergeDone, pr(2).mergedAfterHandoff })

  // Dev run, PR, handoff that closes the round, the merge check of the runner merges, and the merge ends the watch.
  run runnerMergeTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .expect(not(canMerge(ByRunner, 2)))
      .then(queueHandoff(2, 6)).then(claim(6))
      .expect(not(canMerge(ByRunner, 2)))
      .then(endRun(6, Done))
      .then(mergePr(ByRunner, 2)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2), pr(2).mergeDone, pr(2).mergedBy == ByRunner })

  // A merge run that ends done after the handoff pushes a new head: the runner and the overseer wait for the next
  // handoff, which the runner queues.
  run runnerWaitsForRoundTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mainMoves(Set(2)))
      .expect(not(canMerge(ByRunner, 2)))
      .then(queueMerge(2, 7)).then(claim(7)).then(endRun(7, Done))
      .expect(and { not(canMerge(ByRunner, 2)), not(canMerge(ByOverseer, 2)), canMerge(ByUser, 2) })
      .then(queueHandoff(2, 8)).then(claim(8)).then(endRun(8, Done))
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, pr(2).status == PrMerged, pr(2).autoHandoffs == 2 })

  // A clean merge of main after the handoff (merge_main always) has no change of its own: no handoff is due, and the
  // runner merges the head that the round covers (ADR 0031, #510).
  run cleanMergeQueuesNoHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mainMoves(Set()))
      .then(queueMergeAlways(2, 7)).then(claim(7)).then(endRun(7, Done))
      .expect(and { inv, not(pr(2).handoffDue), pr(2).mergePushes == 0, not(w.runs.get(7).ownChanges), canMerge(ByRunner, 2) })
      .then(mergePr(ByRunner, 2))
      .expect(and { inv, pr(2).status == PrMerged, pr(2).autoHandoffs == 1, pr(2).mergedAtRound })

  // main moves with a conflict, a merge run brings the PR up to main, and then the merge.
  run mainMovesTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mainMoves(Set(2)))
      .expect(not(canMerge(ByUser, 2)))
      .then(queueMerge(2, 7))
      .expect(not(canQueueMerge(2)))
      .then(claim(7)).then(endRun(7, Done))
      .expect(not(canMerge(ByOverseer, 2)))
      .then(queueHandoff(2, 8)).then(claim(8)).then(endRun(8, Done))
      .then(mergePr(ByOverseer, 2)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2), w.runs.get(7).baseSha == 2, pr(2).mergedAtRound })

  // A failed merge run does not run again for the same commit of main, only after main moves.
  run failedMergeWaitsTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
      .then(queueMerge(2, 7)).then(claim(7)).then(endRun(7, Failed))
      .expect(not(canQueueMerge(2)))
      .then(mainMoves(Set()))
      .expect(canQueueMerge(2))
      .then(queueMerge(2, 8))
      .expect(and { inv, w.runs.get(8).baseSha == 2 })

  // A merge while the handoff runs keeps the watch open. The check after the end of the handoff ends it.
  run mergeWaitsForRunTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6))
      .then(mergePr(ByUser, 2)).then(checkMerged(2))
      .expect(and { pr(2).mergedSeen, not(w.watchDone.get(2)) })
      .then(endRun(6, Done)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2) })

  // The user can start a second handoff of a PR. The overseer does not, and the runner queued only one.
  run secondHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .expect(not(canStartHandoff(ByOverseer, 2)))
      .then(startHandoff(ByUser, 2, 7))
      .expect(and { inv, pr(2).autoHandoffs == 1 })

  // An answer run that ends done does not count as a handoff: the overseer can still start the handoff.
  run answerIsNoHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(startAnswer(2, 6)).then(claim(6)).then(endRun(6, Done))
      .expect(and { inv, canStartHandoff(ByOverseer, 2), not(handoffDoneFor(2)) })

  // The user reopens the watch after the merge, and it stays open.
  run reopenTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mergePr(ByUser, 2)).then(checkMerged(2))
      .then(reopen(2))
      .expect(and { inv, not(canCheckMerged(2)), not(w.watchDone.get(2)) })

  // A PR that closes with no merge does not end the watch.
  run closedPrTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(closePr(2))
      .expect(and { inv, not(canCheckMerged(2)), not(w.watchDone.get(2)) })

  // The user merges before the runner queues the handoff. queueHandoff reads only the merge that the api
  // stored, so a handoff run of the merged PR is queued, and it holds the end of the watch until it ends.
  run handoffAfterMergeTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(mergePr(ByUser, 2)).then(queueHandoff(2, 6))
      .expect(w.runs.get(6).status == Queued)
      .then(checkMerged(2))
      .expect(not(w.watchDone.get(2)))
      .then(claim(6)).then(endRun(6, Done)).then(checkMerged(2))
      .expect(and { inv, w.watchDone.get(2) })

  // WT-590: the PR of the dev run is behind main with a conflict. The merge check queues a merge run before
  // queueHandoff, whose create then gets 409. The end of the merge run queues the handoff.
  run handoffLostTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
      .then(queueMerge(2, 7)).then(queueHandoff(2, 6))
      .expect(w.runs.get(6).status == NoRun)
      .then(claim(7)).then(endRun(7, Done))
      .expect(pr(2).handoffDue)
      .then(queueHandoff(2, 6))
      .expect(and { inv, not(handoffLost), w.runs.get(6).kind == Handoff, w.runs.get(6).status == Queued, pr(2).autoHandoffs == 1 })

  // A merge run that ends done after the handoff queues a second handoff: the done handoff run reviewed an older
  // head.
  run handoffAfterMergeRunTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mainMoves(Set(2))).then(queueMerge(2, 7)).then(claim(7)).then(endRun(7, Done))
      .then(queueHandoff(2, 8))
      .expect(and { inv, w.runs.get(8).kind == Handoff, w.runs.get(8).status == Queued, pr(2).autoHandoffs == 2 })

  // The queue after the merge run fails: the user marks the watch done before it, so the create gets 409, and then
  // reopens it. The overseer cannot merge the head of the merge run, and starts the handoff. After it ends done, the
  // overseer merges.
  run overseerStartsHandoffAfterMergeTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Done))
      .then(mainMoves(Set(2))).then(queueMerge(2, 7)).then(claim(7)).then(endRun(7, Done))
      .then(markDone(2)).then(queueHandoff(2, 8)).then(reopen(2))
      .expect(and { inv, w.runs.get(8).status == NoRun, not(pr(2).handoffDue), pr(2).autoHandoffs == 1 })
      .expect(and { not(canMerge(ByOverseer, 2)), canStartHandoff(ByOverseer, 2) })
      .then(startHandoff(ByOverseer, 2, 8)).then(claim(8))
      .expect(not(canMerge(ByOverseer, 2)))
      .then(endRun(8, Done))
      .expect(and { canMerge(ByOverseer, 2), not(canStartHandoff(ByOverseer, 2)) })
      .then(mergePr(ByOverseer, 2))
      .expect(and { inv, pr(2).mergedAtRound })

  // The user closes the PR during the merge run. The end of the merge run queues no handoff: prState gives the PR
  // closed.
  run closedDuringMergeTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
      .then(queueMerge(2, 7)).then(queueHandoff(2, 6))
      .then(claim(7)).then(closePr(2)).then(endRun(7, Done))
      .then(queueHandoff(2, 6))
      .expect(and { inv, w.runs.get(6).status == NoRun, pr(2).autoHandoffs == 0 })

  // Gap: the merge run fails, so nothing queues the handoff. The overseer starts it.
  run failedMergeLosesHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
      .then(queueMerge(2, 7)).then(queueHandoff(2, 6))
      .then(claim(7)).then(endRun(7, Failed))
      .expect(and { inv, handoffLost, canStartHandoff(ByOverseer, 2) })
      .then(startHandoff(ByOverseer, 2, 6))
      .expect(not(handoffLost))

  // Gap: the user marks the watch done before queueHandoff, whose create then gets 409, and then reopens it.
  run doneLosesHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(markDone(2)).then(queueHandoff(2, 6)).then(reopen(2))
      .expect(and { inv, handoffLost, canStartHandoff(ByOverseer, 2) })

  // Gap: the user starts a dev run before queueHandoff, whose create then gets 409, and that dev run fails.
  run devRetryLosesHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(startDev(2, 7)).then(queueHandoff(2, 6))
      .then(claim(7)).then(endRun(7, Failed))
      .expect(and { inv, handoffLost, canStartHandoff(ByOverseer, 2) })

  // After the failed dev run, a merge run that ends done queues no handoff: the last dev run did not end done.
  run devFailedMergeTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, true, true))
      .then(startDev(2, 7)).then(queueHandoff(2, 6))
      .then(claim(7)).then(endRun(7, Failed))
      .then(queueMerge(2, 8)).then(claim(8)).then(endRun(8, Done))
      .then(queueHandoff(2, 6))
      .expect(and { inv, handoffLost, w.runs.get(6).status == NoRun, pr(2).autoHandoffs == 0 })

  // A failed handoff run does not count after a merge run: the runner queues the handoff again.
  run failedHandoffTest =
    init
      .then(startDev(2, 2)).then(claim(2)).then(devDone(2, false, false))
      .then(queueHandoff(2, 6)).then(claim(6)).then(endRun(6, Failed))
      .then(mainMoves(Set(2))).then(queueMerge(2, 7)).then(claim(7)).then(endRun(7, Done))
      .then(queueHandoff(2, 8))
      .expect(and { inv, pr(2).autoHandoffs == 2, w.runs.get(8).status == Queued })
}
