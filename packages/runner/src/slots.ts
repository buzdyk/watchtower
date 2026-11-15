// The count of the forced slots of the runner: a forced run (Run.forcedAt) takes one when each slot of maxRuns is
// taken. One, fixed.
export const FORCED_SLOTS = 1;

// The place of a turn: a slot of maxRuns, the forced slot, or no slot for a turn of a chat run (ADR 0038). A person
// leads a chat and waits for each reply, so a chat turn starts at once and does not count against maxRuns.
export type Place = "maxRuns" | "forced" | "chat";

// The slots of maxRuns and the forced slot: the claimed runs and the resume turns, with the controller of each run for
// its stop by the user. The turns of the chat runs are in their own set, out of the slots.
export function createSlots({
  maxRuns: initialMaxRuns,
  wake,
}: {
  maxRuns: number;
  // Starts a tick of serve at once.
  wake: () => void;
}) {
  // Issue key, or the watch ID of a run with no issue, or the chat ID of a chat run, to the work on its run. One run for
  // each at a time.
  const working = new Map<string, Promise<void>>();
  // IDs of the claimed runs whose work is in progress in this process, before and while their agent runs.
  const claimedIds = new Set<string>();
  // Run ID to the work of the claimed run, for the stop of the run: it waits for the end of the work.
  const claimTasks = new Map<string, Promise<void>>();
  // Run ID to the controller of the setup and the turn of the run: of a claimed run from the claim, of a resume from its
  // start. The stop of the run by the user aborts it with STOPPED_BY_USER. Each run has its own controller, so the stop
  // of one run does not abort the work on another run.
  const runStops = new Map<string, AbortController>();
  // Run IDs of the resume turns of the poll, from the start of resume() to its end. A resume turn takes a slot of
  // maxRuns, as a claimed run in working does. A publish, a send of replies and a filing start no agent turn and
  // take no slot.
  const resuming = new Set<string>();
  // Run IDs of the claimed runs and the resume turns in the forced slot. Each one is also in working or in resuming,
  // and takes no slot of maxRuns.
  const forced = new Set<string>();
  // Run IDs of the claimed runs and the resume turns of the chat runs. Each one is also in working or in resuming, and
  // takes no slot: neither a slot of maxRuns nor the forced slot. Chat turns have no limit: a person starts each turn.
  const chats = new Set<string>();
  // True when the last poll left a wakeup of an agent turn for lack of a slot. The claim then claims only a forced
  // run, into the forced slot, so that a slot of maxRuns that frees goes to that wakeup. Each poll sets it again.
  let slotWaiting = false;
  // The most agent turns at a time. A lower count stops no turn: no new turn starts until the turns are under it.
  let maxRuns = initialMaxRuns;

  // Called when a claimed run or a resume turn frees its slot. It starts a tick at once when a wakeup waits for a
  // slot, so that the wakeup does not wait for pollMs.
  function slotFreed(): void {
    if (slotWaiting) wake();
  }

  // A controller of the run for its stop by the user, in runStops.
  function runStop(runId: string): AbortController {
    const controller = new AbortController();
    runStops.set(runId, controller);
    return controller;
  }

  // Removes the controller of the run, when a later start did not replace it.
  function dropRunStop(runId: string, controller: AbortController): void {
    if (runStops.get(runId) === controller) runStops.delete(runId);
  }

  // The agent turns of the watch runs: the claimed runs and the resume turns, also those in the forced slot. Not the
  // chat turns.
  const active = () => working.size + resuming.size - chats.size;

  function take(runId: string, place: Place): void {
    if (place === "forced") forced.add(runId);
    if (place === "chat") chats.add(runId);
  }

  return {
    // True when a slot of maxRuns is free: the claimed runs and the resume turns out of the forced slot use less than
    // maxRuns.
    free: () => active() - forced.size < maxRuns,
    // True when the forced slot is free. A forced run takes it when no slot of maxRuns is free.
    forcedFree: () => forced.size < FORCED_SLOTS,
    maxRuns: () => maxRuns,
    // The turns for the runner report: maxRuns, the active turns of the watch runs, the turns in the forced slot, and
    // the chat turns.
    counts: () => ({ maxRuns, active: active(), forced: forced.size, chats: chats.size }),
    // A higher count starts a tick at once, so that the runner claims up to the new count.
    setMaxRuns(n: number): void {
      const higher = n > maxRuns;
      maxRuns = n;
      if (higher) wake();
    },
    // True when the last poll left a wakeup for lack of a slot.
    waiting: () => slotWaiting,
    // The start of a poll clears the wait. A poll that leaves a wakeup for lack of a slot sets it.
    clearWait: () => {
      slotWaiting = false;
    },
    wait: () => {
      slotWaiting = true;
    },
    slotFreed,
    // True when the issue key or the watch ID has a claimed run in progress in this runner.
    working: (key: string) => working.has(key),
    // True when the claimed run has its work in progress in this runner.
    claimed: (runId: string) => claimedIds.has(runId),
    // Takes a slot for a claimed run, and runs its work with the signal of its stop by the user. At the end of the
    // work, it calls end, then frees the slot. place: forced takes the forced slot, chat takes no slot.
    claim(key: string, runId: string, work: (signal: AbortSignal) => Promise<void>, end: () => void, place: Place = "maxRuns"): void {
      claimedIds.add(runId);
      take(runId, place);
      const controller = runStop(runId);
      const task = work(controller.signal).finally(() => {
        end();
        working.delete(key);
        forced.delete(runId);
        chats.delete(runId);
        claimedIds.delete(runId);
        claimTasks.delete(runId);
        dropRunStop(runId, controller);
        // A chat turn frees no slot of maxRuns.
        if (place !== "chat") slotFreed();
      });
      working.set(key, task);
      claimTasks.set(runId, task);
    },
    // The resume turn of the run takes a slot until resumeEnded. place: forced takes the forced slot, chat takes no
    // slot.
    resumeStarted: (runId: string, place: Place = "maxRuns") => {
      resuming.add(runId);
      take(runId, place);
    },
    resumeEnded: (runId: string) => {
      resuming.delete(runId);
      forced.delete(runId);
      chats.delete(runId);
    },
    runStop,
    dropRunStop,
    // The signal of the stop of the run by the user, or undefined when the run has no work in this runner.
    stopSignal: (runId: string) => runStops.get(runId)?.signal,
    // Aborts the controller of the run with the reason.
    abort: (runId: string, reason: unknown) => runStops.get(runId)?.abort(reason),
    // The work of the claimed run, or undefined.
    claimTask: (runId: string) => claimTasks.get(runId),
    // The work of each claimed run.
    claimTasks: () => [...working.values()],
  };
}

export type Slots = ReturnType<typeof createSlots>;
