import { join } from "node:path";
import type { Run } from "@watchtower/contract";
import { abortable, type SetupStep } from "./abort.ts";
import { message } from "./errors.ts";
import { TargetRepoError } from "./makefile.ts";
import { masked } from "./run-env.ts";
import type { StackSweepPort } from "./stacks.ts";
import { inWorktrees, type WorktreePort } from "./worktree.ts";
import type { RunnerContext } from "./context.ts";

// The worktree of a run: made through the queue of the fetches, and made again when the sweep removed it.
export function createRunWorktree(
  {
    client,
    env,
    log,
  }: Pick<RunnerContext, "client" | "env" | "log">,
  {
    worktrees,
    stacks,
    fetchOrigin,
  }: {
    worktrees: WorktreePort;
    stacks?: StackSweepPort;
    fetchOrigin: (cwd: string, signal?: AbortSignal, onStep?: (step: SetupStep) => void) => Promise<void>;
  },
) {
  // The worktree of a run that resumes or sends a reply round. The sweep removes the worktree of a done watch (WT-635),
  // and the user can reopen the watch after that. Then make worktree makes it again from the branch, and the run gets
  // the new path, which is the same path when make worktree finds no other worktree of the branch. The check waits for
  // the slot of the sweep that runs and for a make worktree of that worktree, not for a make worktree of other
  // worktrees. made: true when make worktree made the worktree again.
  // make worktree makes a worktree only in .worktrees/ of the repo of the runner. A gone worktree in another directory
  // is of another repo, for example before a change of WATCHTOWER_REPO: the call fails, and makes no worktree.
  // signal: the stop of the run. It goes to the fetch and to make worktree, and the call rejects after they end.
  async function liveWorktree(r: Run, worktree: string, signal?: AbortSignal): Promise<{ path: string; made: boolean }> {
    // A slot of the sweep that starts later reads the run as running, or its watch as open, and runs no make down and
    // no removal in the worktree. A slot that runs now can have read the runs before that change: the call waits for
    // the end of that slot only, not for a make worktree of another worktree in the queue.
    // A stop ends these waits at once: they own no process of this run.
    const slot = stacks?.slot();
    if (slot) await abortable(slot, signal);
    if (!r.issue || !r.branch || (await abortable(worktrees.present(worktree), signal))) return { path: worktree, made: false };
    // The same rule as the key of present: a make worktree of a path in .worktrees/ makes the worktree of its name.
    const dir = join(worktrees.root, ".worktrees");
    if (!inWorktrees(worktrees.root, worktree)) {
      throw new Error(`The worktree ${worktree} of the run is gone, and it is not in ${dir}/: make worktree does not make it again.`);
    }
    const made = await ensureWorktree({ key: r.issue, branch: r.branch, runId: r.id, ...(r.base ? { base: `origin/${r.base}` } : {}), ...(signal ? { signal } : {}) });
    if (made !== worktree) await client.runs.update(r.id, { worktree: made });
    log(`run ${r.id}: ${worktree} was gone, make worktree made ${made}`);
    return { path: made, made: true };
  }

  // make worktree fetches origin outside the queue of the fetches, so the runner fetches in the root through the
  // queue first, and make skips its fetch. Only the fetch waits in the queue, not the install. A fetch that fails
  // logs as the WARN line of the script, and make runs on the refs that it has. When make then fails, its error
  // gets the masked error of the fetch, because the fetch is a possible cause. A TargetRepoError comes before make
  // worktree, so it does not get the error of the fetch.
  // signal: the stop of the run. An abort during the fetch rejects with its reason, with no WARN line, and make does
  // not run. An abort during make rejects after make exits. onStep: called at the start of each wait and of each
  // process, for the log line of a runner stop.
  async function ensureWorktree(input: {
    key: string;
    branch: string;
    base?: string;
    runId?: string;
    signal?: AbortSignal;
    onStep?: (step: SetupStep) => void;
  }): Promise<string> {
    const { signal, onStep } = input;
    let fetchError: string | undefined;
    try {
      onStep?.({ name: "the wait for git fetch", signal: null });
      await fetchOrigin(worktrees.root, signal, onStep);
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      fetchError = masked(message(err), env);
      log(`make worktree NAME=${input.key.toLowerCase()}: WARN: git fetch origin failed: ${fetchError}`);
    }
    try {
      // make worktree waits for the slot of the sweep that runs. A later slot reads this claimed run.
      onStep?.({ name: "the wait for make worktree", signal: null });
      return await worktrees.ensureWorktree({ ...input, fetched: true });
    } catch (err) {
      if (fetchError === undefined || err instanceof TargetRepoError || signal?.aborted) throw err;
      throw new Error(`${message(err)} (before make worktree, git fetch origin failed: ${fetchError})`, { cause: err });
    }
  }

  return { liveWorktree, ensureWorktree };
}
