import { type Client, LEASE_TTL_MS } from "@watchtower/contract";
import { sleep } from "./abort.ts";

// The longest wait for an answer to a take of the lease. A take that times out skips the tick.
export const LEASE_TIMEOUT_MS = 10_000;
// The longest time between two renews of the lease that this runner holds. It is well below LEASE_TTL_MS,
// so that the lease stays when some renews in a row fail or time out.
export const LEASE_RENEW_MS = 10_000;
// The error of a turn that the runner aborted when it had no held renew of the lease for LEASE_TTL_MS (WT-589).
export const LEASE_LAPSED = `The runner aborted the turn: no renew of the runner lease held for ${LEASE_TTL_MS / 1000} s.`;
// The clock of the abort deadline and of the claim age. setTimeout runs on a monotonic clock, so a jump of the
// wall clock (Date.now) does not move the deadline.
const monotonic = () => performance.now();

// held: this runner works on this tick. waiting: another runner holds the lease and this runner never held it.
// lost: another runner took the lease from this runner. failed: no answer from the API, so the tick is skipped.
export type LeaseTake = "held" | "waiting" | "lost" | "failed";

// The runner lease of one runner process: the take, the renew, the lapse and the abort deadline. The other parts
// of the runner read its state through lapsed, lost, held and heldAge.
export function createLease({
  client,
  lease,
  log,
  onLapse,
}: {
  client: Client;
  // The ID and the pid of this runner process.
  lease: { runner: string; pid: number };
  log: (message: string) => void;
  // Called at the abort deadline: the runner aborts its turns with LEASE_LAPSED.
  onLapse: () => void;
}) {
  // True from the abort deadline of the lease until the next held renew: the runner aborted its turns. A turn
  // that begins then is aborted at once, also a first turn, and the runner claims no run.
  let leaseLapsed = false;
  // True after a take gave lost: another runner took the lease. The runner claims and resumes no run, and serve
  // ends after the work of the tick.
  let leaseLost = false;
  // True after the first take of the lease. A 409 after it means that another runner took the lease.
  let leaseHeld = false;
  // The ID of the holder of the last wait that the runner logged, and the last error of a take. Each logs once.
  let leaseWaitLog = "";
  let leaseErrorLog = "";
  // The time of the request of the last take that the API answered with held, on the monotonic clock: a change of
  // the wall clock does not move the abort deadline or the claim age.
  let leaseHeldAt = -Infinity;
  // The take in flight. One take at a time: a renew during the work of a tick and the take of the next tick
  // share it.
  let taking: Promise<LeaseTake> | undefined;
  // The timer of the abort deadline: LEASE_TTL_MS after leaseHeldAt. The API sets the end of the lease with
  // the time that it got the take, which is not before the request, so the abort comes before another runner
  // can take the lease. It stays after the end of serve, as stop() can wait for a first turn, and the end of
  // stop() clears it.
  let leaseDeadline: ReturnType<typeof setTimeout> | undefined;

  // The abort deadline passed with no held renew. The runner aborts each turn in progress, as stop() does, so
  // that no second agent runs on the same session and worktree. The next held renew ends the lapse.
  function lapseLease(): void {
    leaseDeadline = undefined;
    if (leaseLapsed) return;
    leaseLapsed = true;
    log(`lease: no held renew of the runner lease for ${LEASE_TTL_MS / 1000} s. The runner aborts its turns, and claims and resumes nothing until a renew holds the lease.`);
    onLapse();
  }

  function armLeaseDeadline(asked: number): void {
    clearTimeout(leaseDeadline);
    leaseDeadline = setTimeout(lapseLease, Math.max(0, asked + LEASE_TTL_MS - monotonic()));
  }

  // Takes or renews the lease. The turns in progress go on after a failed take, until the abort deadline:
  // LEASE_TTL_MS after the request of the last held renew. After lost, the stop interrupts them.
  async function takeLease(): Promise<LeaseTake> {
    let result;
    const asked = monotonic();
    try {
      result = await client.runner.lease(lease, { timeoutMs: LEASE_TIMEOUT_MS });
    } catch (err) {
      const line = `lease: ${err}. The runner skips this tick.`;
      if (line !== leaseErrorLog) log(line);
      leaseErrorLog = line;
      return "failed";
    }
    leaseErrorLog = "";
    const holder = result.lease;
    if (result.held) {
      if (!leaseHeld) log(`lease: this runner (pid ${lease.pid}) holds the runner lease.`);
      leaseHeld = true;
      leaseHeldAt = asked;
      leaseWaitLog = "";
      armLeaseDeadline(asked);
      if (leaseLapsed) {
        leaseLapsed = false;
        log("lease: a renew holds the runner lease again. The runner claims and resumes runs again.");
      }
      return "held";
    }
    if (leaseHeld) {
      log(`lease: the runner with pid ${holder.pid} took the runner lease. This runner stops.`);
      leaseLost = true;
      return "lost";
    }
    if (holder.runner !== leaseWaitLog) {
      log(`lease: the runner with pid ${holder.pid} holds the runner lease until ${holder.expiresAt}. This runner waits for it.`);
    }
    leaseWaitLog = holder.runner;
    return "waiting";
  }

  // takeLease(), or the take in flight.
  function renewLease(): Promise<LeaseTake> {
    taking ??= takeLease().finally(() => (taking = undefined));
    return taking;
  }

  // Runs the work of a tick, and renews the lease each LEASE_RENEW_MS until the work ends. A poll or a claim can
  // take longer than LEASE_TTL_MS, for example a slow git fetch, Linear or api call. Without these renews the
  // abort deadline passes while the api answers, and each turn gets an interrupt that counts toward
  // INTERRUPT_LIMIT. The renews stop after a lost, and the work ends before serve sees the lost.
  async function renewDuring(work: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const ended = new AbortController();
    const until = AbortSignal.any([ended.signal, signal]);
    const renewing = (async () => {
      while (!leaseLost && !until.aborted) {
        await sleep(LEASE_RENEW_MS, until);
        if (!until.aborted) await renewLease();
      }
    })();
    try {
      await work();
    } finally {
      ended.abort();
      // A take in flight ends before serve goes on, so that no take comes after the release of stop.
      await renewing;
    }
  }

  return {
    renewLease,
    renewDuring,
    lapsed: () => leaseLapsed,
    lost: () => leaseLost,
    held: () => leaseHeld,
    // The time since the request of the last held take, on the monotonic clock. Infinity before the first.
    heldAge: () => monotonic() - leaseHeldAt,
    // Clears the abort deadline. The end of stop() calls it.
    clearDeadline: () => clearTimeout(leaseDeadline),
  };
}
