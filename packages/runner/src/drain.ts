import { type Client, drainedNote, type Run, type RunnerDrain, type Team, type UnreadableRunError } from "@watchtower/contract";
import { abortable, sleep } from "./abort.ts";
import { rawKind } from "./errors.ts";

// The time between two reads of the drain record and of the running runs in drainRunner.
export const DRAIN_POLL_MS = 5_000;

// How a drain ended (WT-818). skipped: no record, the restart runs at once. idle: no non-ops run is running. until:
// until passed, and interrupted lists the runs that the restart cuts in a turn. listed is false when the list of the
// running runs failed at until: then interrupted has the runs of the last list that a read gives as running, or that
// have no read, and the drain does not know the runs that started after the last list. removed: the record is gone, for example
// after Force on the Ops page, or another drain replaced it. stopped: a person pressed Stop on the Ops page (stopAt of
// the record, WT-997): the drain removed the record, and the caller does no restart. aborted: the signal aborted the
// drain, and the caller does no restart.
export type DrainEnd =
  | { end: "skipped" }
  | { end: "idle" }
  | { end: "until"; interrupted: string[]; listed: boolean }
  | { end: "removed" }
  | { end: "stopped" }
  | { end: "aborted" };

export type DrainOptions = {
  client: Client;
  team: Team;
  // The ops run that drains, or null for make runner or make up in a console.
  opsRunId: string | null;
  // The sink of the messages: the timeline of the ops run, or stdout of the CLI.
  say: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
  now?: () => number;
};

