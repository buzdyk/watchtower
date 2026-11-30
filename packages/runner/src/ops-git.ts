import { type Exec, type ExecOptions, type ExecResult, stdoutOf, tail } from "./ops-exec.ts";
import { MERGE_HEAD_READ } from "./ops-steps.ts";

// The git reads of the supervisor in the checkout of options.
export function createGitReads({ exec, options }: { exec: Exec; options: ExecOptions }) {
  const run = (file: string, ...args: string[]) => exec(file, args, options);

  // The stdout of a git read, trimmed. Throws with the output when git fails.
  async function git(...args: string[]): Promise<string> {
    return (await gitOutput(args)).trim();
  }

  // The stdout of a git read, not trimmed: git status --porcelain starts a line with a space. whole: the output
  // keeps all of the lines, for a read that parses each line. A warning of git on stderr is not in the value: warn
  // gets the result of a read that exits 0, for its stderr.
  async function gitOutput(args: string[], whole = false, warn?: (read: ExecResult) => void): Promise<string> {
    const read = await exec("git", args, { ...options, ...(whole ? { whole } : {}) });
    if (read.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited with ${read.exitCode}: ${tail(read.output.trim(), 500) || "no output"}`);
    warn?.(read);
    return stdoutOf(read);
  }

  // True when MERGE_HEAD exists. git rev-parse -q --verify exits 1 when it does not exist. Throws on each other exit
  // code: then git cannot read the checkout.
  async function mergeHead(): Promise<boolean> {
    const { exitCode, output } = await run("git", ...MERGE_HEAD_READ);
    if (exitCode === 0) return true;
    if (exitCode === 1) return false;
    throw new Error(`git ${MERGE_HEAD_READ.join(" ")} exited with ${exitCode}: ${tail(output.trim(), 500) || "no output"}`);
  }

  return { run, git, gitOutput, mergeHead };
}

export type GitReads = ReturnType<typeof createGitReads>;
