import { lstat, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Exec, type ExecOptions, stdoutOf, tail } from "./ops-exec.ts";
import type { GitReads } from "./ops-git.ts";
import { parseStatus, sentenceOf } from "./ops-parse.ts";
import { CLEAN_READ, type ConflictRefs, HEAD_READ, INSTALL_DEPS, MERGE_HEAD_READ, PARENTS_READ, SCRATCH_GIT_TIMEOUT_MS, STATUS_READ, scratchName, TEST_MIN_MS, TYPECHECK_RESERVE_MS } from "./ops-steps.ts";
import { sessionEnv } from "./run-env.ts";

// One command of the test phase of op_resolve, as its file and arguments.
export type TestCommand = readonly [string, ...string[]];

// The result of one command of the test phase. timedOut: the timeout killed the command.
export type TestPhaseRun = { exitCode: number; output: string; timedOut: boolean };

// The packages of the conflicted files (packages/<pkg>/...), each once, in sorted order.
export function conflictedPackages(files: string[]): string[] {
  return [...new Set(files.flatMap((f) => /^packages\/([^/]+)\/./.exec(f)?.[1] ?? []))].toSorted();
}

// The commands of the test phase of op_resolve (ADR 0041), in order: the install of the dependencies, the tests of each
// package in packages (conflictedPackages) in sorted order, then the type check. installDeps: the repo has
// scripts/install-deps, else the install is pnpm install --frozen-lockfile. With --fail-if-no-match, a filter that
// matches no package exits 1: pnpm exits 0 without it, and a test that did not run does not count as a pass.
export function testPhaseCommands(packages: string[], installDeps: boolean): TestCommand[] {
  return [
    installDeps ? [INSTALL_DEPS] : ["pnpm", "install", "--frozen-lockfile"],
    ...packages.toSorted().map((p): TestCommand => ["pnpm", "--filter", `@watchtower/${p}`, "--fail-if-no-match", "test"]),
    ["pnpm", "typecheck"],
  ];
}

// The package of a test command of testPhaseCommands, null for the install and the type check.
export function testPackageOf(command: TestCommand): string | null {
  return command.at(-1) === "test" ? (/^@watchtower\/(.+)$/.exec(command[2] ?? "")?.[1] ?? null) : null;
}

// The timeout of a command of the test phase, with left the milliseconds to the deadline of the phase. A test command
// gets the time left less TYPECHECK_RESERVE_MS, so that a test that hangs leaves that time to the type check. With
// less than TEST_MIN_MS over the reserve, a test command gets null: it does not run. The install and the type check get
// the time left. A timeout of 0 is no timeout: an install or a type check after the deadline gets 1 ms.
export function testTimeout(command: TestCommand, left: number): number | null {
  if (testPackageOf(command) === null) return Math.max(1, left);
  return left - TYPECHECK_RESERVE_MS >= TEST_MIN_MS ? left - TYPECHECK_RESERVE_MS : null;
}

