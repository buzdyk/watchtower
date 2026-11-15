import { ApiRequestError, isClosed, type Client, type Run } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import type { TeamClient } from "./team.ts";

// The declared order of the dev runs (ADR 0018). A Linear "blocked by" relation stacks a dev run on the branch
// of its blocker, or holds the run while two or more blockers have a branch, or while a blocker has an active dev run
// and no branch on origin (ADR 0020). The claim reads the blockers from
// Linear. The check of the queue reads the sync copy in the API, so that a held run sends no Linear request on
// each poll.

// base: the branch on origin that a new worktree starts from. Null: the default base of the runner.
// heldBy: the open blockers that hold the run: each blocker with an active dev run and no branch on origin, and the
// blockers with a branch when two or more have one. Empty when the run is not held.
export type Order = { base: string | null; heldBy: string[] };

export type OrderPort = {
  // The order of a dev run, at its claim or while it waits in the queue. atClaim: read the blockers from Linear.
  of: (run: Run, options?: { atClaim?: boolean }) => Promise<Order>;
  // One check of the queue. Its calls read the branches of origin and the time of the last sync once. stopped: after
  // each await, the check of a run makes no other call when it gives true, and gives the hold that the run has.
  check: (stopped?: () => boolean) => (run: Run) => Promise<Order>;
  // The base when origin has the branch. Else null: the default base.
  onOrigin: (base: string | null) => Promise<string | null>;
  // The base of the branch of the issue: the base of its newest dev run, when origin has it. Else null.
  issueBase: (issue: string) => Promise<string | null>;
};

const free: Order = { base: null, heldBy: [] };

// The team of a key: the part before the number, for example WT of WT-12.
const teamOf = (key: string) => key.slice(0, key.lastIndexOf("-"));
const numberOf = (key: string) => Number(key.slice(key.lastIndexOf("-") + 1));

// Keys by team, then by number, as the API sorts the blockers of the copy.
const byKey = (a: string, b: string) => teamOf(a).localeCompare(teamOf(b)) || numberOf(a) - numberOf(b);

// The branch of the newest dev run in the runs, newest first. A run from before the kind was stored is a dev
// run when it has a branch.
export function lastDevBranch(runs: Run[]): string | null {
  return lastDevRun(runs)?.branch ?? null;
}

// The newest dev run with a branch in the runs, newest first.
const lastDevRun = (runs: Run[]) => runs.find((r) => (r.kind ?? "dev") === "dev" && r.branch);

// The statuses of an active run, as the API has them.
export const ACTIVE: readonly Run["status"][] = ["queued", "running", "waiting", "interrupted"];
const isActive = (status: unknown) => (ACTIVE as readonly unknown[]).includes(status);

// The order from the open blockers of the team of the issue, each with the branch of its last dev run and whether
// it has an active dev run, and the branches that origin has. A branch that origin does not have is no base. A
// blocker with an active dev run and no branch on origin holds the run: its branch can still come, and the run
// then stacks on it. No blocker with a branch: the default base. One: its branch. Two or more: the run is held,
// as no base has the code of all of them.
export function pickOrder(
  blockers: { key: string; branch: string | null; active?: boolean }[],
  remote: ReadonlySet<string>,
): Order {
  const onOrigin = (b: { branch: string | null }) => b.branch !== null && remote.has(b.branch);
  const based = blockers.filter(onOrigin);
  const coming = blockers.filter((b) => b.active && !onOrigin(b));
  if (coming.length) {
    const heldBy = [...coming, ...(based.length > 1 ? based : [])].map((b) => b.key);
    return { base: null, heldBy: heldBy.sort(byKey) };
  }
  if (based.length === 0) return free;
  if (based.length === 1) return { base: based[0]!.branch, heldBy: [] };
  return { base: null, heldBy: based.map((b) => b.key).sort(byKey) };
}

