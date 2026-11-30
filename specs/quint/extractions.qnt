// Segment 5: extractions. The work that an agent found in a watch, and the decision on it.
//
// Models: the agent records an extraction, and it is unfiled. Jev gives a hint. With
// WATCHTOWER_EXTRACTION_AUTO=1, the api does File, Drop or Fix here when the hint answers one of them. The user
// or the overseer decides File, Drop, Fix here, Scope or Dev. The overseer reads the hint first, prefers Fix here
// for a small fix that fits the PR, and defers an extraction with no clear winner to the user. File, Scope and Dev
// make a file-extraction wakeup. The runner creates the Linear issue and links it. After Scope or Dev, the link
// starts a watch on the new issue. A filing that fails for good is unfiled again, with an error. Fix here sends a
// message that resumes the latest run, and the agent marks the extraction fixed. The user sets a fixing extraction
// back to unfiled. An unfiled extraction blocks Mark done, and the merge of the PR files the leftovers (ADR 0016).
// The PR stage is segment 3, imported as S3: the extractions are on watch SOURCE.
// Leaves out: the questions and the processes (segments 1 and 2): one runner, and a turn is a claim and an end. The
// text, the team and the body of an extraction. Chats: a chat is no watch (ADR 0038). The handoff and merge runs, and
// main that moves. A run whose start fails before it gets its worktree: the model gives a worktree, and an Agent SDK
// session, to each dev, handoff or merge run after its claim. The message that waits for a run with no
// session. The window in which a turn has the lock of a Fix here wakeup and has no ack yet (withdrawMessage). The
// retry of a link or a fix with the same issue or sha, and a second hint question. The window between the GitHub
// read of fix_extraction and its api call: agentFixed is one step, so the model has no fix where GitHub says OPEN,
// the PR then merges, and the fixed route accepts before the runner stores the merge.
// Maps to the code (packages/api/src/routes/extractions.ts unless named):
//   record          POST /extractions (record_extraction of the agent): unfiled, only on a watch that is not done.
//   hint            createHints() in packages/runner/src/hints.ts, then POST /extractions/:id/hints: one hint for
//                   each unfiled extraction that is not filing. The answer is the most probable action at 0.9 or
//                   more (extractionHintAnswer in packages/contract/src/schemas/extractions.ts). With auto,
//                   actOnHint: File, Drop, or Fix here when fixHereBlock passes. No action after a failed filing
//                   (error).
//   decide          POST /extractions/:id/file (File, Scope, Dev: requireFileable, requireNotDone in
//                   packages/api/src/store/watches.ts, fileExtraction), /drop (requireUnfiled, dropExtraction) and
//                   /fix-here (requireUnfiled, fixHereBlock, fixHere). Fix here adds a user message (addUserMessage in
//                   packages/api/src/routes/messages.ts): a chat-reply wakeup for the latest run.
//   defer           the overseer leaves the extraction for the user. The code has no such action.
//   createIssue     fileExtraction() in packages/runner/src/wakeup-actions.ts: linear.createIssue with the id of the
//                   extraction, so a retry gets the same issue.
//   link            POST /extractions/:id/link: filed, and after Scope or Dev a watch starts on the issue when
//                   canStartWatch passes (startIfNoActiveRun).
//   ackFile         the ack of the file-extraction wakeup in fileExtraction(), also on a later poll after the link.
//   giveUp          fileFailed() and linkFound() in wakeup-actions.ts, then POST /extractions/:id/fail: at the give-up, a
//                   lookup that finds the issue links it. Else the error, and the ack of the wakeup.
//   userStartsWatch the user starts a watch on the new Linear issue before the link (startWatch in
//                   packages/api/src/store/watches.ts).
//   startAnswer     "Answer review" on the watch page (ADR 0025): an answer run is the latest run of the watch. Fix
//                   here does not count its worktree (fixHereBlock).
//   resumeFix       the runner resumes the latest run with the chat-reply wakeup of the Fix here message.
//   agentFixed      POST /extractions/:id/fixed (fix_extraction in packages/runner/src/tools.ts): a run of the
//                   watch, the extraction is fixing, and the api did not store the merge. fix_extraction first
//                   reads the PR on GitHub, and calls the api only while it did not merge.
//   unfix           POST /extractions/:id/unfix: fixing, on a watch that is not done. withdrawMessage in
//                   packages/api/src/store/extractions.ts withdraws the message while no turn got it.
//   markDone        doneBlocker in packages/api/src/store/watches.ts: the checks of the base, a message that waits
//                   (messageWaits), and last the unfiled extractions (unfiledBlock).
//   checkMerged     endMergedWatch() and fileLeftovers() in packages/runner/src/pr-flow.ts, and markMerged in
//                   watches.ts: on an open watch, each call sets each fixing extraction back to unfiled
//                   (unfixMerged in packages/api/src/store/extractions.ts). When the unfiled block is the only
//                   block, the runner files each unfiled extraction that is not filing and has no error, with
//                   leftover.
//   checkMergedDone markMerged on a watch that the user marked done: it stores prMergedAt, and changes no
//                   extraction.
module extractions {
  import base.* from "./base"
  import pr as S3 from "./pr"

