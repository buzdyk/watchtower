import { ApiRequestError, isClosed, type Client, type HeldByPaths, type InProgressWatch, type Issue, type Run, type Team } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import { overlapping, parsePaths } from "./paths.ts";
import { isOpenWork } from "./pr-limit.ts";
import type { TeamClient } from "./team.ts";

// The declared order of the dev runs (ADR 0018). A Linear "blocked by" relation stacks a dev run on the branch
// of its blocker, or holds the run while two or more blockers have a branch, or while a blocker has an active dev run
// and no branch on origin (ADR 0020). The claim reads the blockers from
// Linear. The check of the queue reads the sync copy in the API, so that a held run sends no Linear request on
// each poll.
//
// A queued dev run also waits while open work of its team changes a path of the Paths: line of its issue (ADR 0042).
// The open work is the open PRs and the active dev runs of GET /in-progress, as pr-limit.ts reads them. Its files are
// the diff of its branch on origin, else the Paths: line of its issue in the API copy.

// A read of the open work or of its files failed: GET /in-progress, the branches of origin, the runs of an issue or
// the API copy of an issue. The claim puts the run back in the queue for the next poll, up to a limit of claims in a
// row (claim.ts): then it fails the run.
export class OpenWorkReadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OpenWorkReadError";
  }
}

// base: the branch on origin that a new worktree starts from. Null: the default base of the runner.
// heldBy: the open blockers that hold the run: each blocker with an active dev run and no branch on origin, and the
// blockers with a branch when two or more have one. Empty when the run is not held.
// heldByPaths: the open work that changes a path of the Paths: line of the issue, and those paths. Empty when the
// run is not held for an overlap, and when the blockers hold it.
export type Order = { base: string | null; heldBy: string[]; heldByPaths: HeldByPaths[] };

export type OrderPort = {
  // The order of a dev run, at its claim or while it waits in the queue. atClaim: read the blockers from Linear, and
  // the Paths: line from description, the description of the issue from Linear. Without them, the API copy gives
  // both. At the claim, a read of the open work that fails throws OpenWorkReadError.
  of: (run: Run, claim?: { atClaim: true; description: string }) => Promise<Order>;
  // One check of the queue. Its calls read the branches of origin, the time of the last sync, the open work and the
  // files of each open work once. stopped: after each await, the check of a run makes no other call when it gives
  // true, and gives the hold that the run has.
  check: (stopped?: () => boolean) => (run: Run) => Promise<Order>;
  // The base when origin has the branch. Else null: the default base.
  onOrigin: (base: string | null) => Promise<string | null>;
  // The base of the branch of the issue: the base of its newest dev run, when origin has it. Else null.
  issueBase: (issue: string) => Promise<string | null>;
};

const free: Order = { base: null, heldBy: [], heldByPaths: [] };

// The Linear team of a key: the part before the number, for example WT of WT-12. The Watch Tower team of an issue can
// have another key (linear_team): the team of a run is the team of the runner that claims it.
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

// True when the newest run of open work is an active dev run that the API claimed after the run. A queued run has no
// claim time: each active dev run came before it.
function claimedAfter(latest: Run | null, run: Run): boolean {
  if (!latest || latest.kind !== "dev" || !isActive(latest.status) || !latest.claimedAt || !run.claimedAt) return false;
  return Date.parse(latest.claimedAt) > Date.parse(run.claimedAt);
}

// The order from the open blockers of the team of the issue, each with the branch of its last dev run and whether
// it has an active dev run, and the branches that origin has. A branch that origin does not have is no base. A
// blocker with an active dev run and no branch on origin holds the run: its branch can still come, and the run
// then stacks on it. No blocker with a branch: the default base. One: its branch. Two or more: the run is held,
// as no base has the code of all of them.
export function pickOrder(
  blockers: { key: string; branch: string | null; active?: boolean }[],
  remote: ReadonlySet<string>,
): Omit<Order, "heldByPaths"> {
  const onOrigin = (b: { branch: string | null }) => b.branch !== null && remote.has(b.branch);
  const based = blockers.filter(onOrigin);
  const coming = blockers.filter((b) => b.active && !onOrigin(b));
  if (coming.length) {
    const heldBy = [...coming, ...(based.length > 1 ? based : [])].map((b) => b.key);
    return { base: null, heldBy: heldBy.sort(byKey) };
  }
  if (based.length === 0) return { base: null, heldBy: [] };
  if (based.length === 1) return { base: based[0]!.branch, heldBy: [] };
  return { base: null, heldBy: based.map((b) => b.key).sort(byKey) };
}

