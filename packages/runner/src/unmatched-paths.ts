import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { globRegex, type UnmatchedPaths } from "@watchtower/contract";
import type { RunnerSettings } from "./config.ts";
import { masked, withoutSecrets } from "./run-env.ts";

export type GitFn = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer: number },
) => Promise<{ stdout: string }>;

const execFileAsync: GitFn = promisify(execFile);

// The most bytes of the output of git ls-tree: a large repo lists more than the 1 MB of the default of execFile.
const LS_TREE_MAX_BUFFER = 256 * 1024 * 1024;

// The entries of globs that match no path of files, by globRegex as the merge check matches them, in the order of globs.
export function unmatchedGlobs(globs: readonly string[], files: readonly string[]): string[] {
  return globs.filter((glob) => {
    const regex = globRegex(glob);
    return !files.some((file) => regex.test(file));
  });
}

// The check of merge_hold_paths and full_review_paths of the current settings against the files of base in the repo:
// the ref that a new worktree starts from. The HEAD, the index and the working tree of the primary checkout do not
// count. Each call runs git ls-tree again, so a new settings version or a fetch that moves base gives the check of the
// new state. A failed git ls-tree, also for a base that the repo does not have, gives null and one log line with the
// masked error. The next failure with the same error logs nothing, until a call succeeds.
export function createUnmatchedPaths({
  repo,
  base,
  settings,
  git = execFileAsync,
  env = process.env,
  log = console.error,
}: {
  repo: string;
  // The ref of the files of the check: WATCHTOWER_BASE_REF, else origin/main, as createWorktrees gets it.
  base: string;
  settings: Pick<RunnerSettings, "current" | "versionId">;
  git?: GitFn;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}): () => Promise<UnmatchedPaths | null> {
  let logged: string | null = null;
  return async () => {
    // One read of the settings and of their version, so the version names the lists of the check.
    const current = settings.current();
    const settingsVersionId = settings.versionId();
    let stdout: string;
    try {
      ({ stdout } = await git("git", ["ls-tree", "-r", "-z", "--name-only", base], {
        cwd: repo,
        env: withoutSecrets(env),
        maxBuffer: LS_TREE_MAX_BUFFER,
      }));
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const error = masked(stderr || (err instanceof Error ? err.message : String(err)), env);
      if (error !== logged) log(`target repo: git ls-tree of ${base} failed in ${repo}, so the runner reports no check of the hold and full review paths: ${error}`);
      logged = error;
      return null;
    }
    logged = null;
    const files = stdout.split("\0").filter(Boolean);
    return {
      settingsVersionId,
      mergeHoldPaths: unmatchedGlobs(current.mergeHoldPaths, files),
      fullReviewPaths: unmatchedGlobs(current.fullReviewPaths, files),
    };
  };
}