  val w = S3::w

  // The watch of the extractions, and the watch and its run that a link of Scope or Dev starts on the new issue
  // of each extraction.
  pure val SOURCE = 2
  pure val ISSUE_WATCH: int -> int = Map(1 -> 3, 2 -> 4)
  pure val ISSUE_RUN: int -> int = Map(1 -> 3, 2 -> 4)
  pure val DECISIONS = Set(FileAction, DropAction, FixAction, ScopeAction, DevAction)
  pure val HINTS = DECISIONS.union(Set(NoAction))

  action init = {
    nondet auto = Bool.oneOf()
    S3::w' = { ...emptyWorld, extractionAuto: auto }
  }
  action initManual = S3::w' = emptyWorld
  action initAuto = S3::w' = { ...emptyWorld, extractionAuto: true }

  // --- Reads -------------------------------------------------------------------------------------

  def ext(e: int): Extraction = w.extractions.get(e)

  // startRun in packages/runner/src/turns.ts stores the worktree of a dev, handoff or merge run at its start. An
  // answer run also has a worktree, but it does not push (ADR 0025), so Fix here does not count it
  // (fixHereBlock in packages/api/src/routes/extractions.ts).
  pure def worktreeIn(x: World, r: int): bool =
    if (r == 0) false
    else and {
      Set(DevRun, Handoff, Merge).contains(x.runs.get(r).kind),
      not(Set(NoRun, Queued).contains(x.runs.get(r).status)),
    }
  def latest(watch: int): int = w.latestRun.get(watch)

  pure def unfiledIn(x: World, watch: int): Set[int] =
    EXTRACTIONS.filter(e => x.extractions.get(e).watch == watch and x.extractions.get(e).status == Unfiled)
  // A chat-reply wakeup with no ack (messageWaits).
  pure def messageWaitsIn(x: World, watch: int): bool =
    pending(x).exists(k => k.reason == ChatReply and runWatch.get(k.runId) == watch)
  // The checks of doneBlocker before the unfiled check.
  pure def otherBlockIn(x: World, watch: int): bool = doneBlocked(x, watch) or messageWaitsIn(x, watch)
  pure def blockedIn(x: World, watch: int): bool = otherBlockIn(x, watch) or unfiledIn(x, watch).size() > 0
  // isUnfiledBlock (packages/contract/src/schemas/chats.ts) in endMergedWatch(): the unfiled check is the block.
  pure def onlyUnfiledBlockIn(x: World, watch: int): bool = not(otherBlockIn(x, watch)) and unfiledIn(x, watch).size() > 0

  def unfiledOf(watch: int): Set[int] = unfiledIn(w, watch)
  def messageWaits(watch: int): bool = messageWaitsIn(w, watch)
  def otherBlock(watch: int): bool = otherBlockIn(w, watch)
  def blockedX(watch: int): bool = blockedIn(w, watch)
  def onlyUnfiledBlock(watch: int): bool = onlyUnfiledBlockIn(w, watch)

  // requireUnfiled: unfiled and not filing.
  def isOpen(e: int): bool = ext(e).status == Unfiled and not(ext(e).fileWakeup)
  // requireFileable and requireNotDone: unfiled or dropped, not filing, on a watch that is not done.
  def fileable(e: int): bool = and {
    Set(Unfiled, Dropped).contains(ext(e).status),
    not(ext(e).fileWakeup),
    not(w.watchDone.get(ext(e).watch)),
  }
  // fixHereBlock passes: the watch is not done, the api did not store a merge, and the latest run has a worktree.
  def fixHereOk(e: int): bool = {
    val watch = ext(e).watch
    and { not(w.watchDone.get(watch)), not(S3::pr(watch).mergedSeen), worktreeIn(w, latest(watch)) }
  }

  // The action that the overseer takes after it reads the hint. Fix here for a small fix that fits the PR, else
  // the answer of the hint. NoAction: no clear winner, so the overseer defers it.
  def overseerChoice(e: int): ExtractionAction = {
    val x = ext(e)
    if (not(x.hinted)) NoAction
    else if (x.small and fixHereOk(e)) FixAction
    else if (x.hint == FixAction and not(fixHereOk(e))) NoAction
    else x.hint
  }
  def overseerMay(e: int, a: ExtractionAction): bool = and {
    isOpen(e),
    not(ext(e).deferred),
    overseerChoice(e) != NoAction,
    a == overseerChoice(e),
  }