export function createOrder({
  client,
  team,
  linear,
  github,
  root,
  prBase = "main",
  closed = () => false,
  log = () => {},
}: {
  client: TeamClient;
  // The team of the runner: the team of each run that it orders, and of its open work.
  team: Team;
  linear: Pick<LinearPort, "blockers">;
  github: GitHubPort;
  root: string;
  // The base of the PRs: the base of the diff of a branch of open work that no dev run stacked.
  prBase?: string;
  // True when the merged check saw the PR of the watch closed with no merge, as for the open PRs (pr-limit.ts).
  closed?: (watchId: string, prUrl: string) => boolean;
  // A diff of the branch of open work that git cannot read for a reason other than a missing ref.
  log?: (line: string) => void;
}): OrderPort {
  // The reads that the runs of one check share. A new one for each check, so that each check reads them again.
  type Pass = {
    remote: () => Promise<ReadonlySet<string>>;
    lastSyncAt: () => Promise<string | null>;
    openWork: () => Promise<InProgressWatch[]>;
    // The files of each open watch, by watch ID.
    files: Map<string, Promise<string[]>>;
  };
  const once = <T>(read: () => Promise<T>) => {
    let value: Promise<T> | undefined;
    return () => (value ??= read());
  };
  const newPass = (): Pass => ({
    remote: once(async () => new Set(await github.remoteBranches({ cwd: root }))),
    lastSyncAt: once(async () => (await client.issues.syncStatus()).lastSyncAt),
    openWork: once(() => client.inProgress.list()),
    files: new Map(),
  });

  // The issue from the API copy. Null when the copy does not have the issue.
  async function copied(issue: string): Promise<Issue | null> {
    try {
      return await client.issues.get(issue);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return null;
      throw err;
    }
  }

  // The last line of a diff that git could not read, by watch ID and base: stacked open work has two diffs. The same
  // line logs once.
  const diffLines = new Map<string, string>();

  // The files of the diff of the branch against the base. Null when git cannot read the diff. A missing ref, for
  // example before the fetch of the checkout gets the branch, logs no line.
  async function diffOf(w: InProgressWatch, base: string): Promise<string[] | null> {
    const key = `${w.id} ${base}`;
    try {
      const files = await github.branchFiles({ cwd: root, branch: w.branch!, base });
      diffLines.delete(key);
      return files;
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (/unknown revision|bad revision/.test(text)) return null;
      const line = `open work ${w.issue}: git cannot read the diff of ${w.branch} against ${base}, so its files are the Paths: line of the issue: ${text}`;
      if (diffLines.get(key) !== line) log(line);
      diffLines.set(key, line);
      return null;
    }
  }

  // The files of the open watch: the diff of its branch against its base when origin has the branch, else the Paths:
  // line of its issue in the API copy. The base is the base of the newest dev run of the issue when origin has it,
  // else prBase. When the base is not prBase, the files are in both the diff against the base and the diff against
  // prBase: a stacked base that origin keeps after its PR merged has no commits of prBase after the merge, so the diff
  // against it alone also lists the files of those commits. A diff that git cannot read also gives the Paths: line.
  // Empty when the issue has no Paths: line.
  function filesOf(w: InProgressWatch & { issue: string }, branchOnOrigin: boolean, pass: Pass): Promise<string[]> {
    let files = pass.files.get(w.id);
    if (!files) {
      files = (async () => {
        if (branchOnOrigin) {
          const base = (await onOrigin((await earlierRun(w.issue))?.base ?? null, pass)) ?? prBase;
          const [diff, main] = await Promise.all([diffOf(w, base), base === prBase ? null : diffOf(w, prBase)]);
          if (diff && base === prBase) return diff;
          if (diff && main) return diff.filter((f) => main.includes(f));
        }
        return parsePaths((await copied(w.issue))?.description ?? "") ?? [];
      })();
      pass.files.set(w.id, files);
    }
    return files;
  }

  // The open work of the team of the run that changes a path of the Paths: line of the description, sorted by key.
  // The run itself, its issue and its open blockers (ADR 0018 orders them) are no open work for it. An active dev run
  // with no branch on origin that the API claimed after this run does not hold it: the earlier claim goes first, so
  // that two runs do not hold each other. A forced run, and an issue with no Paths: line, are not held. Null after
  // the stop or a lost lease.
  async function overlapOf(
    run: Run & { issue: string },
    description: string,
    blockers: ReadonlySet<string>,
    pass: Pass,
    stopped: () => boolean,
  ): Promise<HeldByPaths[] | null> {
    if (run.forcedAt !== null) return [];
    const mine = parsePaths(description);
    if (!mine) return [];
    const work = (await pass.openWork()).filter(
      (w): w is InProgressWatch & { issue: string } =>
        isOpenWork(w, { team, closed }) && w.issue !== run.issue && !blockers.has(w.issue!),
    );
    if (stopped()) return null;
    if (work.length === 0) return [];
    const remote = await pass.remote();
    if (stopped()) return null;
    const held = new Map<string, Set<string>>();
    for (const w of work) {
      const branchOnOrigin = w.branch !== null && remote.has(w.branch);
      if (!branchOnOrigin && claimedAfter(w.latestRun, run)) continue;
      const files = await filesOf(w, branchOnOrigin, pass);
      if (stopped()) return null;
      const paths = overlapping(mine, files);
      if (paths.length === 0) continue;
      const seen = held.get(w.issue) ?? new Set<string>();
      for (const p of paths) seen.add(p);
      held.set(w.issue, seen);
    }
    return [...held.keys()].sort(byKey).map((issue) => ({ issue, paths: mine.filter((p) => held.get(issue)!.has(p)) }));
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

  // claim: the description of the issue from Linear at the claim. Null in a check of the queue.
  async function orderOf(
    run: Run,
    claim: { description: string } | null,
    pass: Pass,
    stopped: () => boolean = () => false,
  ): Promise<Order> {
    // Only a dev run gets a worktree, so only a dev run has an order. A run with a worktree keeps its base: the
    // claim of a run that went back to the queue after a restart writes the base again (WT-869). When origin does
    // not have that base, the run takes the default base: the blocker merged during the restart, and origin deleted
    // its branch. The worktree keeps its branch. The hold check skips a run with a worktree, so only the claim reads
    // this order.
    if (run.kind !== "dev" || !run.issue) return free;
    // After the stop or a lost lease, the run keeps its hold, and the caller does not write it.
    const kept: Order = { base: null, heldBy: run.heldBy, heldByPaths: run.heldByPaths };
    if (run.worktree) return { ...free, base: await onOrigin(run.base, pass) };
    // The run has its own branch: an earlier claim of the run stored the branch and the base, and then a restart cut
    // it before make worktree ended. The branch exists when make made it: it starts off that base, and make does not
    // move it. So the run keeps the base, as an earlier dev run of the issue does below, and is not held: the claim
    // made its branch, so it is a restart of the claim, as for a run with a worktree. The live blockers do not give
    // the base again: a blocker that closed in the meantime would give the default base, and the PR would then carry
    // the commits of the blocker.
    const ownBranch = !!run.branch && (await branchExists(run.branch, pass, stopped));
    if (stopped()) return kept;
    if (ownBranch) {
      return { ...free, base: await onOrigin(run.base, pass) };
    }
    // An earlier dev run of the issue made its branch: the worktree keeps its branch, and the run takes the base
    // of that run from the API. A worktree that is made again from origin/<branch> has no other record of it.
    // When origin does not have that base, the run takes the default base. The run keeps its branch and its base
    // before make worktree makes the branch. When make failed before that, the checkout and origin do not have the
    // branch, and the blockers give the order again. The blockers do not hold such a run, but open work with the same
    // paths does (ADR 0042): the run has no worktree yet.
    const earlier = await earlierRun(run.issue, run.id);
    if (stopped()) return kept;
    const earlierBranch = earlier !== null && (await branchExists(earlier.branch, pass, stopped));
    if (stopped()) return kept;
    // Undefined: the blockers give the base.
    let earlierBase: string | null | undefined;
    if (earlier && earlierBranch) {
      earlierBase = await onOrigin(earlier.base, pass);
      if (stopped()) return kept;
    }
    let found;
    // The description of the issue, for its Paths: line.
    let text: string;
    if (claim) {
      found = await linear.blockers(run.issue);
      text = claim.description;
    } else {
      // A held run stays held while the copy cannot show the blockers that held it: the last sync is not newer
      // than the hold, or the copy does not have the issue. Else the claim reads Linear and holds it again.
      const held = run.heldBy.length > 0;
      if (held) {
        const at = await pass.lastSyncAt();
        if (stopped()) return kept;
        if (!at || Date.parse(at) <= Date.parse(run.updatedAt)) return kept;
      }
      const copy = await copied(run.issue);
      if (stopped()) return kept;
      if (!copy) return held ? kept : { ...free, base: earlierBase ?? null };
      found = copy.blockers;
      text = copy.description;
    }
    // A blocker of another Linear team (the prefix of its key) has its code in another repo: it is no base and does not
    // hold the run. The copy of a blocker has no Watch Tower team: a blocker of another Watch Tower team with the same
    // Linear team holds the run.
    const linearTeam = teamOf(run.issue);
    const open = found.filter((b) => !isClosed(b) && teamOf(b.key) === linearTeam);
    let order: Omit<Order, "heldByPaths"> = free;
    if (earlierBase !== undefined) order = { base: earlierBase, heldBy: [] };
    else if (open.length) {
      const blockers = await Promise.all(open.map(async (b) => ({ key: b.key, ...(await blockerRuns(b.key)) })));
      if (stopped()) return kept;
      if (blockers.some((b) => b.branch !== null || b.active)) order = pickOrder(blockers, await pass.remote());
      if (stopped()) return kept;
    }
    if (order.heldBy.length) return { ...order, heldByPaths: [] };
    let heldByPaths: HeldByPaths[] | null;
    try {
      heldByPaths = await overlapOf({ ...run, issue: run.issue }, text, new Set(open.map((b) => b.key)), pass, stopped);
    } catch (err) {
      throw new OpenWorkReadError(err);
    }
    if (heldByPaths === null) return kept;
    return { ...order, heldByPaths };
  }

  return {
    of: (run, claim) => orderOf(run, claim ? { description: claim.description } : null, newPass()),
    check(stopped = () => false) {
      const pass = newPass();
      return (run) => orderOf(run, null, pass, stopped);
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
