import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The contract of a target repo (docs/target-repo.md): the make targets that the runner uses in WATCHTOWER_REPO.
export const TARGETS = ["worktree", "up", "down", "install"] as const;
export type Target = (typeof TARGETS)[number];

// The targets of the Makefile at the root of the repo. makefile is false when the repo has no Makefile.
export type MakeTargets = { makefile: boolean } & Record<Target, boolean>;

// The stack mode of a repo. stack: worktree, up and down. no-stack: worktree only. partial: any other set: missing
// names the targets that the repo needs for the nearest mode.
export type StackMode = { mode: "stack" } | { mode: "no-stack" } | { mode: "partial"; missing: Target[] };

export const TARGET_REPO_DOC = "docs/target-repo.md";

// True when text has an explicit rule of target: a line that starts with the target and a colon. An assignment
// (target := value, target ::= value, target :::= value) is not a rule. A double-colon rule (target::) is a rule.
function hasRule(text: string, target: string): boolean {
  return new RegExp(`^${target}\\s*:(?!:*=)`, "m").test(text);
}

// The one read of the targets of the repo. The worktree port, the stack report, the sweep and the start log share it.
// It reads the Makefile again on each call: a pull of the repo can change it.
export async function readMakeTargets(repo: string): Promise<MakeTargets> {
  let text: string;
  try {
    text = await readFile(join(repo, "Makefile"), "utf8");
  } catch {
    return { makefile: false, worktree: false, up: false, down: false, install: false };
  }
  return {
    makefile: true,
    worktree: hasRule(text, "worktree"),
    up: hasRule(text, "up"),
    down: hasRule(text, "down"),
    install: hasRule(text, "install"),
  };
}

export function stackMode(targets: MakeTargets): StackMode {
  const missing: Target[] = [];
  if (!targets.worktree) missing.push("worktree");
  if (targets.up && !targets.down) missing.push("down");
  if (targets.down && !targets.up) missing.push("up");
  if (missing.length > 0) return { mode: "partial", missing };
  return targets.up ? { mode: "stack" } : { mode: "no-stack" };
}

// The error of a repo with a partial set of targets. It names the missing targets and the doc of the contract.
export function partialError(repo: string, targets: MakeTargets, missing: Target[]): string {
  const where = targets.makefile ? `The Makefile of ${repo}` : `${repo} has no Makefile, so it`;
  return (
    `${where} misses the make targets ${missing.join(", ")}. A target repo has worktree, up and down, or worktree only. ` +
    `See ${TARGET_REPO_DOC} of Watch Tower.`
  );
}

// The line of the start log: the stack mode of the repo, or the error of a partial set.
export function stackModeLine(repo: string, targets: MakeTargets): string {
  const mode = stackMode(targets);
  if (mode.mode === "partial") return `target repo: ${partialError(repo, targets, mode.missing)} Each run in a worktree fails before make worktree. A scoping run and a chat run start.`;
  if (mode.mode === "stack") return `target repo: ${repo} is in stack mode: make worktree, up and down.`;
  return `target repo: ${repo} is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.`;
}

// The line of the start log of serve: it reads the Makefile of the repo.
export async function targetRepoLine(repo: string): Promise<string> {
  return stackModeLine(repo, await readMakeTargets(repo));
}
