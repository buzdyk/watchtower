import { lstat, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { type Exec, type ExecOptions, stdoutOf, type Transcript } from "./ops-exec.ts";
import type { GitReads } from "./ops-git.ts";
import { FULL_SHA, nulList, parseMergeTree, parseStatus } from "./ops-parse.ts";
import {
  addedRead,
  CLEANUP_TRIES,
  changedRead,
  CONFLICTS_READ,
  type ConflictCheck,
  type ExecuteResult,
  MERGE_HEAD_READ,
  MERGE_STEP,
  MERGE_TIMEOUT_MS,
  MERGE_TREE_READ,
  ORIGIN_READ,
  REFRESH,
  RESET_MERGE,
  RESTORE,
  STATUS_READ,
  UNTRACKED_READ,
} from "./ops-steps.ts";

// The paths that origin/main adds to HEAD, read before the merge step. existed: the paths and the directories of the
// paths that existed in the work tree then.
export type Added = { paths: string[]; existed: Set<string> };
// The paths that the merge changes, and the changed tracked files of the checkout, both read before the merge step.
// The restore after a failed merge puts back only a path of paths that was not changed before.
export type Touched = { paths: Set<string>; changed: Set<string> };

// The directories of a path of git, the deepest first: "a/b/c.txt" gives "a/b" and "a".
function parents(path: string): string[] {
  const out: string[] = [];
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) out.push(path.slice(0, i));
  return out;
}

