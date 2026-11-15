import type { Client, Wakeup } from "@watchtower/contract";

// The longest wait for each ack of a delivered wakeup, in the poll and at the stop. It is half of STOP_TIMEOUT of make runner
// (10 s), so that the release of the lease after the acks can get time before the SIGKILL. This is best effort:
// the acks after the turns can wait STOP_ACK_TIMEOUT_MS again, and the release can wait STOP_RELEASE_TIMEOUT_MS.
// A SIGKILL before an ack ends is a crash: the next runner can give that wakeup a turn. A SIGKILL before the
// release leaves the lease until it expires.
export const STOP_ACK_TIMEOUT_MS = 5_000;

// The longest wait of stop() for the background jobs, from the start of the stop. The stop acks run in the same
// window. Work of a job that is still in flight then ends with the exit of the process. A git or gh command of the
// job can go on after the exit, until the SIGKILL of the stop of make at STOP_TIMEOUT (WT-695, see docs/runner.md).
export const STOP_JOBS_TIMEOUT_MS = 5_000;

// The timeout of the release of the lease after the stop. It replaces LEASE_TIMEOUT_MS (10 s) for the release only,
// so that the jobs, the acks and the release fit inside STOP_TIMEOUT of make runner (10 s). That is true only with no
// work of idle() in flight (a turn, the work of a claimed run, a publish, a send of replies, a filing, a stop of a
// run) and no lease call in flight: a take or a renew at the SIGTERM can add up to LEASE_TIMEOUT_MS before the release.
export const STOP_RELEASE_TIMEOUT_MS = 3_000;

// The acks of the delivered wakeups: the wakeups whose turn started, and whose ack failed. This module is the one
// owner of delivered. The other modules change it only through its functions.
export function createAcks({ client, log }: { client: Client; log: (message: string) => void }) {
  // The wakeups whose turn started, and whose ack failed, by ID. The prompt of the turn has them, so a poll before a stop
  // acks them and starts no turn. stop() acks them before the exit, so that the next runner gives no turn to them.
  const delivered = new Map<string, Wakeup>();
  // The IDs of the wakeups in delivered whose agent did not start: their ack has delivered false.
  const unreached = new Set<string>();
  // The ack in flight of each delivered wakeup, by ID. Only ackDelivered reads it.
  const acking = new Map<string, Promise<void>>();

  // A wakeup whose turn started and whose ack failed: the ack only, with no turn. Each ack has the timeout
  // STOP_ACK_TIMEOUT_MS, so an api that does not answer holds the stop STOP_ACK_TIMEOUT_MS at most.
  // A stop can come while the ack of a poll is in flight. The ack of the stop then awaits that ack and sends
  // no second ack: the api gets one ack at a time, and a failed ack logs once. After a failed ack of the poll,
  // the stop does not send its ack, as with a failed ack of the stop.
  function ackDelivered(wakeup: Wakeup): Promise<void> {
    const inFlight = acking.get(wakeup.id);
    if (inFlight) return inFlight;
    // The callback of finally runs after the set, also when the ack fails at once.
    const ack = sendAck(wakeup).finally(() => acking.delete(wakeup.id));
    acking.set(wakeup.id, ack);
    return ack;
  }

  async function sendAck(wakeup: Wakeup): Promise<void> {
    try {
      await client.wakeups.ack(wakeup.id, unreached.has(wakeup.id) ? { delivered: false } : undefined, { timeoutMs: STOP_ACK_TIMEOUT_MS });
      delivered.delete(wakeup.id);
      unreached.delete(wakeup.id);
    } catch (err) {
      log(`ack ${wakeup.reason} ${wakeup.refId}: ${err}`);
    }
  }

  // The acks of the delivered wakeups go with the interrupts of the turns. A turn that a stop cuts can add a
  // wakeup to delivered, so the wakeups that came after the first acks get theirs after idle(). A failed ack
  // logs and does not hold the exit. A crash still loses the set: the next runner gives such a wakeup a turn.
  // idle: the end of the work of the runner.
  async function ackAtStop(idle: () => Promise<void>): Promise<void> {
    const acked = new Set(delivered.keys());
    const ackAll = (wakeups: Wakeup[]) =>
      Promise.all(wakeups.map((w) => ackDelivered(w)));
    const acks = ackAll([...delivered.values()]);
    await idle();
    await Promise.all([acks, ackAll([...delivered.values()].filter((w) => !acked.has(w.id)))]);
  }

  return {
    // True when the turn of the wakeup started, and its ack failed.
    has: (wakeupId: string) => delivered.has(wakeupId),
    // reached: false when the agent of the turn did not start, so the ack has delivered false.
    add(wakeup: Wakeup, reached = true): void {
      delivered.set(wakeup.id, wakeup);
      if (reached) unreached.delete(wakeup.id);
      else unreached.add(wakeup.id);
    },
    // Forgets each delivered wakeup that is not in ids, the IDs of the pending wakeups.
    prune(ids: Set<string>): void {
      for (const id of delivered.keys()) {
        if (ids.has(id)) continue;
        delivered.delete(id);
        unreached.delete(id);
      }
    },
    ackDelivered,
    ackAtStop,
  };
}

export type Acks = ReturnType<typeof createAcks>;
