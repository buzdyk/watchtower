import type { Client, DiskSpace, ReportDisk } from "@watchtower/contract";
import { DOCKER_DISK, type DiskPort, formatGib, lowDisks, PRUNE_COOLDOWN_MS } from "./disk.ts";
import type { ExecResult } from "./ops.ts";
import { periodic } from "./periodic.ts";
import type { TeamClient } from "./team.ts";

// The lines at the end of the output of the prune that the log keeps.
const PRUNE_LOG_LINES = 10;

// The check of the disks in the background: the check, the report, the hold of the runs, and the prune of a low
// docker disk with its cooldown.
export function createDiskJob({
  client,
  port,
  diskReportMs,
  leaseGone,
  now,
  log,
}: {
  client: TeamClient;
  port: DiskPort;
  diskReportMs: number;
  // True when the runner has no held renew of the lease: then the job sends no report.
  leaseGone: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  // A check of the disks. Calls that come while it runs share it. A run gives true when a disk holds the runs.
  const diskChecking = periodic({ name: "disk", every: 0, run: (signal) => checkDisk(signal), now, log });
  let lastDiskReportAt = -Infinity;
  // The low disks and the read errors of the last report. A change logs once and reports at once.
  let lastDiskState = "";
  let lastDiskHeld = false;
  let diskReporting: Promise<void> | undefined;
  // The error of the last report that failed. A failed report sends again on each check, so the same error
  // logs once.
  let lastDiskReportError = "";
  // The prune (bin/prune) that runs on a low docker disk, with the check after it. stop() does not wait for it. The
  // cooldown starts at the end of a prune, so startPrune keeps it.
  const pruning = port.prune && periodic({ name: "disk", every: 0, run: (signal) => runPrune(signal), now, log });
  let lastPruneEndedAt = -Infinity;

  // True when a disk has less free space than the limit: then the runner starts no agent turn, and the
  // wakeups stay pending until the disk has space again. A run that runs goes on. A disk that the runner
  // cannot read holds nothing, and the web app shows its error.
  // After stop(), a check that settles holds the claims and the resumes, and logs and reports nothing.
  async function diskHeld(): Promise<boolean> {
    return (await diskChecking.kick({ force: true })) ?? true;
  }

  async function checkDisk(signal: AbortSignal): Promise<boolean> {
    let disks: DiskSpace[];
    try {
      disks = await port.check();
    } catch (err) {
      if (signal.aborted) return true;
      log(`disk: ${err}`);
      return false;
    }
    if (signal.aborted) return true;
    // An error after the read holds nothing, as a failed read does.
    try {
      const low = lowDisks(disks, port.minFree);
      const held = low.length > 0;
      const errors = disks.filter((d) => d.error !== null).map((d) => `cannot read ${d.path}: ${d.error}`);
      // The free space changes on each check, so a line logs when the hold, the low disks or the errors change.
      const state = JSON.stringify([low.map((d) => d.path), errors]);
      if (state !== lastDiskState) {
        if (held) {
          const each = low.map((d) => `${d.path} has ${formatGib(d.free!)} free`).join(", ");
          log(`disk: ${each}, less than ${formatGib(port.minFree)}. The runner claims no run and resumes no run until the disk has space.`);
        } else if (lastDiskHeld) {
          log("disk: no disk is below the limit. Runs start again.");
        }
        for (const e of errors) log(`disk: ${e}`);
      }
      lastDiskHeld = held;
      // A last report in the future means that the clock stepped back. The wait then has passed.
      const sinceReport = now() - lastDiskReportAt;
      if (state !== lastDiskState || sinceReport < 0 || sinceReport >= diskReportMs) {
        lastDiskState = state;
        lastDiskReportAt = now();
        reportDisk({ minFree: port.minFree, disks, held }, state);
      }
      if (low.some((d) => d.path === DOCKER_DISK)) startPrune();
      return held;
    } catch (err) {
      log(`disk: ${err}`);
      return false;
    }
  }

  // On a low docker disk, runs bin/prune in the background, then checks the disks again. The prune frees
  // only the docker disk, so a low / starts no prune. One prune at a time, and none for PRUNE_COOLDOWN_MS
  // after the last one ended. The port settles the prune by its time limit, so a hung prune does not stop the
  // prunes for good.
  function startPrune(): void {
    // A last prune that ended in the future means that the clock stepped back. The cooldown then has passed.
    const since = now() - lastPruneEndedAt;
    if (!pruning || port.minFree <= 0 || pruning.active || (since >= 0 && since < PRUNE_COOLDOWN_MS)) return;
    void pruning.kick();
  }

  async function runPrune(signal: AbortSignal): Promise<void> {
    log(`disk: ${DOCKER_DISK} is low, the runner runs bin/prune`);
    let result: ExecResult;
    try {
      result = await port.prune!();
    } catch (err) {
      result = { exitCode: 127, output: `${err instanceof Error ? err.message : String(err)}\n` };
    }
    lastPruneEndedAt = now();
    if (signal.aborted) return;
    log(`disk: bin/prune exited with code ${result.exitCode}`);
    for (const line of lastLines(result.output, PRUNE_LOG_LINES)) log(`disk: ${line}`);
    // A check that started before the end of the prune does not see the space that it freed.
    if (diskChecking.active) await diskChecking.kick();
    if (!signal.aborted) await diskHeld();
  }

  // The web app shows the last report. The reports go one after the other, so the API keeps the newest.
  // When a report fails and no later check changed the state, the next check reports again, so that the
  // web app does not show an old hold for diskReportMs. The state stays, so the next check logs nothing again.
  // In a lapse of the lease, the job sends no report: another runner can hold the lease. The next check then
  // reports again, as after a failed report.
  function reportDisk(report: ReportDisk, state: string): void {
    const unsent = () => {
      if (lastDiskState === state) lastDiskReportAt = -Infinity;
    };
    const next: Promise<void> = (diskReporting ?? Promise.resolve())
      .then(() => {
        if (leaseGone()) return unsent();
        return client.disk.report(report).then(
          () => {
            lastDiskReportError = "";
          },
          (err) => {
            const error = String(err);
            if (error !== lastDiskReportError) log(`disk: report failed: ${error}`);
            lastDiskReportError = error;
            unsent();
          },
        );
      })
      .finally(() => {
        if (diskReporting === next) diskReporting = undefined;
      });
    diskReporting = next;
  }

  return {
    held: diskHeld,
    // Aborts the check and waits for it, then for the reports. The port kills the prune, so stop() does not wait
    // for it.
    async stop(): Promise<void> {
      const checked = diskChecking.stop();
      void pruning?.stop();
      port.stop?.();
      await checked;
      await diskReporting;
    },
  };
}

// The last lines of the text that are not empty.
function lastLines(text: string, count: number): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "").slice(-count);
}
