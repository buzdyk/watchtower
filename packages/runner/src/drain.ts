import { ApiRequestError, type Client, type Run, type RunnerDrain, type Team, type UnreadableRunError } from "@watchtower/contract";
import { abortable, sleep } from "./abort.ts";
import { rawKind } from "./errors.ts";

// The time between two reads of the drain record and of the running runs in drainRunner.
export const DRAIN_POLL_MS = 5_000;

// How a drain ended (WT-818). skipped: no record, the restart runs at once. idle: no non-ops run is running. until:
// until passed, and interrupted lists the runs that the restart interrupts. removed: the record is gone, for example
// after "Go on now", or another drain replaced it. aborted: the signal aborted the drain, and the caller does no
// restart.
export type DrainEnd =
  | { end: "skipped" }
  | { end: "idle" }
  | { end: "until"; interrupted: string[] }
  | { end: "removed" }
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

// Drains the runner of the team before a restart (WT-818). It writes the drain record that names the runner of the
// lease. Then it waits until no non-ops run of the team is running, until until, or until the record is gone. Then it
// removes the record and says how the drain ended. A read or a write that fails, no lease that has not expired, or no
// running run: no record, and the restart runs at once. An abort during or after the write waits until the write
// settles, then removes the record.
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
  let record: RunnerDrain | null = null;
  // The write of the record, from its start: an abort during the write waits until it settles, then removes the record.
  // An abort does not stop the request, so a removal before the end of the write can come first, and the write then
  // stores the record after the removal.
  let write: Promise<RunnerDrain> | null = null;
  let settled = false;
  // True when the removal did not fail.
  const remove = async (): Promise<boolean> => {
    try {
      await client.runner.endDrain({ team });
      return true;
    } catch (err) {
      say(`The removal of the drain record failed (${err}). The record ends at ${record?.until ?? "its until"}.`);
      return false;
    }
  };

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

    let running: string[];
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
    try {
      record = await call(write);
    } catch (err) {
      if (signal.aborted) throw err;
      say(`No drain: the write of the drain record failed (${err}). The restart runs at once.`);
      // The api can store the record and then not answer, for example a timeout. Remove it, else it stops the claims
      // of the runner until its until. A 4xx answer stored no record: no removal, because the removal also removes
      // the record of another caller.
      if (!refused(err)) await remove();
      return { end: "skipped" };
    }
    const deadline = sent + (Date.parse(record.until) - Date.parse(record.since));
    say(`The runner ${runner} claims no run and resumes no run until ${record.until}. The drain waits for these running runs:`);
    for (const line of running) say(`  ${line}`);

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
        try {
          running = await call(runningRuns(client, team));
        } catch (err) {
          if (signal.aborted) throw err;
          say(`No list of the running runs at the end of the drain (${err}). The last list follows.`);
        }
        await remove();
        if (running.length === 0) {
          say("The drain ended: no run is running.");
          return { end: "idle" };
        }
        say(`The drain ended at ${record.until}. The restart interrupts these runs:`);
        for (const line of running) say(`  ${line}`);
        return { end: "until", interrupted: running };
      }
      try {
        const { drain } = await call(client.runner.get({ team }));
        if (!drain) {
          say("A person ended the drain.");
          return { end: "removed" };
        }
        if (drain.runner !== record.runner || drain.since !== record.since) {
          say("Another drain replaced the drain record.");
          return { end: "removed" };
        }
        const current = await call(runningRuns(client, team));
        if (current.length === 0) {
          await remove();
          say("The drain ended: no run is running.");
          return { end: "idle" };
        }
        if (current.join("\n") !== running.join("\n")) {
          running = current;
          say("The drain waits for these running runs:");
          for (const line of running) say(`  ${line}`);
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
    if (!settled) say("The drain stopped. It waits for the answer to the write of the drain record, then removes the record.");
    const failure = await write.then(
      () => null,
      (err: unknown) => err,
    );
    // A refused write stored no record: no removal, as after a write that failed.
    if (failure !== null && refused(failure)) {
      say("The drain stopped before its start.");
      return { end: "aborted" };
    }
    say((await remove()) ? "The drain stopped before its end. The drain record is removed." : "The drain stopped before its end.");
    return { end: "aborted" };
  }
}

// A 4xx answer to the write: the api stored no record.
function refused(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status < 500;
}

// The non-ops runs of the team that are running, one line each: the ID, the issue and the kind. A run that the
// contract cannot read counts unless its raw kind is ops.
async function runningRuns(client: Client, team: Team): Promise<string[]> {
  const { runs, unreadable } = await client.runs.listReadable({ status: "running", team });
  return [
    ...runs.filter((r) => r.status === "running" && r.kind !== "ops").map(runLine),
    ...unreadable.filter((err) => rawKind(err) !== "ops").map(unreadableLine),
  ];
}

function runLine(run: Run): string {
  return `${run.id} ${run.issue ?? "no issue"} ${run.kind ?? "from status"}`;
}

function unreadableLine(err: UnreadableRunError): string {
  return `${err.runId ?? "without an ID"} ${rawKind(err) ?? "no kind"} (unreadable)`;
}
