import { ApiRequestError, isClosed, type Client, type Run } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";

// The declared order of the dev runs (WT-120). A Linear "blocked by" relation decides the order: the runner
// stacks a dev run on the branch of its blocker, or holds the run while two or more blockers have a branch.
// The blockers come from the copy that the sync keeps in the API (WT-106).

// base: the branch on origin that a new worktree starts from. Null: the default base of the runner.
// heldBy: the open blockers with a branch that hold the run. Empty when the run is not held.
export type Order = { base: string | null; heldBy: string[] };

export type OrderPort = {
  // The order of a dev run, at its claim or while it waits in the queue.
  of: (run: Run) => Promise<Order>;
};

const free: Order = { base: null, heldBy: [] };

// The team of a key: the part before the number, for example WT of WT-12.
const teamOf = (key: string) => key.slice(0, key.lastIndexOf("-"));

// The branch of the newest dev run in the runs, newest first. A run from before the kind was stored is a dev
// run when it has a branch.
export function lastDevBranch(runs: Run[]): string | null {
  return runs.find((r) => (r.kind ?? "implementation") === "implementation" && r.branch)?.branch ?? null;
}

// The order from the open blockers of the team of the issue, each with the branch of its last dev run, and the
// branches that origin has. A branch that origin does not have is no base. No blocker with a branch: the default
// base. One: its branch. Two or more: the run is held, as no base has the code of all of them.
export function pickOrder(blockers: { key: string; branch: string | null }[], remote: ReadonlySet<string>): Order {
  const based = blockers.filter((b) => b.branch !== null && remote.has(b.branch));
  if (based.length === 0) return free;
  if (based.length === 1) return { base: based[0]!.branch, heldBy: [] };
  return { base: null, heldBy: based.map((b) => b.key) };
}

export function createOrder({ client, github, root }: { client: Client; github: GitHubPort; root: string }): OrderPort {
  // The blockers of the issue from the API copy. An issue that the sync did not store yet has none.
  async function blockersOf(issue: string) {
    try {
      return (await client.issues.get(issue)).blockers;
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return [];
      throw err;
    }
  }

  return {
    async of(run) {
      // Only a dev run gets a worktree, so only a dev run has an order. A run with a worktree keeps its base.
      if (run.kind !== "implementation" || !run.issue || run.worktree) return free;
      // An earlier dev run of the issue made its branch: the worktree keeps its branch and its base.
      const earlier = (await client.runs.list({ issue: run.issue })).filter((r) => r.id !== run.id);
      if (lastDevBranch(earlier)) return free;
      // A blocker in another team has its code in another repo: it is no base and does not hold the run.
      const team = teamOf(run.issue);
      const open = (await blockersOf(run.issue)).filter((b) => !isClosed(b) && teamOf(b.key) === team);
      if (open.length === 0) return free;
      const blockers = await Promise.all(
        open.map(async (b) => ({ key: b.key, branch: lastDevBranch(await client.runs.list({ issue: b.key })) })),
      );
      if (blockers.every((b) => b.branch === null)) return free;
      return pickOrder(blockers, new Set(await github.remoteBranches({ cwd: root })));
    },
  };
}
