import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The contract of a target repo (docs/target-repo.md): the make targets that the runner uses in WATCHTOWER_REPO.
export const TARGETS = ["worktree", "up", "down", "install"] as const;
export type Target = (typeof TARGETS)[number];

// The targets of the Makefile at the root of the repo. makefile is false when the repo has no Makefile.
export type MakeTargets = { makefile: boolean } & Record<Target, boolean>;

// The stack mode of a repo. stack: worktree, up and down. no-stack: worktree only. partial: any other set: missing
// names the targets that the repo needs for the nearest mode.
export type StackMode = { mode: "stack" } | { mode: "no-stack" } | { mode: "partial"; missing: Exclude<Target, "install">[] };

export const TARGET_REPO_DOC = "docs/target-repo.md";

// The error of a target repo that a run in a worktree cannot use: a partial set of targets, or a Makefile that does not
// read. The run fails with it before make worktree.
export class TargetRepoError extends Error {}

// The start and the end of a define block. A line that starts with a tab is a line of a recipe, so a define or an endef
// directive starts with no tab. Other spaces and tabs can come before the directive, for example a space then a tab.
const DEFINE = /^(?!\t)\s*(?:(?:export|override|private)\s+)*define\s/;
const ENDEF = /^(?!\t)\s*endef(?:\s|#|$)/;
// A backslash at the end of a line continues the line, as in make. An even count of backslashes is not a continuation.
const CONTINUATION = /(?<!\\)((?:\\\\)*)\\\r?\n/g;
// The text after the colon of a target-specific variable, for example down: FLAGS := -v or up: export FOO = 1.
const TARGET_VARIABLE = /^\s*(?:(?:export|override|private)\s+)*[^\s=:#;|]+\s*(?:=|:=|::=|:::=|\?=|\+=|!=)/;

// True when text has an explicit rule of target: a line that starts with the target and a colon. An assignment
// (target := value, target ::= value, target :::= value) is not a rule. A double-colon rule (target::) is a rule. A
// target-specific variable (target: NAME := value) and a line in a define block are not rules. The read joins each
// continued line first.
function hasRule(text: string, target: string): boolean {
  const rule = new RegExp(`^${target}\\s*::?(?!:*=)(.*)$`);
  let depth = 0;
  for (const line of text.replace(CONTINUATION, "$1 ").split(/\r?\n/)) {
    if (DEFINE.test(line)) depth += 1;
    else if (depth > 0 && ENDEF.test(line)) depth -= 1;
    else if (depth === 0) {
      const match = rule.exec(line);
      if (match && !TARGET_VARIABLE.test(match[1] ?? "")) return true;
    }
  }
  return false;
}

// The targets of the Makefile of the repo. It reads the Makefile again on each call: a pull of the repo can change it.
// No Makefile gives makefile: false. Another error of the read throws a TargetRepoError: the read does not know the
// targets.
export async function readMakeTargets(repo: string): Promise<MakeTargets> {
  let text: string;
  try {
    text = await readFile(join(repo, "Makefile"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { makefile: false, worktree: false, up: false, down: false, install: false };
    throw new TargetRepoError(`The Makefile of ${repo} does not read: ${err instanceof Error ? err.message : String(err)}`);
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
  const missing: Exclude<Target, "install">[] = [];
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

const WORKTREE_RUNS_FAIL = "Each run in a worktree fails before make worktree. A scoping run and a chat run start.";

// The line of the start log: the stack mode of the repo, or the error of a partial set.
export function stackModeLine(repo: string, targets: MakeTargets): string {
  const mode = stackMode(targets);
  if (mode.mode === "partial") return `target repo: ${partialError(repo, targets, mode.missing)} ${WORKTREE_RUNS_FAIL}`;
  if (mode.mode === "stack") return `target repo: ${repo} is in stack mode: make worktree, up and down.`;
  return `target repo: ${repo} is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.`;
}

// The line of the start log of serve: it reads the Makefile of the repo. When the read fails, the line gives the error.
export async function targetRepoLine(repo: string): Promise<string> {
  try {
    return stackModeLine(repo, await readMakeTargets(repo));
  } catch (err) {
    return `target repo: ${err instanceof Error ? err.message : String(err)}. ${WORKTREE_RUNS_FAIL}`;
  }
}