// Drains the runner of the team before a restart (WT-818): writes the drain record that names the runner of the
// lease, waits until no non-ops run of the team runs, until until, until a person stops it (stopAt), or until the
// record is gone, then removes it. A record that the removal gives with a stopAt ends the drain as stopped, on each
// path: the stop of a person after the last read of the record also skips the restart (WT-997).
// The runner asks each running run to stop at a safe point (WT-847). For each run that leaves the list with a drained
// stop, the drain says that it stopped and its note, also at the end when the record is gone. At until, it says the runs
// that the restart cuts in a turn. When the list fails at until, it reads each run of the last list, and keeps only the
// runs that the read gives as running or that it cannot read.
// A failed read, a failed write, no live lease or no running run: no record, and the restart runs at once.
// The removal sends the since of its own record, so the record of another drain stays. After a failed write it
// sends none: the record ends at its until. An abort waits for the write to settle, then removes a stored record.
export async function drainRunner({
  client,
  team,
  opsRunId,
  say,
  signal = new AbortController().signal,
  pollMs = DRAIN_POLL_MS,
  now = Date.now,
}: DrainOptions): Promise<DrainEnd> {
  const call = <T>(promise: Promise<T>) => abortable(promise, signal);
  // The write of the record, from its start: an abort during the write waits until it settles, then removes the record
  // that it stored. An abort does not stop the request, so a removal before the end of the write can come first, and
  // the write then stores the record after the removal.
  let write: Promise<RunnerDrain> | null = null;
  let settled = false;
  // Removes the record that this drain wrote, and only that record: the api removes the record only when its since is
  // the same. removed is true when the removal did not fail. stopped is true when the record that went has a stopAt: a
  // person pressed Stop after the last read of the record (WT-997).
  const remove = async (own: RunnerDrain): Promise<{ removed: boolean; stopped: boolean }> => {
    try {
      const gone = await client.runner.endDrain({ team, since: own.since });
      return { removed: true, stopped: !!gone?.stopAt };
    } catch (err) {
      say(`The removal of the drain record failed (${err}). The record ends at ${own.until}.`);
      return { removed: false, stopped: false };
    }
  };
  const STOPPED = "A person stopped the drain. The restart does not run.";

  try {
    let runner: string;
    try {
      const { lease } = await call(client.runner.get({ team }));
      if (!lease || Date.parse(lease.expiresAt) <= now()) {
        say("No drain: no runner holds a lease that has not expired. The restart runs at once.");
        return { end: "skipped" };
      }
      runner = lease.runner;
    } catch (err) {
      if (signal.aborted) throw err;
      say(`No drain: the read of the lease failed (${err}). The restart runs at once.`);
      return { end: "skipped" };
    }

    let running: RunningRun[];
    try {
      running = await call(runningRuns(client, team));
    } catch (err) {
      if (signal.aborted) throw err;
      say(`No drain: no list of the running runs (${err}). The restart runs at once.`);
      return { end: "skipped" };
    }
    if (running.length === 0) {
      say("No drain: no run is running. The restart runs at once.");
      return { end: "skipped" };
    }

    // The local end of the drain: the time of the write plus the length of the record. The api starts the record after
    // the write leaves, so this end comes first, and a record that is gone before it is not one that ended at until.
    const sent = now();
    write = client.runner.drain({ opsRunId, runner }, { team });
    void write.then(
      () => (settled = true),
      () => (settled = true),
    );
    let record: RunnerDrain;
    try {
      record = await call(write);
    } catch (err) {
      if (signal.aborted) throw err;
      // The api can store the record and then not answer, for example a timeout. The drain knows no since, so it sends
      // no removal: a removal with no since also removes the record of another drain.
      say(`No drain: the write of the drain record failed (${err}). The restart runs at once. A record that the api stored ends at its until.`);
      return { end: "skipped" };
    }
    const deadline = sent + (Date.parse(record.until) - Date.parse(record.since));
    say(
      `The runner ${runner} claims no run and resumes no run until ${record.until}. It asks each running run to stop at a safe point. The drain waits for these running runs:`,
    );
    for (const r of running) say(`  ${r.line}`);
    // Says each run that left the list with a drained stop. A failed read of a run says nothing: the run left the list.
    const sayStopped = async (current: RunningRun[]) => {
      const ids = new Set(current.map((r) => r.id));
      for (const r of running) {
        if (r.id === null || ids.has(r.id)) continue;
        const note = await call(stoppedNote(client, r.id));
        if (note !== null) say(`Stopped at a safe point: ${r.line}. Note: ${note}`);
      }
    };

    // Each message of the wait once, until it changes.
    let last: string | null = null;
    const once = (line: string) => {
      if (line !== last) say(line);
      last = line;
    };
    for (;;) {
      const left = deadline - now();
      if (left > 0) await sleep(Math.min(pollMs, left), signal);
      signal.throwIfAborted();
      if (now() >= deadline) {
        let listed = true;
        try {
          const current = await call(runningRuns(client, team));
          await sayStopped(current);
          running = current;
        } catch (err) {
          if (signal.aborted) throw err;
          say(`No list of the running runs at the end of the drain (${err}). The last list follows.`);
          listed = false;
          // A run of the last list that stopped at a safe point, or that ended its turn another way, is not in a turn:
          // the restart does not cut it. A run with no ID, or a failed read, stays in the list.
          const left: RunningRun[] = [];
          for (const r of running) {
            const read = r.id === null ? null : await call(readRun(client, r.id));
            if (read?.note != null) say(`Stopped at a safe point: ${r.line}. Note: ${read.note}`);
            else if (read === null || read.status === "running") left.push(r);
          }
          running = left;
        }
        if ((await remove(record)).stopped) {
          say(STOPPED);
          return { end: "stopped" };
        }
        if (running.length === 0 && !listed) {
          say(`The drain ended at ${record.until}. No run of the last list is still in a turn.`);
          return { end: "until", interrupted: [], listed };
        }
        if (running.length === 0) {
          say("The drain ended: no run is running.");
          return { end: "idle" };
        }
        say(
          listed
            ? `The drain ended at ${record.until}. These runs are still in a turn, and the restart cuts them:`
            : `The drain ended at ${record.until}. These runs were in a turn at the last read, and the restart cuts each one that is still in a turn:`,
        );
        for (const r of running) say(`  ${r.line}`);
        say(RESUME_AFTER_CUT);
        return { end: "until", interrupted: running.map((r) => r.line), listed };
      }
      try {
        const { drain } = await call(client.runner.get({ team }));
        if (!drain || drain.runner !== record.runner || drain.since !== record.since) {
          // A run that stopped at a safe point since the last list gets its line before the end.
          try {
            await sayStopped(await call(runningRuns(client, team)));
          } catch (err) {
            if (signal.aborted) throw err;
          }
          say(drain ? "Another drain replaced the drain record." : "A person ended the drain.");
          return { end: "removed" };
        }
        // A stop of a person comes before the list of the runs: the restart does not run, whatever runs.
        if (drain.stopAt) {
          await remove(record);
          say(STOPPED);
          return { end: "stopped" };
        }
        const current = await call(runningRuns(client, team));
        await sayStopped(current);
        if (current.length === 0) {
          if ((await remove(record)).stopped) {
            say(STOPPED);
            return { end: "stopped" };
          }
          say("The drain ended: no run is running.");
          return { end: "idle" };
        }
        const changed = current.map((r) => r.line).join("\n") !== running.map((r) => r.line).join("\n");
        running = current;
        if (changed) {
          say("The drain waits for these running runs:");
          for (const r of running) say(`  ${r.line}`);
        }
        last = null;
      } catch (err) {
        if (signal.aborted) throw err;
        once(`No read of the drain (${err}). A new read each ${pollMs / 1000} s, until ${record.until}.`);
      }
    }
  } catch (err) {
    if (!signal.aborted) throw err;
    if (!write) {
      say("The drain stopped before its start.");
      return { end: "aborted" };
    }
    if (!settled) say("The drain stopped. It waits for the answer to the write of the drain record.");
    const stored = await write.then(
      (own) => own,
      () => null,
    );
    // A write that failed: no since, so no removal, as when the write fails with no abort.
    if (!stored) {
      say("The drain stopped before its start. A record that the api stored ends at its until.");
      return { end: "aborted" };
    }
    say((await remove(stored)).removed ? "The drain stopped before its end. The drain record is removed." : "The drain stopped before its end.");
    return { end: "aborted" };
  }
}

