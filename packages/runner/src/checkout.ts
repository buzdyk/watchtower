import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ReportCheckout } from "@watchtower/contract";
import type { ExecFn } from "./worktree.ts";

// The result of one update of the primary checkout. A skip also says where HEAD is, and how many commits
// of origin/<base> it does not have after the fetch of this update: null when the fetch failed or git
// could not tell.
export type CheckoutUpdate =
  | { status: "updated"; from: string; to: string }
  | { status: "current"; commit: string }
  | { status: "skipped"; reason: string; commit: string | null; behind: number | null };

export type CheckoutPort = {
  // The branch that the checkout follows.
  base: string;
  // Fast-forwards the primary checkout to origin/<base>, or says why it did not.
  update: () => Promise<CheckoutUpdate>;
  // The blocker of a fast-forward that the checkout gives without a fetch, or null.
  // The order is the order of update(): the branch, changes to tracked files, then a compose stack that is up.
  blocked: () => Promise<string | null>;
  // Fetches origin/<base> and gives the skip of a blocker that blocked() gave, with the count. It never
  // fast-forwards. After the fetch, it reads the branch and the changes again: their blocker is the reason.
  // With no such blocker, a checkout at origin/<base> is current. After a failed fetch, the skip has no
  // count, and its reason gives the error of the fetch. failed says that blocked() threw, and that
  // blocked is its error: then the skip gives no current.
  skip: (blocked: string, failed?: boolean) => Promise<CheckoutUpdate>;
  // Fetches origin/<base> and reads the checkout, but changes no file. Gives current when the checkout is
  // on <base> at origin/<base> with no local changes, else a skip. The reason of the skip is the blocker
  // of an update with the reason of the check in brackets, or only the reason of the check. A compose
  // stack of the checkout that is up is such a blocker, as in an update.
  check: (reason: string) => Promise<CheckoutUpdate>;
};

const execFileAsync: ExecFn = promisify(execFile);
const FETCH_TIMEOUT_MS = 60_000;
// A docker daemon that hangs must not hold the update, and with it the queue of the fetches.
const COMPOSE_LS_TIMEOUT_MS = 15_000;
const STACK_UP = "a compose stack of the checkout is up, and new files would restart it";

