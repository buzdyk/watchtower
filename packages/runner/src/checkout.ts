import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExecFn } from "./worktree.ts";

// The result of one update of the primary checkout.
export type CheckoutUpdate =
  | { status: "updated"; from: string; to: string }
  | { status: "current" }
  | { status: "skipped"; reason: string };

export type CheckoutPort = {
  // Fast-forwards the primary checkout to origin/<base>, or says why it did not.
  update: () => Promise<CheckoutUpdate>;
};

const execFileAsync: ExecFn = promisify(execFile);
const FETCH_TIMEOUT_MS = 60_000;

// The primary checkout of the runner (WATCHTOWER_REPO) stays on its base branch, and nothing else
// pulls it (WT-113). The update only moves the files with a fast-forward. It never merges, resets or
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

  // The api of a compose stack of this checkout runs `tsx watch` on a bind mount, so new files would
  // restart it. A restart of a stack stays manual.
  async function stackUp(): Promise<boolean> {
    let stdout: string;
    try {
      ({ stdout } = await exec("docker", ["compose", "ls", "--format", "json"], { cwd: repo, env }));
    } catch (err) {
      // No docker in this environment: no stack runs.
      if ((err as { code?: string }).code === "ENOENT") return false;
      throw new Error(`docker compose ls failed: ${failure(err)}`);
    }
    const file = join(repo, "compose.yaml");
    const projects = JSON.parse(stdout || "[]") as { Status?: string; ConfigFiles?: string }[];
    return projects.some(
      (p) => p.Status?.startsWith("running") && (p.ConfigFiles ?? "").split(",").some((f) => f.trim() === file),
    );
  }

  async function update(): Promise<CheckoutUpdate> {
    try {
      const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch !== base) return skipped(`the checkout is on ${branch}, not ${base}`);
      // Untracked files stay. A fast-forward that would change one fails, and the checkout stays as it is.
      if (await git(["status", "--porcelain", "--untracked-files=no"])) return skipped("the checkout has uncommitted changes");
      if (await stackUp()) return skipped("a compose stack of the checkout is up, and new files would restart it");
      await git(["fetch", "--quiet", "origin", base], FETCH_TIMEOUT_MS);
      const from = await git(["rev-parse", "HEAD"]);
      const to = await git(["rev-parse", `origin/${base}`]);
      if (from === to) return { status: "current" };
      try {
        await git(["merge-base", "--is-ancestor", from, to]);
      } catch {
        return skipped(`${base} has commits that origin/${base} does not have`);
      }
      await git(["merge", "--ff-only", "--quiet", `origin/${base}`]);
      return { status: "updated", from, to };
    } catch (err) {
      return skipped(failure(err));
    }
  }

  return { update };
}

function skipped(reason: string): CheckoutUpdate {
  return { status: "skipped", reason };
}

function failure(err: unknown): string {
  const stderr = (err as { stderr?: string }).stderr?.trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}