// What happens to a run that the restart cuts in a turn: the last line of the drain, and the drainNote of op_execute. An interrupt that is not a drained stop counts toward INTERRUPT_LIMIT of the api, so a
// run at the limit fails.
export const RESUME_AFTER_CUT =
  "A cut run resumes after the restart, unless it reached the limit of interrupts in a row (INTERRUPT_LIMIT): then it fails. A run that the restart cut before its agent started goes back to the queue.";

// A running run of the drain: its ID, null for an unreadable run without one, and its line.
type RunningRun = { id: string | null; line: string };

// The non-ops runs of the team that are running, one line each: the ID, the issue and the kind. A run that the
// contract cannot read counts unless its raw kind is ops.
async function runningRuns(client: Client, team: Team): Promise<RunningRun[]> {
  const { runs, unreadable } = await client.runs.listReadable({ status: "running", team });
  return [
    ...runs.filter((r) => r.status === "running" && r.kind !== "ops").map((r) => ({ id: r.id, line: runLine(r) })),
    ...unreadable.filter((err) => rawKind(err) !== "ops").map((err) => ({ id: err.runId ?? null, line: unreadableLine(err) })),
  ];
}

// The status of a run, and its note when the agent stopped it at a safe point with drain_stop: the run is interrupted,
// and its error is a drainedError. note is null for another end. Null when the read fails.
async function readRun(client: Client, runId: string): Promise<{ status: Run["status"]; note: string | null } | null> {
  try {
    const run = await client.runs.get(runId);
    return { status: run.status, note: run.status === "interrupted" ? (drainedNote(run.error)?.trim() ?? null) : null };
  } catch {
    return null;
  }
}

// The note of a run that the agent stopped at a safe point with drain_stop. Null for another end, or when the read
// fails.
async function stoppedNote(client: Client, runId: string): Promise<string | null> {
  return (await readRun(client, runId))?.note ?? null;
}

function runLine(run: Run): string {
  return `${run.id} ${run.issue ?? "no issue"} ${run.kind ?? "from status"}`;
}

function unreadableLine(err: UnreadableRunError): string {
  return `${err.runId ?? "without an ID"} ${rawKind(err) ?? "no kind"} (unreadable)`;
}