  def canDecide(d: Answerer, e: int, a: ExtractionAction): bool = and {
    DECISIONS.contains(a),
    if (a == DropAction) isOpen(e)
    else if (a == FixAction) isOpen(e) and fixHereOk(e)
    else fileable(e),
    d == ByUser or overseerMay(e, a),
  }
  def canDefer(e: int): bool = and { isOpen(e), ext(e).hinted, not(ext(e).deferred), overseerChoice(e) == NoAction }
  def canHint(e: int): bool = isOpen(e) and not(ext(e).hinted)
  def canUnfix(e: int): bool = ext(e).status == Fixing and not(w.watchDone.get(ext(e).watch))
  // fix_extraction calls the api only while GitHub says that the PR did not merge. The model makes the GitHub read
  // and the api call one step, so the mergedSeen check only mirrors the 409 of the fixed route after the api stored
  // the merge.
  def canFixed(e: int, r: int): bool = and {
    ext(e).status == Fixing,
    w.runs.get(r).inTurn,
    runWatch.get(r) == ext(e).watch,
    S3::pr(ext(e).watch).status != PrMerged,
    not(S3::pr(ext(e).watch).mergedSeen),
  }
  // canStartWatch: the issue has no watch yet.
  def canStartOn(e: int): bool = runsOf(ISSUE_WATCH.get(e)).forall(r => w.runs.get(r).status == NoRun)
  // A watch exists after the start of its first run.
  def canMarkDone(watch: int): bool = and {
    runsOf(watch).exists(r => runExists(w, r)),
    not(w.watchDone.get(watch)),
    not(blockedX(watch)),
  }

  def fixWakeups(r: int): Set[Wakeup] = pending(w).filter(k => k.reason == ChatReply and k.runId == r)
  def canResumeFix(r: int): bool = {
    val watch = runWatch.get(r)
    and {
      fixWakeups(r).size() > 0,
      Set(Waiting, Done, Failed).contains(w.runs.get(r).status),
      not(w.watchDone.get(watch)),
      activeRuns(w, watch).exclude(Set(r)).size() == 0,
    }
  }

  // --- Writes ------------------------------------------------------------------------------------

  pure def setExt(x: World, e: int, f: Extraction => Extraction): World = { ...x, extractions: x.extractions.setBy(e, f) }
  pure def thenOf(a: ExtractionAction): FileThen = if (a == ScopeAction) ThenScope else if (a == DevAction) ThenDev else NoThen
  pure def deciderOf(d: Answerer): Decider = if (d == ByOverseer) DecidedByOverseer else DecidedByUser

  // fileExtraction of the api: unfiled, no error, and a file-extraction wakeup.
  pure def fileIt(x: World, e: int, a: ExtractionAction, by: Decider): World =
    setExt(x, e, y => { ...y, status: Unfiled, error: false, fileWakeup: true, fileThen: thenOf(a), decidedBy: by, decision: a })
  pure def dropIt(x: World, e: int, by: Decider): World =
    setExt(x, e, y => { ...y, status: Dropped, error: false, decidedBy: by, decision: DropAction })
  // fixHere: fixing, and a chat-reply wakeup of the message for the latest run.
  pure def fixIt(x: World, e: int, by: Decider): World = {
    val r = x.latestRun.get(x.extractions.get(e).watch)
    val y = setExt(x, e, z => { ...z, status: Fixing, error: false, decidedBy: by, decision: FixAction, fixWorktree: worktreeIn(x, r) })
    { ...y, wakeups: y.wakeups.union(Set({ id: x.clock, reason: ChatReply, runId: r, ref: e, acked: false, delivered: true, given: 0 })) }
  }
  pure def act(x: World, e: int, a: ExtractionAction, by: Decider): World =
    if (a == DropAction) dropIt(x, e, by) else if (a == FixAction) fixIt(x, e, by) else fileIt(x, e, a, by)

  // A queued run that is the latest run of its watch.
  pure def queueLatest(x: World, r: int, kind: RunKind): World =
    { ...S3::queue(x, r, kind), latestRun: x.latestRun.set(runWatch.get(r), r) }

  // The link: filed with the issue, and after Scope or Dev a watch on the issue when canStartWatch passes.
  def linked(e: int): World = {
    val x = ext(e)
    val start = x.fileThen != NoThen and canStartOn(e)
    val y = setExt(w, e, z => {
      ...z, status: Filed, issue: e, error: false,
      startedWatch: if (start) ISSUE_WATCH.get(e) else 0, starts: if (start) z.starts + 1 else z.starts,
    })
    if (start) queueLatest(y, ISSUE_RUN.get(e), if (x.fileThen == ThenScope) Scoping else DevRun) else y
  }

  // unfixIt: unfiled again, and a chat-reply wakeup of its message with no ack is withdrawn (withdrawMessage).
  pure def unfixIt(x: World, e: int): World = {
    val y = setExt(x, e, z => { ...z, status: Unfiled, error: false, decidedBy: Undecided, decision: NoAction })
    { ...y, wakeups: y.wakeups.map(k => if (k.reason == ChatReply and k.ref == e and not(k.acked)) { ...k, acked: true, delivered: false } else k) }
  }
  // unfixMerged in markMerged: each fixing extraction of the watch is unfiled again.
  pure def unfixAll(x: World, watch: int): World = EXTRACTIONS.fold(x, (acc, e) => {
    val y = acc.extractions.get(e)
    if (y.watch == watch and y.status == Fixing) unfixIt(acc, e) else acc
  })