// The primary checkout of the runner (WATCHTOWER_REPO) stays on its base branch, and nothing else
// pulls it. The update only moves the files with a fast-forward. It never merges, resets or
// stashes, and it starts or stops nothing: the runner and the compose stacks stay as they are.
export function createCheckout({
  repo,
  base,
  env = process.env,
  exec = execFileAsync,
}: {
  repo: string;
  base: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}): CheckoutPort {
  // No password prompt: a fetch that waits must not stop the runner.
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (args: string[], timeout?: number) =>
    (await exec("git", args, { cwd: repo, env: gitEnv, ...(timeout ? { timeout } : {}) })).stdout.trim();
  // An update and a check give the same text for a base with commits that origin/<base> does not have.
  const unpushed = `${base} has commits that origin/${base} does not have`;

  // Gives the blocker of a base with commits that origin/<base> does not have, or null. Only exit 1 of
  // git says that HEAD is not an ancestor; another error throws, so it is not shown as such commits.
  async function ahead(head: string, origin: string): Promise<string | null> {
    try {
      await git(["merge-base", "--is-ancestor", head, origin]);
      return null;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return unpushed;
      throw err;
    }
  }

  // The api of a compose stack of this checkout runs `tsx watch` on a bind mount, so new files would
  // restart it. A restart of a stack stays manual.
  async function stackUp(): Promise<boolean> {
    let stdout: string;
    try {
      ({ stdout } = await exec("docker", ["compose", "ls", "--format", "json"], { cwd: repo, env, timeout: COMPOSE_LS_TIMEOUT_MS }));
    } catch (err) {
      // No docker in this environment: no stack runs.
      if ((err as { code?: string }).code === "ENOENT") return false;
      // Only the timeout makes execFile kill the child, so killed means a timeout.
      if ((err as { killed?: boolean }).killed) {
        throw new Error(`docker compose ls timed out after ${COMPOSE_LS_TIMEOUT_MS / 1000}s`);
      }
      throw new Error(`docker compose ls failed: ${failure(err)}`);
    }
    const file = join(repo, "compose.yaml");
    const projects = JSON.parse(stdout || "[]") as { Status?: string; ConfigFiles?: string }[];
    return projects.some(
      (p) => p.Status?.startsWith("running") && (p.ConfigFiles ?? "").split(",").some((f) => f.trim() === file),
    );
  }

  // A fetch moves only refs, so it runs before each check, and each count is against the origin of now.
  // Gives the error of git, or null.
  async function fetch(): Promise<string | null> {
    try {
      await git(["fetch", "--quiet", "origin", base], FETCH_TIMEOUT_MS);
      return null;
    } catch (err) {
      return failure(err);
    }
  }

  async function update(): Promise<CheckoutUpdate> {
    const fetchError = await fetch();
    // A skip after a failed fetch has no count, so its reason also gives the error of the fetch.
    const skip = (reason: string) => skipped(fetchError === null ? reason : withFetchError(reason, fetchError), fetchError === null);
    try {
      const blocked = await blocker();
      if (blocked !== null) return await skip(blocked);
      if (fetchError !== null) {
        if (await stackUp()) return await skip(STACK_UP);
        return await skipped(`git fetch failed: ${fetchError}`, false);
      }
      const from = await git(["rev-parse", "HEAD"]);
      const to = await git(["rev-parse", `origin/${base}`]);
      // A checkout at origin/<base> needs no new files, so a stack that runs leaves it current.
      if (from === to) return { status: "current", commit: from };
      if (await stackUp()) return await skip(STACK_UP);
      const blockedAhead = await ahead(from, to);
      if (blockedAhead !== null) return await skipped(blockedAhead, true);
      await git(["merge", "--ff-only", "--quiet", `origin/${base}`]);
      return { status: "updated", from, to };
    } catch (err) {
      return await skip(failure(err));
    }
  }

  // The reason that an update cannot fast-forward the checkout as it is, or null. Untracked files stay.
  // A fast-forward that would change one fails, and the checkout stays as it is.
  async function blocker(): Promise<string | null> {
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch !== base) return `the checkout is on ${branch}, not ${base}`;
    if (await git(["status", "--porcelain", "--untracked-files=no"])) return "the checkout has uncommitted changes";
    return null;
  }

  // The reads need no fetch. A read that fails throws.
  async function blocked(): Promise<string | null> {
    const local = await blocker();
    if (local !== null) return local;
    return (await stackUp()) ? STACK_UP : null;
  }

  async function skip(blocked: string, failed = false): Promise<CheckoutUpdate> {
    const fetchError = await fetch();
    let reason = blocked;
    try {
      // The checkout can change while the skip waits for the fetch. The skip reads the branch and the
      // changes again, and their blocker replaces the blocker of blocked().
      const local = await blocker();
      if (local !== null) reason = local;
      else if (fetchError === null && !failed) {
        const head = await git(["rev-parse", "HEAD"]);
        const origin = await git(["rev-parse", `origin/${base}`]);
        // A checkout at origin/<base> needs no new files, so a stack that runs leaves it current.
        if (head === origin) return { status: "current", commit: head };
      }
    } catch (err) {
      if (fetchError === null) reason = failure(err);
    }
    if (fetchError !== null) return skipped(withFetchError(reason, fetchError), false);
    return skipped(reason, true);
  }

  // A checkout on its base, with no local changes and at origin/<base> after the fetch, is current. Else
  // the check gives a skip. The reason of the skip gives the blocker of an update first, with the reason
  // of the check in brackets, and only the reason of the check when no blocker stops an update. The check
  // reads the blockers where the update reads them, in the same order: a compose stack of the checkout
  // that is up is a blocker, also after a failed fetch. A base with commits that origin/<base> does not
  // have is a blocker only after a fetch that succeeded. A stack that the turn starts is like changes
  // that the turn makes: the check gives the state at the time of the check.
  async function check(reason: string): Promise<CheckoutUpdate> {
    const fetchError = await fetch();
    let blocked: string | null = null;
    try {
      blocked = await blocker();
      if (blocked === null && fetchError !== null) {
        if (await stackUp()) blocked = STACK_UP;
      } else if (blocked === null) {
        const head = await git(["rev-parse", "HEAD"]);
        const origin = await git(["rev-parse", `origin/${base}`]);
        if (head === origin) return { status: "current", commit: head };
        // A stack that runs, and then a base with commits that origin/<base> does not have, also stop an
        // update after the turn.
        if (await stackUp()) blocked = STACK_UP;
        else blocked = await ahead(head, origin);
      }
    } catch {
      // A read that fails gives no current checkout, and the skip keeps the reason of the check. A
      // docker compose ls that fails or times out gives no stack. It also hides the blocker of commits
      // that origin/<base> does not have, as in an update.
    }
    const full = blocked === null ? reason : `${blocked} (${reason})`;
    if (fetchError !== null) return skipped(withFetchError(full, fetchError), false);
    return skipped(full, true);
  }

  // After a failed fetch, origin/<base> is old, so the skip has no count. Each read that fails gives null,
  // and the skip stays.
  async function skipped(reason: string, fetched: boolean): Promise<CheckoutUpdate> {
    const commit = await git(["rev-parse", "HEAD"]).catch(() => null);
    const count = fetched ? await git(["rev-list", "--count", `HEAD..origin/${base}`]).catch(() => null) : null;
    const behind = count !== null && /^\d+$/.test(count) ? Number(count) : null;
    return { status: "skipped", reason, commit, behind };
  }

  return { base, update, blocked, skip, check };
}

// What the runner sends to the API for one update. An update or a current checkout is at origin/<base>.
export function toReport(base: string, result: CheckoutUpdate): ReportCheckout {
  switch (result.status) {
    case "updated":
      return { status: "updated", base, commit: result.to, behind: 0, reason: null };
    case "current":
      return { status: "current", base, commit: result.commit, behind: 0, reason: null };
    case "skipped":
      return { status: "skipped", base, commit: result.commit, behind: result.behind, reason: result.reason || "unknown error" };
  }
}

function withFetchError(reason: string, fetchError: string): string {
  return `${reason}; git fetch failed: ${fetchError}`;
}

export function failure(err: unknown): string {
  const stderr = (err as { stderr?: string }).stderr?.trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}
