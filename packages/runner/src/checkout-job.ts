import type { Client } from "@watchtower/contract";
import { type CheckoutPort, type CheckoutUpdate, failure, toReport } from "./checkout.ts";
import type { FetchQueue } from "./fetch-queue.ts";
import { periodic } from "./periodic.ts";
import { masked } from "./run-env.ts";
import type { TeamClient } from "./team.ts";

// The reason of a check while a turn runs in the primary checkout. A skip gives it after the blocker of
// an update, or alone when no blocker stops an update.
const TURN_IN_CHECKOUT = "a turn runs in the checkout";

// The update of the primary checkout in the background: the update, the skip, the check during a turn there and
// the report. Between enter and leave of a run, no update starts: a check runs in its place.
export function createCheckoutJob({
  client,
  port,
  root,
  checkoutMs,
  queue,
  env,
  leaseGone,
  now,
  log,
}: {
  client: TeamClient;
  // Without it, nothing updates the checkout.
  port: CheckoutPort | undefined;
  // The primary checkout, for the log line of a fast-forward.
  root: string;
  checkoutMs: number;
  queue: FetchQueue;
  env: NodeJS.ProcessEnv;
  // True when the runner has no held renew of the lease: then the job sends no report.
  leaseGone: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  // True after stop(). The update, the skip and the check do not start then.
  let stopped = false;
  // The runs with a turn in the primary checkout. The checkout updates only when it has no such turn,
  // so that no agent reads files that change under it.
  const inRoot = new Set<string>();
  // The update of the checkout. updateCheckout keeps the wait of checkoutMs, because a check of the checkout also restarts that wait.
  const updating = periodic({ name: "checkout", every: 0, run: (signal) => runCheckoutUpdate(signal), now, log });
  // A check of the checkout during a turn there: a fetch and a count, with no fast-forward. No turn waits for it.
  let checking: Promise<void> | undefined;
  // The fetch and the count of a skip that the local blockers gave, after the update returned. No run waits for it.
  let skipping: Promise<void> | undefined;
  let lastCheckoutAt = -Infinity;
  // The last result that the runner logged. A skip with the same reason logs once, not on each tick.
  let lastCheckoutLog = "";
  // The reports of the updates to the API. A turn in the checkout does not wait for them.
  let reporting: Promise<void> | undefined;

  // Fast-forwards the primary checkout in the background, at most once each checkoutMs. force skips the wait,
  // for a run that starts there. At most one update at a time, and none during a turn there: then the runner
  // only checks the checkout. A failed update leaves the checkout as it is. The update reads the local blockers
  // first, out of the queue of the fetches. A blocker returns the update at once, and skipCheckout fetches,
  // counts and reports in the queue. A failed read is a blocker, and its error is the reason of the skip.
  function updateCheckout(force = false): Promise<void> {
    if (!port || stopped) return Promise.resolve();
    if (updating.active) return updating.kick().then(() => {});
    // A skip in the background reads the checkout that it found blocked. A new update waits for the next call.
    if (skipping) return Promise.resolve();
    // A last update in the future means that the clock stepped back. The wait then has passed.
    const since = now() - lastCheckoutAt;
    if (!force && since >= 0 && since < checkoutMs) return Promise.resolve();
    if (inRoot.size) {
      checkCheckout(port);
      return Promise.resolve();
    }
    lastCheckoutAt = now();
    return updating.kick().then(() => {});
  }

  // The fast-forward of the checkout. stop() aborts the signal.
  function runCheckoutUpdate(signal: AbortSignal): Promise<void> {
    const update = port!;
    return update
      .blocked()
      // A read that fails, such as a docker compose ls that times out, is a blocker. A full update would
      // read the stacks again and wait for the same timeout. The skip gives no current for this blocker.
      .then(
        (blocked) => (blocked === null ? null : { reason: blocked, failed: false }),
        (err: unknown) => ({ reason: failure(err), failed: true }),
      )
      .then((blocked) => {
        // stop() can come while the update reads the blockers, or waits for a fetch. The update does not start then.
        if (signal.aborted) return;
        if (blocked !== null) return skipCheckout(update, blocked.reason, blocked.failed);
        return queue.inFetchQueue(() =>
          (signal.aborted ? Promise.resolve(undefined) : update.update()).then((result) => result && settleCheckout(update.base, result)),
        );
      })
      .catch((err) => log(`checkout: ${err}`));
  }

  // The fetch and the count of a skip that blocked() gave. It waits in the queue of the fetches, and no
  // caller waits for it. It fast-forwards nothing. failed says that blocked() threw.
  function skipCheckout(update: CheckoutPort, blocked: string, failed: boolean): void {
    skipping = queue
      .inFetchQueue(() =>
        (stopped ? Promise.resolve(undefined) : update.skip(blocked, failed)).then((result) => result && settleCheckout(update.base, result)),
      )
      .catch((err) => log(`checkout: ${err}`))
      .finally(() => (skipping = undefined));
  }

  // During a turn in the checkout, the runner fetches and counts, and reports the state, so that the web
  // app does not say that the runner stopped its reports. A checkout at origin/<base> is current, else the
  // report is a skip. The fetch moves only refs. The caller does not wait.
  function checkCheckout(update: CheckoutPort): void {
    if (checking) return;
    lastCheckoutAt = now();
    // The check fetches too, so it waits in the queue of the fetches.
    checking = queue
      .inFetchQueue(() =>
        (stopped ? Promise.resolve(undefined) : update.check(TURN_IN_CHECKOUT)).then((result) => result && settleCheckout(update.base, result)),
      )
      .catch((err) => log(`checkout: ${err}`))
      .finally(() => (checking = undefined));
  }

  function settleCheckout(base: string, result: CheckoutUpdate): void {
    const line =
      result.status === "updated"
        ? `checkout: fast-forwarded ${root} from ${result.from.slice(0, 7)} to ${result.to.slice(0, 7)}`
        : result.status === "skipped"
          ? `checkout: not updated: ${result.reason}`
          : "";
    if (line && line !== lastCheckoutLog) log(line);
    lastCheckoutLog = line;
    reportCheckout(base, result);
  }

  // The web app shows the last report, so the user sees a checkout that stays old. The reports go
  // one after the other, so the API keeps the newest. The reason is the error text of git or docker, so
  // it leaves the runner without the secret values, as a run error does. In a lapse of the lease, the job sends no
  // report: another runner can hold the lease. The next update or check reports.
  function reportCheckout(base: string, result: CheckoutUpdate): void {
    const report = toReport(base, result);
    if (report.reason) report.reason = masked(report.reason, env);
    const next: Promise<void> = (reporting ?? Promise.resolve())
      .then(() => (leaseGone() ? undefined : client.checkout.report(report)))
      .then(
        () => undefined,
        (err) => log(`checkout: report failed: ${err}`),
      )
      .finally(() => {
        if (reporting === next) reporting = undefined;
      });
    reporting = next;
  }

  return {
    updateCheckout,
    // A turn of the run starts in the primary checkout: no update starts until leave.
    enter: (runId: string) => void inRoot.add(runId),
    leave: (runId: string) => void inRoot.delete(runId),
    // The update that runs, or undefined when none runs.
    running: () => (updating.active ? updating.kick() : undefined),
    // Aborts the update, and waits for it, the skip, the check and then the reports.
    async stop(): Promise<void> {
      stopped = true;
      await Promise.all([updating.stop(), skipping, checking]);
      await reporting;
    },
  };
}