export function createOrder({
  client,
  linear,
  github,
  root,
}: {
  client: TeamClient;
  linear: Pick<LinearPort, "blockers">;
  github: GitHubPort;
  root: string;
}): OrderPort {
  // The reads that the runs of one check share. A new one for each check, so that each check reads them again.
  type Pass = { remote: () => Promise<ReadonlySet<string>>; lastSyncAt: () => Promise<string | null> };
  const once = <T>(read: () => Promise<T>) => {
    let value: Promise<T> | undefined;
    return () => (value ??= read());
  };
  const newPass = (): Pass => ({
    remote: once(async () => new Set(await github.remoteBranches({ cwd: root }))),
    lastSyncAt: once(async () => (await client.issues.syncStatus()).lastSyncAt),
  });

  // The blockers of the issue from the API copy. Null when the copy does not have the issue.
  async function copied(issue: string) {
    try {
      return (await client.issues.get(issue)).blockers;
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return null;
      throw err;
    }
  }

  const onOrigin = async (base: string | null, pass: Pass) => (base && (await pass.remote()).has(base) ? base : null);

  // The branch and the base of the newest dev run of the issue with a branch, other than the run. A run that the
  // contract cannot read comes after the runs that it can read. It counts when its raw kind is dev or
  // missing and its raw branch is a string: a newer runner made it, and its branch and its base still hold.
  async function earlierRun(issue: string, runId?: string): Promise<{ branch: string; base: string | null } | null> {
    return lastOf(await client.runs.listReadable({ issue }), runId);
  }

  type Listed = Awaited<ReturnType<TeamClient["runs"]["listReadable"]>>;
  function lastOf({ runs, unreadable }: Listed, runId?: string): { branch: string; base: string | null } | null {
    const read = lastDevRun(runs.filter((r) => r.id !== runId));
    if (read?.branch) return { branch: read.branch, base: read.base };
    for (const err of unreadable) {
      if (runId !== undefined && err.runId === runId) continue;
      const raw = (err.raw ?? {}) as { kind?: unknown; branch?: unknown; base?: unknown };
      if ((raw.kind ?? "dev") !== "dev" || typeof raw.branch !== "string" || !raw.branch) continue;
      return { branch: raw.branch, base: typeof raw.base === "string" ? raw.base : null };
    }
    return null;
  }

  // The branch of the last dev run of a blocker, and whether the blocker has an active dev run. A run that the
  // contract cannot read is active when its raw kind is dev or missing and its raw status is active.
  async function blockerRuns(issue: string): Promise<{ branch: string | null; active: boolean }> {
    const listed = await client.runs.listReadable({ issue });
    const dev = (kind: unknown) => (kind ?? "dev") === "dev";
    const active =
      listed.runs.some((r) => dev(r.kind) && isActive(r.status)) ||
      listed.unreadable.some((err) => {
        const raw = (err.raw ?? {}) as { kind?: unknown; status?: unknown };
        return dev(raw.kind) && isActive(raw.status);
      });
    return { branch: lastOf(listed)?.branch ?? null, active };
  }

  // True when the primary checkout or origin has the branch. False after the stop or a lost lease: origin is not read.
  async function branchExists(branch: string, pass: Pass, stopped: () => boolean) {
    if ((await github.head({ cwd: root, ref: `refs/heads/${branch}` })) !== null) return true;
    if (stopped()) return false;
    return (await pass.remote()).has(branch);
  }

  async function orderOf(run: Run, atClaim: boolean, pass: Pass, stopped: () => boolean = () => false): Promise<Order> {
    // Only a dev run gets a worktree, so only a dev run has an order. A run with a worktree keeps its base: the
    // claim of a run that went back to the queue after a restart writes the base again (WT-869). When origin does
    // not have that base, the run takes the default base: the blocker merged during the restart, and origin deleted
    // its branch. The worktree keeps its branch. The hold check skips a run with a worktree, so only the claim reads
    // this order.
    if (run.kind !== "dev" || !run.issue) return free;
    // After the stop or a lost lease, the run keeps its hold, and the caller does not write it.
    const kept: Order = { base: null, heldBy: run.heldBy };
    if (run.worktree) return { base: await onOrigin(run.base, pass), heldBy: [] };
    // The run has its own branch: an earlier claim of the run stored the branch and the base, and then a restart cut
    // it before make worktree ended. The branch exists when make made it: it starts off that base, and make does not
    // move it. So the run keeps the base, as an earlier dev run of the issue does below, and is not held. The live
    // blockers do not give the base again: a blocker that closed in the meantime would give the default base, and
    // the PR would then carry the commits of the blocker.
    const ownBranch = !!run.branch && (await branchExists(run.branch, pass, stopped));
    if (stopped()) return kept;
    if (ownBranch) {
      return { base: await onOrigin(run.base, pass), heldBy: [] };
    }
    // An earlier dev run of the issue made its branch: the worktree keeps its branch, and the run takes the base
    // of that run from the API. A worktree that is made again from origin/<branch> has no other record of it.
    // When origin does not have that base, the run takes the default base. The run keeps its branch and its base
    // before make worktree makes the branch. When make failed before that, the checkout and origin do not have the
    // branch, and the blockers give the order again.
    const earlier = await earlierRun(run.issue, run.id);
    if (stopped()) return kept;
    const earlierBranch = earlier !== null && (await branchExists(earlier.branch, pass, stopped));
    if (stopped()) return kept;
    if (earlier && earlierBranch) {
      return { base: await onOrigin(earlier.base, pass), heldBy: [] };
    }
    let found;
    if (atClaim) found = await linear.blockers(run.issue);
    else {
      // A held run stays held while the copy cannot show the blockers that held it: the last sync is not newer
      // than the hold, or the copy does not have the issue. Else the claim reads Linear and holds it again.
      const held = run.heldBy.length > 0;
      if (held) {
        const at = await pass.lastSyncAt();
        if (stopped()) return kept;
        if (!at || Date.parse(at) <= Date.parse(run.updatedAt)) return { base: null, heldBy: run.heldBy };
      }
      found = await copied(run.issue);
      if (stopped()) return kept;
      if (!found) return held ? { base: null, heldBy: run.heldBy } : free;
    }
    // A blocker in another team has its code in another repo: it is no base and does not hold the run.
    const team = teamOf(run.issue);
    const open = found.filter((b) => !isClosed(b) && teamOf(b.key) === team);
    if (open.length === 0) return free;
    const blockers = await Promise.all(open.map(async (b) => ({ key: b.key, ...(await blockerRuns(b.key)) })));
    if (stopped()) return kept;
    if (blockers.every((b) => b.branch === null && !b.active)) return free;
    return pickOrder(blockers, await pass.remote());
  }

  return {
    of: (run, { atClaim = false } = {}) => orderOf(run, atClaim, newPass()),
    check(stopped = () => false) {
      const pass = newPass();
      return (run) => orderOf(run, false, pass, stopped);
    },
    onOrigin: (base) => onOrigin(base, newPass()),
    async issueBase(issue) {
      return onOrigin((await earlierRun(issue))?.base ?? null, newPass());
    },
  };
}

// The branch files of a worktree from the merge base with the base of its branch: the base of the newest dev run
// of the issue, when origin has it, else prBase. The files of a stacked branch leave out the files of its blocker.
// When the runner cannot read the base of the issue, the files are from prBase, so that the extraction gets a hint.
export function branchFilesOf(
  files: (worktree: string | null, base: string) => Promise<string[]>,
  order: Pick<OrderPort, "issueBase">,
  prBase: string,
) {
  const baseOf = (issue: string) => order.issueBase(issue).catch(() => null);
  return async (worktree: string | null, issue: string | null) =>
    files(worktree, `origin/${(worktree && issue ? await baseOf(issue) : null) ?? prBase}`);
}
