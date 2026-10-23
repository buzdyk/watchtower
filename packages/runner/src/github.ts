import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExecFn } from "./worktree.ts";

export type GitHubPort = {
  // The lines of `git status --porcelain`. Empty when the worktree is clean.
  uncommitted: (input: { cwd: string }) => Promise<string[]>;
  // The number of commits on HEAD that origin/<base> does not have.
  ahead: (input: { cwd: string; base: string }) => Promise<number>;
  push: (input: { cwd: string; branch: string }) => Promise<void>;
  // Returns the URL of the PR. Returns the open PR of the branch when there is one.
  openDraftPr: (input: { cwd: string; branch: string; base: string; title: string; body: string }) => Promise<string>;
};

const execFileAsync: ExecFn = promisify(execFile);

// The real GitHub. It runs git and gh without a shell, with GH_TOKEN from env.
export function createGitHub({
  env = process.env,
  exec = execFileAsync,
}: { env?: NodeJS.ProcessEnv; exec?: ExecFn } = {}): GitHubPort {
  async function run(file: string, args: string[], cwd: string): Promise<string> {
    try {
      return (await exec(file, args, { cwd, env })).stdout;
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      throw new Error(`${file} ${args[0]} failed: ${stderr || String(err)}`);
    }
  }

  async function openPr(cwd: string, branch: string): Promise<string | null> {
    try {
      const { stdout } = await exec("gh", ["pr", "view", branch, "--json", "url,state"], { cwd, env });
      const pr = JSON.parse(stdout) as { url?: string; state?: string };
      return pr.state === "OPEN" && pr.url ? pr.url : null;
    } catch {
      return null;
    }
  }

  return {
    async uncommitted({ cwd }) {
      const out = await run("git", ["status", "--porcelain"], cwd);
      return out.split("\n").filter((line) => line.trim());
    },

    async ahead({ cwd, base }) {
      const out = await run("git", ["rev-list", "--count", `origin/${base}..HEAD`], cwd);
      return Number(out.trim());
    },

    async push({ cwd, branch }) {
      await run("git", ["push", "-u", "origin", branch], cwd);
    },

    async openDraftPr({ cwd, branch, base, title, body }) {
      const existing = await openPr(cwd, branch);
      if (existing) return existing;
      const out = await run(
        "gh",
        ["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body", body],
        cwd,
      );
      const url = out.trim().split("\n").at(-1)?.trim();
      if (!url) throw new Error("gh pr create did not print the PR URL.");
      return url;
    },
  };
}
