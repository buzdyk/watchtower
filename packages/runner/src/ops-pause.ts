import type { RunStackService } from "@watchtower/contract";
import type { Exec, ExecOptions, Transcript } from "./ops-exec.ts";
import { CLEANUP_TRIES, DOCKER_PS_TIMEOUT_MS, DOCKER_TIMEOUT_MS, NOT_PAUSED, PAUSE_TIMER_MS, RETRY_MS, WATCHERS } from "./ops-steps.ts";

// The pause of the watchers of the checkout at cwd for the merge step and its cleanup. retryMs: the wait between two
// tries of an unpause, at most RETRY_MS. log: the stderr of the supervisor, for a watcher that stays paused.
export function createPause({
  exec,
  options,
  cwd,
  retryMs,
  log,
  compose,
  services,
}: {
  exec: Exec;
  options: ExecOptions;
  cwd: string;
  retryMs: number;
  log: (line: string) => void;
  compose: (...args: string[]) => Promise<string[]>;
  services: (timeout?: number) => Promise<RunStackService[]>;
}) {
  // Pauses each watcher that runs, all at the same time. A watcher that is paused already, for example after an unpause
  // that gave up, gets no pause, and gets the unpause too: docker compose up cannot start a paused container. A
  // failed read or pause goes in the output, and the merge runs all the same. A watcher whose pause failed gets the
  // unpause too: its state is not known. Null when no watcher gets an unpause.
  // end: unpauses them, and gives the ones that stay paused. After PAUSE_TIMER_MS from the first pause, a timer runs
  // end, also when the merge or its cleanup still runs, and calls early. So no watcher stays paused longer than
  // PAUSE_MAX_MS. Each call of end gives the same unpause.
  async function pause(out: Transcript, early: () => void): Promise<{ end: () => Promise<string[]> } | null> {
    const watchers = await services(DOCKER_PS_TIMEOUT_MS).then(
      (list) => list.filter((s) => WATCHERS.includes(s.name)),
      (err: Error) => {
        out.add(`${err.message}\nSo the supervisor paused no service for the merge.\n`);
        return [];
      },
    );
    const toUnpause = watchers.filter((s) => s.state === "paused").map((s) => s.name);
    if (toUnpause.length) out.add(`${toUnpause.join(" and ")} ${toUnpause.length === 1 ? "was" : "were"} paused before the merge step, so the supervisor unpauses ${toUnpause.length === 1 ? "it" : "them"} after it.\n`);
    const start = Date.now();
    const running = watchers.filter((s) => s.state === "running").map((s) => s.name);
    const argsOf = await Promise.all(running.map((service) => compose("pause", service)));
    const results = await Promise.all(argsOf.map((args) => exec("docker", args, { ...options, timeout: DOCKER_TIMEOUT_MS })));
    running.forEach((service, i) => {
      out.add(`$ docker ${argsOf[i]!.join(" ")}\n${results[i]!.output}`);
      // A pause that did not exit 0, for example after its timeout, can have paused the service all the same: the
      // service gets the unpause too. The unpause of a service that is not paused passes.
      toUnpause.push(service);
      if (results[i]!.exitCode !== 0) out.add(`docker compose pause exited with ${results[i]!.exitCode}, so the state of ${service} is not known. The merge runs, and the supervisor unpauses ${service} after it.\n`);
    });
    if (!toUnpause.length) return null;
    let ended: Promise<string[]> | null = null;
    const end = () => (ended ??= unpause(out, toUnpause));
    const timer = setTimeout(
      () => {
        early();
        out.add(`The merge step and its cleanup ran longer than ${PAUSE_TIMER_MS / 1000} s, so the supervisor unpauses ${toUnpause.join(" and ")} now.\n`);
        // The end of the step awaits the same unpause, and gets its error.
        end().catch(() => {});
      },
      Math.max(0, PAUSE_TIMER_MS - (Date.now() - start)),
    );
    return {
      end: () => {
        clearTimeout(timer);
        return end();
      },
    };
  }

  // Unpauses the watchers, all at the same time. Each watcher gets a new try after retryMs (at most RETRY_MS), up to
  // CLEANUP_TRIES tries, so its unpause ends by UNPAUSE_MAX_MS. Gives the ones that stay paused, and writes them to
  // log.
  async function unpause(out: Transcript, paused: string[]): Promise<string[]> {
    const argsOf = await Promise.all(paused.map((service) => compose("unpause", service)));
    const stays = await Promise.all(paused.map((service, i) => unpauseOne(out, service, argsOf[i]!)));
    const failed = paused.filter((_, i) => stays[i]);
    const left = failed.length ? await pausedOf(out, failed) : [];
    if (left.length) log(`ops: docker compose unpause failed, so ${left.join(" and ")} ${left.length === 1 ? "stays" : "stay"} paused. Run \`docker ${(await compose("unpause", ...left)).join(" ")}\` in ${cwd}.`);
    return left;
  }

  // Of the watchers whose unpause failed, the ones that docker compose ps gives as paused. A pause can fail because
  // the container exited or was removed after the ps before the pause. Then the unpause fails with another output
  // than "is not paused", and the service is not paused. When docker compose ps fails, each of them can be paused,
  // so each stays in the list. The ps comes after the tries of the unpause, so it does not make a pause longer.
  async function pausedOf(out: Transcript, failed: string[]): Promise<string[]> {
    const list = await services(DOCKER_PS_TIMEOUT_MS).catch((err: Error) => {
      out.add(`${err.message}\nSo the state of ${failed.join(" and ")} is not known, and the supervisor gives ${failed.length === 1 ? "it" : "them"} as paused.\n`);
      return null;
    });
    if (!list) return failed;
    const left: string[] = [];
    for (const service of failed) {
      const state = list.find((s) => s.name === service)?.state ?? "missing";
      if (state === "paused") left.push(service);
      else out.add(`docker compose ps gives ${service} as ${state}, so it is not paused.\n`);
    }
    return left;
  }

  // The tries of the unpause of one watcher. True when it stays paused.
  async function unpauseOne(out: Transcript, service: string, args: string[]): Promise<boolean> {
    for (let tries = 1; tries <= CLEANUP_TRIES; tries++) {
      if (tries > 1) await new Promise<void>((resolve) => setTimeout(resolve, Math.min(retryMs, RETRY_MS)));
      const result = await exec("docker", args, { ...options, timeout: DOCKER_TIMEOUT_MS });
      out.add(`$ docker ${args.join(" ")}\n${result.output}`);
      if (result.exitCode === 0) return false;
      // An unpause that timed out after it took effect, or the unpause of a service whose pause did not take
      // effect: docker says that the container is not paused. Then the service runs.
      if (NOT_PAUSED.test(result.output)) {
        out.add(`${service} is not paused, so it runs.\n`);
        return false;
      }
      out.add(`docker compose unpause exited with ${result.exitCode}.\n`);
    }
    return true;
  }

  return { pause };
}