// The reads and the commands around the merge step of pull and release in the checkout at cwd: the check of git
// merge-tree before it, and after a failed merge the abort, the removal of the files that it wrote and the restore of
// the tracked files that it changed. Each one writes its commands and its errors to out. retryMs: the wait between two
// tries of a command of the cleanup (CLEANUP_TRIES).
export function createMergeSteps({ exec, options, cwd, retryMs, run }: { exec: Exec; options: ExecOptions; cwd: string; retryMs: number; run: GitReads["run"] }) {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, retryMs));

  // The full sha of origin/main, or null when git cannot read it: the read goes in the output, and the check runs.
  async function originHead(out: Transcript): Promise<string | null> {
    const read = await exec("git", ORIGIN_READ, options);
    const sha = stdoutOf(read).trim();
    if (read.exitCode === 0 && FULL_SHA.test(sha)) return sha;
    out.add(`$ git ${ORIGIN_READ.join(" ")}\n${read.output}git exited with ${read.exitCode}, so op_resolve cannot resolve a conflict of this check.\n`);
    return null;
  }

  // Runs git merge-tree for the merge of origin/main into HEAD. exitCode: 0 with no conflict. With a conflict, 1,
  // and result has the files. With an error, the exit code of git, or 1 when git exits 0 or 1 with no tree, or 1
  // with a tree and no file, and result has the output. The command and its warnings go in the output, with the
  // files and the messages of a conflict.
  async function checkMerge(out: Transcript): Promise<{ exitCode: number; result: ConflictCheck }> {
    const line = `git ${MERGE_TREE_READ.join(" ")}`;
    // A merge driver of .gitattributes runs in the check too, so the check has the timeout of the merge step.
    const read = await exec("git", MERGE_TREE_READ, { ...options, whole: true, timeout: MERGE_TIMEOUT_MS });
    const parsed = read.exitCode === 0 || read.exitCode === 1 ? parseMergeTree(stdoutOf(read)) : null;
    // A warning of git on stderr goes in the output, as in warned.
    const stderr = read.stderr ? `${read.stderr}${read.stderr.endsWith("\n") ? "" : "\n"}` : "";
    if (parsed && read.exitCode === 0) {
      out.add(`$ ${line}\n${stderr}`);
      return { exitCode: 0, result: { conflicts: [] } };
    }
    if (parsed && parsed.conflicts.length) {
      out.add(`$ ${line}\n${stderr}${parsed.messages}${line} exited with 1: a conflict in ${parsed.conflicts.join(", ")}, so ${MERGE_STEP} did not run.\n`);
      return { exitCode: 1, result: { conflicts: parsed.conflicts } };
    }
    const exitCode = read.exitCode === 0 ? 1 : read.exitCode;
    const error = read.output.trim() || `${line} exited with ${read.exitCode} and gave no output.`;
    const shown = read.output && !read.output.endsWith("\n") ? `${read.output}\n` : read.output;
    out.add(`$ ${line}\n${shown}${line} exited with ${read.exitCode}, so ${MERGE_STEP} did not run.\n`);
    return { exitCode, result: { error } };
  }

  // With a merge in progress (MERGE_HEAD), reads the files with a conflict, then runs git update-index --refresh and
  // git merge --abort. When the abort fails, runs git reset --merge (ADR 0041). The exit code of the refresh does not
  // stop the abort. Each command goes in the output. No merge in progress: nothing to abort. When git cannot read the
  // files, conflicts is none, and the abort runs all the same.
  async function abortMerge(out: Transcript): Promise<Pick<ExecuteResult, "conflicts" | "aborted" | "resetMerge">> {
    const inProgress = await run("git", ...MERGE_HEAD_READ);
    if (inProgress.exitCode !== 0) return {};
    const unmerged = await exec("git", CONFLICTS_READ, { ...options, whole: true });
    if (unmerged.exitCode !== 0) out.add(`$ git ${CONFLICTS_READ.join(" ")}\n${unmerged.output}`);
    out.warned(CONFLICTS_READ.join(" "))(unmerged);
    const conflicts = unmerged.exitCode === 0 ? { conflicts: nulList(stdoutOf(unmerged)) } : {};
    const logged = async (args: string[]) => {
      const result = await run("git", ...args);
      const line = `git ${args.join(" ")}`;
      out.add(`$ ${line}\n${result.output}${result.exitCode !== 0 ? `${line} exited with ${result.exitCode}.\n` : ""}`);
      return result.exitCode === 0;
    };
    await logged(REFRESH);
    if (await logged(["merge", "--abort"])) return { ...conflicts, aborted: true };
    const reset = await logged(RESET_MERGE);
    return { ...conflicts, aborted: reset, resetMerge: reset };
  }

  // The paths that target adds to HEAD, and the ones of them and of their directories that exist in the work tree now.
  // Null when git cannot read them: the read goes in the output, and the merge runs all the same.
  async function addedPaths(out: Transcript, target: string): Promise<Added | null> {
    const args = addedRead(target);
    const read = await exec("git", args, { ...options, whole: true });
    if (read.exitCode !== 0) {
      out.add(`$ git ${args.join(" ")}\n${read.output}git exited with ${read.exitCode}, so no cleanup runs after a failed merge.\n`);
      return null;
    }
    out.warned(args.join(" "))(read);
    const paths = nulList(stdoutOf(read));
    const existed = new Set<string>();
    for (const path of paths) {
      if (await exists(path)) existed.add(path);
      for (const dir of parents(path)) if (!existed.has(dir) && (await exists(dir))) existed.add(dir);
    }
    return { paths, existed };
  }

  // Removes each added path that is untracked now and did not exist before the merge step, then the new directories
  // that this leaves empty. A tracked file is not removed: the restore after it puts the file back. A failed remove
  // goes in the output, and the path goes in keptFiles. When git cannot read which paths are untracked, nothing is
  // removed, and each path goes in keptFiles.
  async function removeAdded(out: Transcript, { paths, existed }: Added): Promise<Pick<ExecuteResult, "removedFiles" | "keptFiles">> {
    const written: string[] = [];
    for (const path of paths) if (!existed.has(path) && (await exists(path))) written.push(path);
    if (!written.length) return { removedFiles: [], keptFiles: [] };
    const args = [...UNTRACKED_READ, ...written];
    const read = await exec("git", args, { ...options, whole: true });
    if (read.exitCode !== 0) {
      out.add(`$ git ${UNTRACKED_READ.join(" ")} <${written.length} paths>\n${read.output}git exited with ${read.exitCode}, so the supervisor removed no file.\n`);
      return { keptFiles: written };
    }
    out.warned(`${UNTRACKED_READ.join(" ")} <${written.length} paths>`)(read);
    const untracked = new Set(nulList(stdoutOf(read)));
    const removedFiles: string[] = [];
    const keptFiles: string[] = [];
    for (const path of written) {
      if (!untracked.has(path)) continue;
      try {
        await retried(() => rm(join(cwd, path)));
        removedFiles.push(path);
        out.add(`removed ${path}: an untracked file of origin/main that the failed merge wrote.\n`);
      } catch (err) {
        keptFiles.push(path);
        out.add(`cannot remove ${path}: ${(err as Error).message}\n`);
      }
    }
    // The deepest directory first. rmdir fails on a directory that is not empty: it stays.
    const dirs = [...new Set(removedFiles.flatMap(parents))].filter((dir) => !existed.has(dir));
    dirs.sort((a, b) => b.length - a.length);
    for (const dir of dirs) await rmdir(join(cwd, dir)).catch(() => {});
    return { removedFiles, keptFiles };
  }

  // The paths that the merge to target changes, and the changed tracked files of the checkout now. Null when git
  // cannot read them: the read goes in the output, and the merge runs all the same.
  async function touchedPaths(out: Transcript, target: string): Promise<Touched | null> {
    const reads: string[] = [];
    for (const args of [changedRead(target), STATUS_READ]) {
      const read = await exec("git", args, { ...options, whole: true });
      if (read.exitCode !== 0) {
        out.add(`$ git ${args.join(" ")}\n${read.output}git exited with ${read.exitCode}, so no restore of tracked files runs after a failed merge.\n`);
        return null;
      }
      out.warned(args.join(" "))(read);
      reads.push(stdoutOf(read));
    }
    return { paths: new Set(nulList(reads[0]!)), changed: new Set(parseStatus(reads[1]!)) };
  }

  // True when no merge is in progress. A merge in progress that stays, of a person or after a failed abort, keeps
  // its changes: the restore does not run.
  async function noMergeInProgress(): Promise<boolean> {
    return (await run("git", ...MERGE_HEAD_READ)).exitCode === 1;
  }

  // Puts back to HEAD each tracked file that the failed merge changed: a path of the merge that is changed now and
  // was not changed before the merge step. A file that git cannot restore gets a new try after retryMs, up to
  // CLEANUP_TRIES restores. Each command goes in the output.
  async function restoreTouched(out: Transcript, { paths, changed }: Touched): Promise<Pick<ExecuteResult, "restoredFiles" | "changesLeft">> {
    let first: string[] | null = null;
    for (let tries = 1; ; tries++) {
      if (tries > 1) await wait();
      const read = await exec("git", STATUS_READ, { ...options, whole: true });
      if (read.exitCode !== 0) {
        out.add(`$ git ${STATUS_READ.join(" ")}\n${read.output}git exited with ${read.exitCode}, so the changes to tracked files after the failed merge are not known.\n`);
        // The files that an earlier try restored are not known.
        return { changesLeft: null };
      }
      out.warned(STATUS_READ.join(" "))(read);
      const left = parseStatus(stdoutOf(read)).filter((path) => paths.has(path) && !changed.has(path));
      first ??= left;
      const restoredFiles = first.filter((path) => !left.includes(path));
      if (!left.length || tries > CLEANUP_TRIES) return { restoredFiles, changesLeft: left };
      const restore = await exec("git", [...RESTORE, ...left], options);
      out.add(`$ git ${RESTORE.join(" ")} <${left.length} paths>\n${restore.output}${restore.exitCode !== 0 ? `git restore exited with ${restore.exitCode}.\n` : ""}`);
    }
  }

  // Runs fn, and runs it again after retryMs when it throws, up to CLEANUP_TRIES runs. Throws the last error.
  async function retried(fn: () => Promise<void>): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await fn();
      } catch (err) {
        if (tries >= CLEANUP_TRIES) throw err;
        await wait();
      }
    }
  }

  // True when the path exists in the work tree, also as a broken symlink. Only ENOENT and ENOTDIR give false. Each
  // other error, as EACCES, gives true: before the merge step, the path then stays; after it, a path that git cannot
  // read is not in the untracked list, so it stays.
  async function exists(path: string): Promise<boolean> {
    return lstat(join(cwd, path)).then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code !== "ENOENT" && err.code !== "ENOTDIR",
    );
  }

  return { originHead, checkMerge, abortMerge, addedPaths, removeAdded, touchedPaths, noMergeInProgress, restoreTouched };
}

export type MergeSteps = ReturnType<typeof createMergeSteps>;
