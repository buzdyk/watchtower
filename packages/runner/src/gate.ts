import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// The push gate. Only the runner's open_pr tool pushes, and nothing merges.
// The gate also keeps the Linear tools read-only. Writes to Linear go through the watchtower tools.
// It is a seat belt, not a sandbox: Bash can still write outside the worktree
// by other means, for example with a script, a redirect or a git alias.

export type GateDecision = { allow: true } | { allow: false; reason: string };

export type GateContext = {
  worktree: string;
  realpath?: (path: string) => string;
};

const ALLOW: GateDecision = { allow: true };
const FILE_TOOLS: Record<string, string> = {
  Edit: "file_path",
  Write: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "nice", "sudo", "xargs", "timeout"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "eval"]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const GH_PR_WRITES = new Set(["create", "merge", "close", "edit", "ready", "reopen"]);
const GH_API_FIELDS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
export const LINEAR_SERVER = "linear";
const LINEAR_PREFIX = `mcp__${LINEAR_SERVER}__`;
// A prefix rule and not a list, so a write tool that Linear adds later stays blocked.
const LINEAR_READS = /^(get|list|search)_/;

// The Linear MCP tools that only read. extract_images reads the images of an issue, and Linear marks it read-only.
// The Linear proxy of the runner gives a session only these tools.
export function isLinearRead(name: string): boolean {
  return LINEAR_READS.test(name) || name === "extract_images";
}

export function checkToolUse(toolName: string, input: unknown, ctx: GateContext): GateDecision {
  const fields = (input ?? {}) as Record<string, unknown>;
  if (toolName === "Bash") return checkCommand(String(fields.command ?? ""));
  if (toolName.startsWith(LINEAR_PREFIX)) return checkLinear(toolName.slice(LINEAR_PREFIX.length));
  const key = FILE_TOOLS[toolName];
  if (key) return checkPath(toolName, String(fields[key] ?? ""), ctx);
  return ALLOW;
}

export function pushGate(worktree: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const decision = checkToolUse(input.tool_name, input.tool_input, { worktree });
    if (decision.allow) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      },
    };
  };
}

function checkPath(toolName: string, path: string, ctx: GateContext): GateDecision {
  if (!path) return deny(`${toolName} needs a path in the worktree ${ctx.worktree}.`);
  const real = ctx.realpath ?? realpathOfNearest;
  const root = real(ctx.worktree);
  const target = real(resolve(ctx.worktree, path));
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return deny(`${toolName} on ${path} is blocked: it is outside the worktree ${ctx.worktree}.`);
  }
  if (rel.split(sep)[0] === ".git") return deny(`${toolName} on ${path} is blocked: do not change .git.`);
  return ALLOW;
}

// The real path of a file that may not exist yet: resolve the nearest parent that exists.
function realpathOfNearest(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  return join(realpathOfNearest(parent), basename(path));
}

function checkLinear(name: string): GateDecision {
  if (isLinearRead(name)) return ALLOW;
  return deny(
    `Linear ${name} is blocked: Linear is read-only in a session. Use the mcp__watchtower__ tools to write to the issue.`,
  );
}

function checkCommand(command: string): GateDecision {
  for (const inner of substitutions(command)) {
    const decision = checkCommand(inner);
    if (!decision.allow) return decision;
  }
  for (const words of commands(command)) {
    const reason = checkWords(words);
    if (reason) return deny(reason);
  }
  return ALLOW;
}

function checkWords(all: string[]): string | null {
  let words = all;
  while (words.length) {
    const [first = "", ...rest] = words;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || first.startsWith("-") || /^\d+[smhd]?$/.test(first)) {
      words = rest;
    } else if (WRAPPERS.has(first)) {
      words = rest;
    } else break;
  }
  const [name = "", ...args] = words;
  const program = basename(name);
  if (SHELLS.has(program)) {
    const flag = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    const script = program === "eval" ? args.join(" ") : flag === -1 ? undefined : args[flag + 1];
    if (script === undefined) return null;
    const decision = checkCommand(script);
    return decision.allow ? null : decision.reason;
  }
  if (program === "git") return checkGit(args);
  if (program === "gh") return checkGh(args);
  return null;
}

function checkGit(args: string[]): string | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    i += GIT_OPTIONS_WITH_VALUE.has(args[i]!) ? 2 : 1;
  }
  if (args[i] === "push") {
    return "git push is blocked. Commit on the current branch, then call open_pr. The runner pushes the branch.";
  }
  return null;
}

function checkGh(args: string[]): string | null {
  const [group, action, ...rest] = args;
  if (group === "pr" && action && GH_PR_WRITES.has(action)) {
    return `gh pr ${action} is blocked. Call open_pr to open the draft PR. Nothing merges from a session.`;
  }
  if (group === "api") {
    const method = apiMethod([action ?? "", ...rest]);
    if (method !== "GET") return `gh api with method ${method} is blocked. Only GET calls are allowed.`;
  }
  return null;
}

// gh api uses POST when the call has fields and no method.
function apiMethod(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-X" || arg === "--method") return (args[i + 1] ?? "").toUpperCase();
    if (arg.startsWith("--method=")) return arg.slice(9).toUpperCase();
    if (arg.startsWith("-X") && arg.length > 2) return arg.slice(2).toUpperCase();
  }
  const hasFields = args.some((a) => GH_API_FIELDS.has(a) || /^(--field|--raw-field|--input)=/.test(a));
  return hasFields ? "POST" : "GET";
}

// The text inside $(...) and backticks, which the shell runs as commands.
function substitutions(command: string): string[] {
  const found: string[] = [];
  for (const m of command.matchAll(/`([^`]*)`/g)) found.push(m[1]!);
  for (let i = command.indexOf("$("); i !== -1; i = command.indexOf("$(", i + 2)) {
    let depth = 1;
    let j = i + 2;
    for (; j < command.length && depth; j++) {
      if (command[j] === "(") depth++;
      else if (command[j] === ")") depth--;
    }
    found.push(command.slice(i + 2, depth ? j : j - 1));
  }
  return found;
}

// Splits a command line into simple commands of words. Quotes group words.
// The operators ; & | && || ( ) and new lines end a command.
function commands(line: string): string[][] {
  const result: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) result.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'" || c === '"') {
      const close = line.indexOf(c, i + 1);
      const end = close === -1 ? line.length : close;
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (c === "\\" && i + 1 < line.length) {
      if (line[i + 1] !== "\n") word = (word ?? "") + line[i + 1];
      i++;
    } else if (";&|()\n".includes(c)) {
      endCommand();
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endCommand();
  return result;
}

function deny(reason: string): GateDecision {
  return { allow: false, reason };
}