  // fileLeftovers: each unfiled extraction of the watch that is not filing and has no error.
  pure def fileLeftovers(x: World, watch: int): World = EXTRACTIONS.fold(x, (acc, e) => {
    val y = acc.extractions.get(e)
    if (y.watch == watch and y.status == Unfiled and not(y.fileWakeup) and not(y.error)) fileIt(acc, e, FileAction, DecidedByWatchtower)
    else acc
  })

  // --- The runs of the watch ---------------------------------------------------------------------

  action startDev(r: int): bool = all {
    S3::free(SOURCE, r),
    S3::quiet(SOURCE),
    S3::w' = queueLatest(w, r, DevRun).tick(),
  }

  // The user starts an answer run on the open PR (S3::startAnswer). It is the latest run of the watch.
  action startAnswer(r: int): bool = all {
    S3::pr(SOURCE).status == PrOpen,
    S3::free(SOURCE, r),
    S3::quiet(SOURCE),
    S3::w' = queueLatest(w, r, Answer).tick(),
  }

  action claim(r: int): bool = S3::claim(r)

  // The first turn of the dev run ends done with the PR. A turn of a Fix here message ends in endFixTurn.
  action devDone(r: int): bool = all { not(w.fixTurns.contains(r)), S3::devDone(r, false, false) }
  action endRun(r: int, s: RunStatus): bool = all { not(w.fixTurns.contains(r)), S3::endRun(r, s) }

  // The oldest Fix here message of r. A turn takes one chat-reply wakeup (resume() in packages/runner/src/poll.ts).
  def oldestFix(r: int): int = fixWakeups(r).fold(-1, (a, k) => if (a == -1 or k.id < a) k.id else a)