// The scratch worktree of op_resolve (ADR 0041) for the checkout at cwd: its add and its removal, the check of the
// commit of the resolver session, the test phase in it, and the changes to the checkout since op_execute. env: the env
// of the supervisor, for the env of the session. killGrace: the milliseconds from the SIGTERM to the SIGKILL of a
// command of the test phase.
export function createResolve({
  exec,
  options,
  cwd,
  env,
  killGrace,
  git: { git, gitOutput, mergeHead },
}: {
  exec: Exec;
  options: ExecOptions;
  cwd: string;
  env: NodeJS.ProcessEnv;
  killGrace: number;
  git: Pick<GitReads, "git" | "gitOutput" | "mergeHead">;
}) {
  // The path of the scratch worktree of op_resolve for the run.
  const scratchPath = (runId: string) => join(cwd, ".worktrees", scratchName(runId));

  // Makes the scratch worktree of op_resolve at head, on its own branch (ADR 0041). A scratch worktree of an earlier
  // try of the run goes first. Throws with the output when git fails. Gives the path.
  async function addScratch(runId: string, head: string): Promise<string> {
    await removeScratch(runId);
    const path = scratchPath(runId);
    const read = await exec("git", ["worktree", "add", "-q", "-b", scratchName(runId), path, head], options);
    if (read.exitCode !== 0) throw new Error(`git worktree add exited with ${read.exitCode}: ${tail(read.output.trim(), 500) || "no output"}`);
    return path;
  }

  // Removes the scratch worktree of op_resolve and its branch. Each command runs, also after a failure of the one
  // before it. Gives the errors, empty when each part is gone.
  async function removeScratch(runId: string): Promise<string[]> {
    const path = scratchPath(runId);
    const errors: string[] = [];
    const gitRun = (...args: string[]) => exec("git", args, { ...options, timeout: SCRATCH_GIT_TIMEOUT_MS });
    if (await lstat(path).then(() => true, () => false)) {
      const removed = await gitRun("worktree", "remove", "--force", "--force", path);
      // A directory that git does not know as a worktree, for example after a failed git worktree add, goes too.
      if (removed.exitCode !== 0) await rm(path, { recursive: true, force: true }).catch((err: Error) => errors.push(`cannot remove ${path}: ${err.message}`));
    }
    await gitRun("worktree", "prune");
    const branch = await gitRun("rev-parse", "-q", "--verify", `refs/heads/${scratchName(runId)}`);
    // git rev-parse -q --verify exits 1 for a branch that is not there. Another code, for example after the timeout, is an
    // error: the branch can stay.
    if (branch.exitCode !== 0 && branch.exitCode !== 1) errors.push(`git rev-parse of the branch ${scratchName(runId)} exited with ${branch.exitCode}: ${tail(branch.output.trim(), 500) || "no output"}`);
    if (branch.exitCode === 0) {
      const deleted = await gitRun("branch", "-D", scratchName(runId));
      if (deleted.exitCode !== 0) errors.push(`git branch -D ${scratchName(runId)} exited with ${deleted.exitCode}: ${tail(deleted.output.trim(), 500)}`);
    }
    return errors;
  }

  // The check of the commit of the resolver session in the scratch worktree at path (ADR 0041): a merge commit of
  // head and origin, in this order, with no merge in progress and a clean tree. Gives the sha, or the reason when the
  // check fails. sha in a reason: the commit that the session made.
  async function checkResolved(path: string, { head, origin: originSha }: ConflictRefs): Promise<{ sha: string } | { reason: string }> {
    const at = { ...options, cwd: path };
    const read = async (args: string[]) => {
      const result = await exec("git", args, { ...at, whole: true });
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited with ${result.exitCode}: ${tail(result.output.trim(), 500) || "no output"}`);
      return stdoutOf(result);
    };
    try {
      const sha = (await read(HEAD_READ)).trim();
      const inProgress = await exec("git", MERGE_HEAD_READ, at);
      if (inProgress.exitCode === 0) return { reason: "The session ended with a merge in progress and no merge commit." };
      if (sha === head) return { reason: "The session ended with no commit." };
      const parents = (await read([...PARENTS_READ, sha])).trim().split(" ").slice(1);
      if (parents.length !== 2 || parents[0] !== head || parents[1] !== originSha) {
        return { reason: `The commit ${sha} of the session does not have the parents ${head} (HEAD) and ${originSha} (origin/main): it has ${parents.join(", ") || "none"}.` };
      }
      const dirty = parseStatus(await read(CLEAN_READ));
      if (dirty.length) return { reason: `The scratch worktree has changes after the commit ${sha}: ${dirty.join(", ")}.` };
      return { sha };
    } catch (err) {
      return { reason: sentenceOf(`git cannot read the commit of the session: ${(err as Error).message}`) };
    }
  }

  // The commands of the test phase of op_resolve in the scratch worktree at path for the conflicted files
  // (testPhaseCommands). A package with no packages/<pkg>/package.json in the scratch worktree is not in the phase:
  // the merge deleted it, and it has no tests to run.
  async function testPhase(path: string, files: string[]): Promise<TestCommand[]> {
    const isFile = (file: string) => stat(join(path, file)).then((s) => s.isFile(), () => false);
    const installDeps = await isFile(INSTALL_DEPS);
    const packages: string[] = [];
    for (const p of conflictedPackages(files)) if (await isFile(join("packages", p, "package.json"))) packages.push(p);
    return testPhaseCommands(packages, installDeps);
  }

  // Runs one command of the test phase of op_resolve in the scratch worktree at path, with the env of the resolver
  // session: no token (sessionEnv "merge"). After timeout, the command and its child processes are killed, and
  // timedOut is true. The command stays in the session of the supervisor (inSession), so the SIGKILL of make
  // supervisor-stop reaches it. An abort of the signal kills it as the timeout does: SIGTERM to the command and to its
  // child processes, SIGKILL killGrace later. The result settles after the kill, so op_resolve removes the scratch
  // worktree only after the command stopped. A signal that aborted before the call starts no command. A process that
  // left the tree of the command before the kill does not stop: see the limit of inSession in StreamsOptions.
  async function runTest(path: string, [file, ...args]: TestCommand, { timeout, signal }: { timeout: number; signal: AbortSignal }): Promise<TestPhaseRun> {
    const result = await exec(file, args, { cwd: path, env: sessionEnv(env, "merge"), timeout, signal, inSession: true, killGrace });
    // spawnExec gives killed only after a timeout.
    return { exitCode: result.exitCode, output: result.output, timedOut: result.killed !== undefined };
  }

  // The changes to the checkout since the check of op_execute (ADR 0041): HEAD that is not head, MERGE_HEAD, or a
  // changed tracked file. op_execute ran only on a checkout with no merge in progress and no changed tracked files.
  // Empty when nothing changed. A read that fails is a change: the state of the checkout is not known.
  async function checkoutChanges(head: string): Promise<string[]> {
    const out: string[] = [];
    const now = await git(...HEAD_READ).catch((err: Error) => err);
    if (now instanceof Error) out.push(sentenceOf(`git cannot read HEAD: ${now.message}`));
    else if (now !== head) out.push(`HEAD moved from ${head} to ${now}.`);
    const merging = await mergeHead().catch((err: Error) => err);
    if (merging instanceof Error) out.push(sentenceOf(merging.message));
    else if (merging) out.push("A merge is in progress (MERGE_HEAD).");
    const changed = await gitOutput(STATUS_READ, true).then(parseStatus, (err: Error) => err);
    if (changed instanceof Error) out.push(sentenceOf(changed.message));
    else if (changed.length) out.push(`These tracked files changed: ${changed.join(", ")}.`);
    return out;
  }

  return { addScratch, removeScratch, checkResolved, testPhase, runTest, checkoutChanges };
}
