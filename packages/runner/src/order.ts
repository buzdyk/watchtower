import { ApiRequestError, isClosed, type Client, type Run } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";

// The declared order of the dev runs (WT-120). A Linear "blocked by" relation decides the order: the runner
// stacks a dev run on the branch of its blocker, or holds the run while two or more blockers have a branch.
// At the claim, the blockers come from Linear: the copy that the sync keeps in the API (WT-106) can be one sync
// old, or not have the issue yet. The check of the queue on each poll reads the copy, so that a held run does not
// send a Linear request on each poll.

// base: the branch on origin that a new worktree starts from. Null: the default base of the runner.
// heldBy: the open blockers with a branch that hold the run. Empty when the run is not held.
export type Order = { base: string | null; heldBy: string[] };

export type OrderPort = {
  // The order of a dev run, at its claim or while it waits in the queue. atClaim: read the blockers from Linear.
  of: (run: Run, options?: { atClaim?: boolean }) => Promise<Order>;
};

const free: Order = { base: null, heldBy: [] };

// The team of a key: the part before the number, for example WT of WT-12.
const teamOf = (key: string) => key.slice(0, key.lastIndexOf("-"));

// The branch of the newest dev run in the runs, newest first. A run from before the kind was stored is a dev
// run when it has a branch.
export function lastDevBranch(runs: Run[]): string | null {
  return lastDevRun(runs)?.branch ?? null;
}

// The newest dev run with a branch in the runs, newest first.
const lastDevRun = (runs: Run[]) => runs.find((r) => (r.kind ?? "implementation") === "implementation" && r.branch);

// The order from the open blockers of the team of the issue, each with the branch of its last dev run, and the
// branches that origin has. A branch that origin does not have is no base. No blocker with a branch: the default
// base. One: its branch. Two or more: the run is held, as no base has the code of all of them.
export function pickOrder(blockers: { key: string; branch: string | null }[], remote: ReadonlySet<string>): Order {
  const based = blockers.filter((b) => b.branch !== null && remote.has(b.branch));
  if (based.length === 0) return free;
  if (based.length === 1) return { base: based[0]!.branch, heldBy: [] };
  return { base: null, heldBy: based.map((b) => b.key) };
}

export function createOrder({
  client,
  linear,
  github,
  root,
}: {
  client: Client;
  linear: Pick<LinearPort, "blockers">;
  github: GitHubPort;
  root: string;
}): OrderPort {
  // The blockers of the issue. At the claim, from Linear. Else from the API copy, where an issue that the sync did
  // not store yet has none: the claim reads Linear again.
  async function blockersOf(issue: string, atClaim: boolean) {
    if (atClaim) return linear.blockers(issue);
    try {
      return (await client.issues.get(issue)).blockers;
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return [];
      throw err;
    }
  }

  return {
    async of(run, { atClaim = false } = {}) {
      // Only a dev run gets a worktree, so only a dev run has an order. A run with a worktree keeps its base.
      if (run.kind !== "implementation" || !run.issue || run.worktree) return free;
      // An earlier dev run of the issue made its branch: the worktree keeps its branch, and the run takes the base
      // of that run from the API. A worktree that is made again from origin/<branch> has no other record of it.
      const earlier = lastDevRun((await client.runs.list({ issue: run.issue })).filter((r) => r.id !== run.id));
      if (earlier) return { base: earlier.base, heldBy: [] };
      // A blocker in another team has its code in another repo: it is no base and does not hold the run.
      const team = teamOf(run.issue);
      const open = (await blockersOf(run.issue, atClaim)).filter((b) => !isClosed(b) && teamOf(b.key) === team);
      if (open.length === 0) return free;
      const blockers = await Promise.all(
        open.map(async (b) => ({ key: b.key, branch: lastDevBranch(await client.runs.list({ issue: b.key })) })),
      );
      if (blockers.every((b) => b.branch === null)) return free;
      return pickOrder(blockers, new Set(await github.remoteBranches({ cwd: root })));
    },
  };
}