  action resumeFix(r: int): bool = all {
    canResumeFix(r),
    val y = setRun(w, r, x => { ...x, status: Running, inTurn: true })
    val first = oldestFix(r)
    S3::w' = {
      ...y,
      wakeups: y.wakeups.map(k => if (k.id == first and not(k.acked)) { ...k, acked: true, delivered: true, given: k.given + 1 } else k),
      fixTurns: y.fixTurns.union(Set(r)),
    }.tick(),
  }

  action endFixTurn(r: int, s: RunStatus): bool = all {
    w.fixTurns.contains(r),
    w.runs.get(r).inTurn,
    Set(Done, Failed).contains(s),
    S3::w' = { ...setRun(w, r, x => { ...x, status: s, inTurn: false }), fixTurns: w.fixTurns.exclude(Set(r)) }.tick(),
  }

  // --- The agent, Jev, the user and the overseer ---------------------------------------------------

  action record(e: int, r: int, small: bool): bool = all {
    ext(e).status == NoExtraction,
    runWatch.get(r) == SOURCE,
    w.runs.get(r).inTurn,
    not(w.watchDone.get(SOURCE)),
    S3::w' = setExt(w, e, _ => { ...noExtraction, status: Unfiled, watch: SOURCE, byRun: r, small: small }).tick(),
  }

  action hint(e: int, a: ExtractionAction): bool = all {
    canHint(e),
    HINTS.contains(a),
    val y = setExt(w, e, x => { ...x, hinted: true, hint: a })
    val z =
      if (not(w.extractionAuto) or ext(e).error) y
      else if (a == FileAction or a == DropAction or (a == FixAction and fixHereOk(e))) act(y, e, a, DecidedByJev)
      else y
    S3::w' = z.tick(),
  }

  action decide(d: Answerer, e: int, a: ExtractionAction): bool = all {
    canDecide(d, e, a),
    S3::w' = act(w, e, a, deciderOf(d)).tick(),
  }

  action defer(e: int): bool = all {
    canDefer(e),
    S3::w' = setExt(w, e, x => { ...x, deferred: true }).tick(),
  }

  action agentFixed(e: int, r: int): bool = all {
    canFixed(e, r),
    S3::w' = setExt(w, e, x => { ...x, status: Fixed, fixedAfterMerge: S3::pr(x.watch).status == PrMerged }).tick(),
  }

  action unfix(e: int): bool = all {
    canUnfix(e),
    S3::w' = unfixIt(w, e).tick(),
  }

  // --- The runner and Linear ---------------------------------------------------------------------

  action createIssue(e: int): bool = all {
    ext(e).fileWakeup,
    ext(e).status == Unfiled,
    S3::w' = setExt(w, e, x => { ...x, inLinear: true }).tick(),
  }

  // A repeat link of a filed extraction writes nothing, so the model leaves it out.
  def canLink(e: int): bool = and { ext(e).fileWakeup, ext(e).status == Unfiled, ext(e).inLinear }
  action link(e: int): bool = all {
    canLink(e),
    S3::w' = linked(e).tick(),
  }

  action ackFile(e: int): bool = all {
    ext(e).fileWakeup,
    ext(e).status == Filed,
    S3::w' = setExt(w, e, x => { ...x, fileWakeup: false }).tick(),
  }

  // lookupOk: the lookup of linkFound reaches Linear.
  action giveUp(e: int, lookupOk: bool): bool = all {
    ext(e).fileWakeup,
    ext(e).status == Unfiled,
    S3::w' = (
      if (ext(e).inLinear and lookupOk) setExt(linked(e), e, x => { ...x, fileWakeup: false })
      else setExt(w, e, x => { ...x, error: true, fileWakeup: false, decidedBy: Undecided, decision: NoAction })
    ).tick(),
  }

  action userStartsWatch(e: int): bool = all {
    ext(e).inLinear,
    canStartOn(e),
    S3::w' = queueLatest(w, ISSUE_RUN.get(e), DevRun).tick(),
  }

  // --- The PR and the end of the watch -----------------------------------------------------------

  action mergePr: bool = S3::mergePr(ByUser, SOURCE)
  action closePr: bool = S3::closePr(SOURCE)
  action reopen: bool = S3::reopen(SOURCE)

  action checkMerged: bool = all {
    S3::canCheckMerged(SOURCE),
    // Each call sets each fixing extraction back to unfiled, before the checks of Mark done. This also holds after
    // an earlier store of the merge on the done watch (checkMergedDone).
    val y = unfixAll(S3::setPr(w, SOURCE, p => { ...p, mergedSeen: true }), SOURCE)
    val z = if (onlyUnfiledBlockIn(y, SOURCE)) fileLeftovers(y, SOURCE) else y
    S3::w' = (
      if (blockedIn(y, SOURCE)) z
      else S3::setPr({ ...y, watchDone: y.watchDone.set(SOURCE, true) }, SOURCE, p => { ...p, mergeDone: true, mergeEnds: p.mergeEnds + 1 })
    ).tick(),
  }

  // The runner reads the merge of the PR of a watch that the user marked done. The api stores the merge, and the
  // watch stays done with its fixing extractions.
  action checkMergedDone: bool = all {
    w.watchDone.get(SOURCE),
    S3::pr(SOURCE).status == PrMerged,
    not(S3::pr(SOURCE).mergeDone),
    S3::w' = S3::setPr(w, SOURCE, p => { ...p, mergedSeen: true }).tick(),
  }

  action markDone(watch: int): bool = all {
    canMarkDone(watch),
    S3::w' = { ...w, watchDone: w.watchDone.set(watch, true) }.tick(),
  }

  // Each action picks only its own choices: the simulator then tries fewer choices in a state with few actions.
  action step = any {
    { nondet r = RUNS.oneOf() any { startDev(r), startAnswer(r), claim(r), devDone(r), resumeFix(r) } },
    { nondet r = RUNS.oneOf() nondet s = Set(Done, Failed).oneOf() any { endRun(r, s), endFixTurn(r, s) } },
    { nondet e = EXTRACTIONS.oneOf() nondet r = runsOf(SOURCE).oneOf() nondet small = Bool.oneOf() record(e, r, small) },
    { nondet e = EXTRACTIONS.oneOf() nondet r = runsOf(SOURCE).oneOf() agentFixed(e, r) },
    { nondet e = EXTRACTIONS.oneOf() nondet h = HINTS.oneOf() hint(e, h) },
    { nondet e = EXTRACTIONS.oneOf() nondet d = Set(ByUser, ByOverseer).oneOf() nondet a = DECISIONS.oneOf() decide(d, e, a) },
    { nondet e = EXTRACTIONS.oneOf() any { defer(e), unfix(e), createIssue(e), link(e), ackFile(e), userStartsWatch(e) } },
    { nondet e = EXTRACTIONS.oneOf() nondet lookupOk = Bool.oneOf() giveUp(e, lookupOk) },
    { nondet watch = Set(2, 3, 4).oneOf() markDone(watch) },
    mergePr, closePr, reopen, checkMerged, checkMergedDone,
  }

  // --- Rules that must always hold ----------------------------------------------------------------

  // One decision at a time: a filing only of an unfiled extraction, or of a filed one before the ack.
  val oneDecision = EXTRACTIONS.forall(e => ext(e).fileWakeup implies Set(Unfiled, Filed).contains(ext(e).status))

  // A filed extraction has one issue: the issue with its id. Only a filed one has an issue.
  val oneIssue = EXTRACTIONS.forall(e => and {
    (ext(e).status == Filed) == (ext(e).issue != 0),
    ext(e).issue != 0 implies (ext(e).issue == e and ext(e).inLinear),
  })

  // Scope and Dev start at most one watch, and only with the link.
  val oneWatchStart = EXTRACTIONS.forall(e => and {
    ext(e).starts <= 1,
    ext(e).startedWatch != 0 implies (ext(e).status == Filed and Set(ScopeAction, DevAction).contains(ext(e).decision)),
  })

  // Fix here only with a worktree on the latest run.
  val fixHereWithWorktree = EXTRACTIONS.forall(e => Set(Fixing, Fixed).contains(ext(e).status) implies ext(e).fixWorktree)

  // A watch is done only with no unfiled extraction.
  val doneNoUnfiled = EXTRACTIONS.forall(e => ext(e).status == Unfiled implies not(w.watchDone.get(ext(e).watch)))

  // The overseer never decides a deferred extraction, and it takes the action of the hint, or Fix here for a
  // small fix.
  val overseerSkipsDeferred = EXTRACTIONS.forall(e => ext(e).deferred implies ext(e).decidedBy != DecidedByOverseer)
  val overseerFollowsHint = EXTRACTIONS.forall(e => ext(e).decidedBy == DecidedByOverseer implies
    (ext(e).decision == ext(e).hint or (ext(e).decision == FixAction and ext(e).small)))

  // Jev acts only with auto, and only with File, Drop or Fix here.
  val jevOnlyWithAuto = EXTRACTIONS.forall(e => ext(e).decidedBy == DecidedByJev implies
    (w.extractionAuto and Set(FileAction, DropAction, FixAction).contains(ext(e).decision)))

  // No fixed extraction whose fix came after the merge of the PR: that fix is not in the PR (WT-595).
  val fixInPr = EXTRACTIONS.forall(e => ext(e).status == Fixed implies not(ext(e).fixedAfterMerge))

  // No fixing extraction in a watch that the merge ended: the merge files it as a leftover first (WT-595).
  val noFixingAfterMergeDone = EXTRACTIONS.forall(e => ext(e).status == Fixing implies not(S3::pr(ext(e).watch).mergeDone))

  // The runner files a leftover with File, and no watch starts. The watch can get a new PR later, so the rule
  // does not read the PR: leftoverTest and leftoverWaitsTest show when the filing comes.
  val leftoverNoWatch = EXTRACTIONS.forall(e => ext(e).decidedBy == DecidedByWatchtower implies and {
    ext(e).decision == FileAction,
    ext(e).startedWatch == 0,
  })

  val inv = and {
    S3::inv,
    oneDecision,
    oneIssue,
    oneWatchStart,
    fixHereWithWorktree,
    doneNoUnfiled,
    overseerSkipsDeferred,
    overseerFollowsHint,
    jevOnlyWithAuto,
    leftoverNoWatch,
    fixInPr,
    noFixingAfterMergeDone,
  }

  // --- Witnesses ---------------------------------------------------------------------------------

  // The dev run of watch 2 is in its first turn, and its agent records extraction 1.
  action recorded(small: bool): bool = initManual.then(startDev(2)).then(claim(2)).then(record(1, 2, small))

  // Fix here, push, fixed. The overseer reads the hint and prefers Fix here for a small fix.
  run fixHereTest =
    recorded(true).then(devDone(2)).then(hint(1, NoAction))
      .expect(canDecide(ByOverseer, 1, FixAction) and not(canDecide(ByOverseer, 1, FileAction)))
      .then(decide(ByOverseer, 1, FixAction))
      .expect(not(canMarkDone(2)))
      .then(resumeFix(2)).then(agentFixed(1, 2)).then(endFixTurn(2, Done))
      .then(markDone(2))
      .expect(and { inv, fixInPr, ext(1).status == Fixed, w.watchDone.get(2) })

  // Dev: filed, and a dev run starts on the new issue.
  run devTest =
    recorded(false).then(devDone(2)).then(hint(1, DevAction))
      .then(decide(ByOverseer, 1, DevAction))
      .expect(not(canMarkDone(2)))
      .then(createIssue(1)).then(link(1))
      .expect(not(canLink(1)))
      .then(ackFile(1))
      .expect(and {
        inv, ext(1).status == Filed, ext(1).issue == 1, ext(1).startedWatch == 3,
        w.runs.get(3).status == Queued, w.runs.get(3).kind == DevRun, canMarkDone(2),
      })

  // A merge files the leftover extractions and ends the watch.
  run leftoverTest =
    recorded(false).then(record(2, 2, false)).then(devDone(2))
      .then(mergePr).then(checkMerged)
      .expect(and {
        inv, not(w.watchDone.get(2)),
        EXTRACTIONS.forall(e => ext(e).fileWakeup and ext(e).decidedBy == DecidedByWatchtower),
      })
      .then(createIssue(1)).then(link(1)).then(ackFile(1))
      .then(checkMerged)
      .expect(not(w.watchDone.get(2)))
      .then(createIssue(2)).then(giveUp(2, true))
      .then(checkMerged)
      .expect(and { inv, w.watchDone.get(2), S3::pr(2).mergeDone, EXTRACTIONS.forall(e => ext(e).status == Filed and ext(e).startedWatch == 0) })

  // The merge files no leftover while another check of Mark done fails: here the turn of the Fix here message of
  // extraction 1 runs. The merge sets extraction 1 back to unfiled. After the turn, a later check files both.
  run leftoverWaitsTest =
    recorded(false).then(record(2, 2, false)).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(resumeFix(2)).then(mergePr).then(checkMerged)
      .expect(and { inv, not(ext(2).fileWakeup), ext(2).status == Unfiled, ext(1).status == Unfiled, S3::pr(2).mergedSeen })
      .then(endFixTurn(2, Done))
      .then(checkMerged)
      .expect(and {
        inv, EXTRACTIONS.forall(e => ext(e).fileWakeup and ext(e).decidedBy == DecidedByWatchtower), not(w.watchDone.get(2)),
      })

  // The overseer defers an extraction with no clear winner, and cannot decide it. The user drops it, and files
  // it later: File undoes the drop.
  run deferTest =
    recorded(false).then(devDone(2)).then(hint(1, NoAction))
      .expect(DECISIONS.forall(a => not(canDecide(ByOverseer, 1, a))))
      .then(defer(1))
      .expect(not(canDefer(1)))
      .then(decide(ByUser, 1, DropAction))
      .then(decide(ByUser, 1, FileAction))
      .expect(and { inv, ext(1).deferred, ext(1).status == Unfiled, ext(1).fileWakeup, ext(1).decidedBy == DecidedByUser })

  // A hint of Fix here when Fix here is not available is no clear winner for the overseer.
  run hintFixBlockedTest =
    recorded(false).then(devDone(2)).then(startDev(6)).then(hint(1, FixAction))
      .expect(and { inv, overseerChoice(1) == NoAction, canDefer(1) })

  // With auto, a hint of File files it as Jev. A hint of Scope leaves it unfiled for the user.
  run autoTest =
    initAuto.then(startDev(2)).then(claim(2)).then(record(1, 2, false)).then(record(2, 2, false))
      .then(hint(1, FileAction)).then(hint(2, ScopeAction))
      .expect(and {
        inv, ext(1).fileWakeup, ext(1).decidedBy == DecidedByJev, not(ext(2).fileWakeup), ext(2).decidedBy == Undecided,
      })

  // With auto, a hint of Fix here does Fix here when the latest run has a worktree.
  run autoFixTest =
    initAuto.then(startDev(2)).then(claim(2)).then(record(1, 2, false))
      .then(hint(1, FixAction))
      .expect(and { inv, ext(1).status == Fixing, ext(1).decidedBy == DecidedByJev })

  // A Scope filing that fails for good: unfiled again with the error, and no watch. The merge files no
  // extraction with an error, and the watch stays open. After the merge, Fix here is not available.
  run failTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, ScopeAction))
      .then(createIssue(1)).then(giveUp(1, false))
      .expect(and { inv, ext(1).status == Unfiled, ext(1).error, not(ext(1).fileWakeup), canStartOn(1) })
      .then(mergePr).then(checkMerged)
      .expect(and { inv, not(ext(1).fileWakeup), not(w.watchDone.get(2)), worktreeIn(w, latest(2)), not(canDecide(ByUser, 1, FixAction)) })

  // The user sets a fixing extraction back to unfiled before a turn got the message. The message is withdrawn,
  // and a late fix_extraction gets 409.
  run unfixTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(unfix(1))
      .expect(and { inv, ext(1).status == Unfiled, not(canResumeFix(2)), not(messageWaits(2)), not(canFixed(1, 2)) })

  // Fix here needs a worktree on the latest run: not while the latest run is queued, and not after the api
  // stored the merge.
  run noWorktreeTest =
    recorded(false).then(devDone(2))
      .expect(canDecide(ByUser, 1, FixAction))
      .then(startDev(6))
      .expect(not(canDecide(ByUser, 1, FixAction)))
      .then(claim(6)).then(endRun(6, Failed))
      .expect(canDecide(ByUser, 1, FixAction))
      .then(mergePr).then(checkMerged)
      .expect(and { inv, not(canDecide(ByUser, 1, FixAction)), not(canDecide(ByOverseer, 1, FixAction)), not(fixHereOk(1)) })

  // Fix here is not available while the latest run is an answer run that started: it has a worktree, but it does
  // not push. The overseer does not pick Fix here for a small fix, and defers it.
  run answerNoFixTest =
    recorded(true).then(devDone(2))
      .expect(canDecide(ByUser, 1, FixAction))
      .then(startAnswer(6)).then(claim(6)).then(hint(1, NoAction))
      .expect(and {
        inv, not(canDecide(ByUser, 1, FixAction)), not(canDecide(ByOverseer, 1, FixAction)), overseerChoice(1) == NoAction,
      })
      .then(endRun(6, Done))
      .expect(and { inv, not(canDecide(ByUser, 1, FixAction)), not(fixHereOk(1)) })

  // Two Fix here messages get two turns. While the second message waits, Mark done is refused.
  run twoFixTwoTurnsTest =
    recorded(false).then(record(2, 2, false)).then(devDone(2))
      .then(decide(ByUser, 1, FixAction)).then(decide(ByUser, 2, FixAction))
      .then(resumeFix(2)).then(agentFixed(1, 2)).then(endFixTurn(2, Done))
      .expect(and { messageWaits(2), not(canMarkDone(2)) })
      .then(resumeFix(2)).then(agentFixed(2, 2)).then(endFixTurn(2, Done))
      .expect(and { inv, not(messageWaits(2)), ext(1).status == Fixed, ext(2).status == Fixed, canMarkDone(2) })

  // An unfiled extraction blocks Mark done, also while it is filing. A filing extraction takes no other decision
  // and no hint. The link lets Mark done pass.
  run unfiledBlocksDoneTest =
    recorded(false).then(devDone(2))
      .expect(and { onlyUnfiledBlock(2), not(canMarkDone(2)) })
      .then(decide(ByUser, 1, FileAction))
      .expect(and { not(canMarkDone(2)), not(canDecide(ByUser, 1, ScopeAction)), not(canDecide(ByUser, 1, DropAction)), not(canHint(1)) })
      .then(createIssue(1)).then(link(1))
      .expect(canMarkDone(2))
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2) })

  // The user starts a watch on the new Linear issue before the link. The link of Dev starts no second watch.
  run oneWatchTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, DevAction))
      .then(createIssue(1)).then(userStartsWatch(1)).then(link(1))
      .expect(and { inv, ext(1).status == Filed, ext(1).startedWatch == 0, ext(1).starts == 0 })

  // The overseer defers an extraction while Fix here is not available. A later run has a worktree, so the
  // choice of the overseer is Fix here, but the extraction stays with the user.
  run deferredStaysTest =
    recorded(true).then(devDone(2)).then(startDev(6)).then(hint(1, NoAction)).then(defer(1))
      .then(claim(6))
      .expect(and {
        inv, overseerChoice(1) == FixAction, not(canDecide(ByOverseer, 1, FixAction)), canDecide(ByUser, 1, FixAction),
      })

  // The turn of the message ends with no fix. The merge sets the fixing extraction back to unfiled and files it
  // as a leftover, so the watch does not end with it fixing.
  run fixingAtMergeTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(resumeFix(2)).then(endFixTurn(2, Done))
      .then(mergePr).then(checkMerged)
      .expect(and { inv, not(w.watchDone.get(2)), ext(1).status == Unfiled, ext(1).fileWakeup, ext(1).decidedBy == DecidedByWatchtower })
      .then(createIssue(1)).then(link(1)).then(ackFile(1))
      .then(checkMerged)
      .expect(and { inv, w.watchDone.get(2), ext(1).status == Filed })

  // A watch that the user marks done keeps its fixing extraction. The user sets it back to unfiled only after a
  // reopen.
  run fixingAtDoneTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(resumeFix(2)).then(endFixTurn(2, Done))
      .then(markDone(2))
      .expect(and { inv, w.watchDone.get(2), ext(1).status == Fixing, not(canUnfix(1)) })
      .then(reopen)
      .expect(canUnfix(1))
      .then(unfix(1))
      .expect(and { inv, not(canMarkDone(2)) })

  // WT-595: the user merges the PR on GitHub while the turn of the Fix here message runs. fix_extraction reads the
  // merge on GitHub and does not mark the extraction fixed. The merge sets it back to unfiled and files it as a
  // leftover.
  run fixAfterMergeTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(resumeFix(2)).then(mergePr)
      .expect(not(canFixed(1, 2)))
      .then(endFixTurn(2, Done))
      .then(checkMerged)
      .expect(and { inv, ext(1).status == Unfiled, ext(1).fileWakeup, ext(1).decidedBy == DecidedByWatchtower })

  // WT-595: the user picks Fix here after the merge on GitHub and before the runner stores it. The store of the
  // merge sets the extraction back to unfiled and withdraws the message that no turn got. The fixed route refuses
  // after the merge.
  run fixHereAfterMergeTest =
    recorded(false).then(devDone(2)).then(mergePr).then(decide(ByUser, 1, FixAction))
      .then(checkMerged)
      .expect(and {
        inv, ext(1).status == Unfiled, ext(1).fileWakeup, ext(1).decidedBy == DecidedByWatchtower, not(messageWaits(2)),
        not(canResumeFix(2)), not(canFixed(1, 2)),
      })

  // WT-595: the user marks the watch done while the extraction is fixing, and the PR then merges. The store of the
  // merge on the done watch changes no extraction. After a reopen, the next check sets the extraction back to
  // unfiled and files it as a leftover, so the watch does not end with it fixing.
  run fixingDoneMergeReopenTest =
    recorded(false).then(devDone(2)).then(decide(ByUser, 1, FixAction))
      .then(resumeFix(2)).then(endFixTurn(2, Done))
      .then(markDone(2)).then(mergePr).then(checkMergedDone)
      .expect(and { inv, w.watchDone.get(2), ext(1).status == Fixing, S3::pr(2).mergedSeen })
      .then(reopen).then(checkMerged)
      .expect(and {
        inv, not(w.watchDone.get(2)), not(S3::pr(2).mergeDone), ext(1).status == Unfiled, ext(1).fileWakeup,
        ext(1).decidedBy == DecidedByWatchtower,
      })
}
