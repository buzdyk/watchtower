import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RunnerCode } from "@watchtower/contract";
import { PACKAGE_DIGEST_FILE, readPackageDigest } from "./package-digest.ts";
import type { ExecFn } from "./worktree.ts";

const execFileAsync: ExecFn = promisify(execFile);

// The env that names the host of the runner in the runner report. Without it, the report has the hostname.
export const HOST_ENV = "WATCHTOWER_HOST";

// The root of the runner code: the checkout of WT, or the root of the runner package. This module is
// packages/runner/src/identity.ts of it.
export const CODE_ROOT = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

// The host and the code version of the runner, for each runner report (WT-553). The runner reads them once at start.
export type RunnerIdentity = { host: string | null; code: RunnerCode };

// The host of the runner: WATCHTOWER_HOST when it is set and not empty, else the hostname. Null when both are empty:
// the host is unknown. Cut to the 200 characters that the contract takes.
export function runnerHost(env: NodeJS.ProcessEnv = process.env, host: () => string = hostname): string | null {
  const name = env[HOST_ENV]?.trim() || host() || null;
  return name === null ? null : name.slice(0, 200);
}

// The commit of HEAD of the git checkout at root. Null when root is not the top of a git checkout: a runner package
// in the checkout of a project is in a git checkout that is not the runner code.
export async function checkoutCommit(root: string, exec: ExecFn = execFileAsync): Promise<string | null> {
  try {
    const out = (await exec("git", ["rev-parse", "--show-toplevel", "HEAD"], { cwd: root, env: process.env })).stdout;
    const [top, head] = out.trim().split("\n").map((line) => line.trim());
    if (!top || !head || !/^[0-9a-f]{40}$/.test(head)) return null;
    return (await realpath(top)) === (await realpath(root)) ? head : null;
  } catch {
    return null;
  }
}

// The host and the code version of this runner. code.digest: the DIGEST of the runner package. code.commit: HEAD of
// the git checkout of the runner code. Each one is null when the runner does not have it.
export async function readRunnerIdentity({
  env = process.env,
  host = hostname,
  root = CODE_ROOT,
  digestFile = PACKAGE_DIGEST_FILE,
  exec = execFileAsync,
}: {
  env?: NodeJS.ProcessEnv;
  host?: () => string;
  root?: string;
  digestFile?: string;
  exec?: ExecFn;
} = {}): Promise<RunnerIdentity> {
  return {
    host: runnerHost(env, host),
    code: { commit: await checkoutCommit(root, exec), digest: readPackageDigest(digestFile) },
  };
}
