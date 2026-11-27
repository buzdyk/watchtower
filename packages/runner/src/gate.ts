import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SAVE_REPLIES } from "./answer-tools.ts";
import { HAND_BACK, SAVE_ISSUE_DOCUMENT } from "./issue-tools.ts";
import { ASK_QUESTION, RECORD_HANDOFF_OUTCOME } from "./tools.ts";

// The push gate. Only the runner's tools push: open_pr, and push_branch in a handoff or a merge run. Nothing merges a PR.
// An answer run pushes and posts nothing: the user sends its replies from the watch (ADR 0025).
// The gate also keeps the Linear tools read-only. Writes to Linear go through the watchtower tools.
// It is a seat belt, not a sandbox: Bash can still write outside the worktree
// by other means, for example with a script, a redirect or a git alias.

export type GateDecision = { allow: true } | { allow: false; reason: string };

export type GateContext = {
  worktree: string;
  realpath?: (path: string) => string;
  // A handoff run on the PR with this number. Its deny reasons name the runner tools of a handoff run.
  // A merge run (merge: true) has the same rules, and only push_branch of these tools (ADR 0013).
  // An answer run (answer: true) has the same rules, and no tool that pushes or posts (ADR 0025).
  handoff?: { pr: number; merge?: boolean; answer?: boolean };
  // True for a run with save_issue_document and upload_proof (ADR 0028). Its Linear deny reason names both.
  documents?: boolean;
  // The plugin directory of the turn (ADR 0034). A deny reason names a script of the bundle with its full path.
  bundle?: string;
  // True for the resolver session of op_resolve (ADR 0041). It has no open_pr and no push_branch: its deny reasons say
  // to commit the merge, as the supervisor pushes main.
  resolver?: boolean;
  // True for a tool call of a subagent. A subagent does not ask the user, does not hand back and does not save
  // the replies.
  subagent?: boolean;
};

const ALLOW: GateDecision = { allow: true };
const FILE_TOOLS: Record<string, string> = {
  Edit: "file_path",
  Write: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
// The built-in web tools. No run of the gate has them: a scoping run searches through search_web (ADR 0030).
const WEB_TOOLS = new Set(["WebSearch", "WebFetch"]);
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "nice", "sudo", "xargs", "timeout"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "eval"]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
const GH_PR_WRITES = new Set(["create", "merge", "close", "edit", "ready", "reopen"]);
// The gh commands that only read. Each other gh command is blocked.
const GH_READS: Record<string, Set<string>> = {
  pr: new Set(["view", "list", "diff", "checks"]),
  run: new Set(["list", "view"]),
  auth: new Set(["status"]),
  repo: new Set(["view"]),
};
const GH_READ_LIST = "gh pr view, list, diff and checks, gh run list and view, gh api with GET, gh auth status and gh repo view";
const GH_OPTIONS_WITH_VALUE = new Set(["-R", "--repo", "--hostname"]);
// The short flags of gh api that take a value: -f and -F are fields, -X is the method.
const GH_API_SHORT_WITH_VALUE = new Set(["f", "F", "H", "X", "p", "q", "t"]);
export const LINEAR_SERVER = "linear";
const LINEAR_PREFIX = `mcp__${LINEAR_SERVER}__`;
export const WATCHTOWER_SERVER = "watchtower";
const MAIN_AGENT_TOOLS = new Set([ASK_QUESTION, HAND_BACK, SAVE_REPLIES, RECORD_HANDOFF_OUTCOME].map((name) => `mcp__${WATCHTOWER_SERVER}__${name}`));
// The end of each deny reason of a push or a post in an answer run. A subagent cannot call save_replies, so it puts
// its draft replies in its report.
function answerSends(ctx: GateContext): string {
  const save = ctx.subagent
    ? "Commit the fixes on the current branch. Put your draft replies in your report. The main agent saves them."
    : "Commit the fixes on the current branch, and call save_replies with the draft replies.";
  return `An answer run does not push and does not post. ${save} The user sends the replies from the watch.`;
}
// The end of each deny reason of a push or a post in the resolver session of op_resolve.
const RESOLVER_SENDS =
  "The resolver session does not push and does not post. Commit the merge in this worktree and end your turn: the supervisor checks the commit, moves the checkout to it and pushes main.";
// The end of the deny reason of a GraphQL read in an answer run: gh api sends a GraphQL query as a POST.
function graphqlRead(bundle: string | undefined): string {
  const script = bundle ? `${bundle}/scripts/open-threads` : "scripts/open-threads";
  return `Read the threads with ${script}, or with gh api GET on the REST endpoints.`;
}
// A prefix rule and not a list, so a write tool that Linear adds later stays blocked.
const LINEAR_READS = /^(get|list|search)_/;

// The Linear MCP tools that only read. extract_images reads the images of an issue, and Linear marks it read-only.
export function isLinearRead(name: string): boolean {
  return LINEAR_READS.test(name) || name === "extract_images";
}

export function checkToolUse(toolName: string, input: unknown, ctx: GateContext): GateDecision {
  const fields = (input ?? {}) as Record<string, unknown>;
  if (ctx.subagent && MAIN_AGENT_TOOLS.has(toolName)) return checkSubagent(toolName, ctx);
  if (WEB_TOOLS.has(toolName)) {
    return deny(`${toolName} is blocked: a run reads the web only through search_web, and only a scoping run and a chat have it (ADR 0030).`);
  }
  if (toolName === "Bash") return checkCommand(String(fields.command ?? ""), ctx);
  if (toolName.startsWith(LINEAR_PREFIX)) return checkLinear(toolName.slice(LINEAR_PREFIX.length), ctx);
  const key = FILE_TOOLS[toolName];
  if (key) return checkPath(toolName, String(fields[key] ?? ""), ctx);
  return ALLOW;
}

export function pushGate(
  worktree: string,
  { handoff, documents, bundle, resolver }: Pick<GateContext, "handoff" | "documents" | "bundle" | "resolver"> = {},
): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    // The SDK sets agent_id only for the tool calls of a subagent.
    const subagent = input.agent_id !== undefined;
    const decision = checkToolUse(input.tool_name, input.tool_input, { worktree, handoff, documents, bundle, resolver, subagent });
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

// Only the main agent asks the user (ADR 0009). A subagent gets no ask_question and no hand_back: it
// stops with its questions, and the main agent asks them. Only the main agent saves the replies of an answer run, and
// records the outcome of a handoff run (ADR 0031).
function checkSubagent(toolName: string, ctx: GateContext): GateDecision {
  const name = toolName.slice(`mcp__${WATCHTOWER_SERVER}__`.length);
  if (name === SAVE_REPLIES) {
    return deny(
      `${SAVE_REPLIES} is blocked in a subagent: only the main agent saves the replies. Put your draft replies in your report. The main agent saves them.`,
    );
  }
  if (name === RECORD_HANDOFF_OUTCOME) {
    return deny(
      `${RECORD_HANDOFF_OUTCOME} is blocked in a subagent: only the main agent records the outcome of the run. Put your counts in your report. The main agent records them in step 6.`,
    );
  }
  const title = ctx.handoff ? `QUESTIONS — PR #${ctx.handoff.pr} <step>` : "QUESTIONS";
  return deny(
    `${name} is blocked in a subagent: only the main agent asks the user. Stop, and report the questions under the title "${title}". The main agent asks them.`,
  );
}

function checkLinear(name: string, ctx: GateContext): GateDecision {
  if (isLinearRead(name)) return ALLOW;
  if (ctx.handoff && !ctx.handoff.merge && !ctx.handoff.answer) {
    return deny(
      `Linear ${name} is blocked: Linear is read-only in a run. Call upload_proof to attach a file to the issue, ${SAVE_ISSUE_DOCUMENT} to write the proof document, comment to comment, and record_extraction to file work.`,
    );
  }
  if (ctx.documents) {
    return deny(
      `Linear ${name} is blocked: Linear is read-only in a run. Call upload_proof to attach a file of the worktree to the issue, ${SAVE_ISSUE_DOCUMENT} to create or update a document of the issue, comment to comment, and record_extraction to file work.`,
    );
  }
  return deny(
    `Linear ${name} is blocked: Linear is read-only in a run. Use the mcp__watchtower__ tools to write to the issue.`,
  );
}

function checkCommand(command: string, ctx: GateContext): GateDecision {
  for (const inner of substitutions(command)) {
    const decision = checkCommand(inner, ctx);
    if (!decision.allow) return decision;
  }
  for (const words of commands(command)) {
    const reason = checkWords(words, ctx);
    if (reason) return deny(reason);
  }
  return ALLOW;
}

function checkWords(all: string[], ctx: GateContext): string | null {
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
    const decision = checkCommand(script, ctx);
    return decision.allow ? null : decision.reason;
  }
  if (program === "git") return checkGit(args, ctx);
  if (program === "gh") return checkGh(args, ctx);
  return null;
}

function checkGit(args: string[], ctx: GateContext): string | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    i += GIT_OPTIONS_WITH_VALUE.has(args[i]!) ? 2 : 1;
  }
  if (args[i] === "push") {
    if (ctx.handoff?.answer) return `git push is blocked. ${answerSends(ctx)}`;
    if (ctx.resolver) return `git push is blocked. ${RESOLVER_SENDS}`;
    if (ctx.handoff) {
      return "git push is blocked. Commit on the current branch, then call push_branch. The runner pushes HEAD to the PR branch, with no force.";
    }
    return "git push is blocked. Commit on the current branch, then call open_pr. The runner pushes the branch.";
  }
  return null;
}

// gh is deny by default: a run uses it only to read. A handoff run has GH_TOKEN (ADR 0012), and it changes
// its PR only through the runner tools.
function checkGh(all: string[], ctx: GateContext): string | null {
  const { words, args } = ghCommand(all);
  const [group = "", action = ""] = words;
  if (ctx.handoff?.answer && !isGhRead(group, action, args)) {
    const what = group === "api" ? `gh api with method ${apiMethod(apiArgs(args))}` : `gh ${[group, action].filter(Boolean).join(" ")}`;
    // A GraphQL query that only reads, such as the query of the open threads, gets the ways to read them.
    const api = group === "api" ? apiArgs(args) : [];
    const readsGraphql = api.includes("graphql") && !api.some((a) => /\bmutation\b/.test(a));
    return `${what} is blocked. A run uses gh only to read: ${GH_READ_LIST}. ${readsGraphql ? `${graphqlRead(ctx.bundle)} ` : ""}${answerSends(ctx)}`;
  }
  if (group === "pr" && GH_PR_WRITES.has(action)) {
    if (ctx.resolver) return `gh pr ${action} is blocked. ${RESOLVER_SENDS}`;
    if (!ctx.handoff) return `gh pr ${action} is blocked. Call open_pr to open the draft PR. Nothing merges from a run.`;
    if (ctx.handoff.merge && (action === "edit" || action === "ready")) {
      return `gh pr ${action} is blocked. A merge run does not change the PR. Merge the base, commit, then call push_branch.`;
    }
    if (action === "edit") return "gh pr edit is blocked. Call update_pr with the body to set the PR body.";
    if (action === "ready") return "gh pr ready is blocked. Call update_pr with ready: true to mark the PR ready for review.";
    return `gh pr ${action} is blocked. The run works on the open PR #${ctx.handoff.pr}. Nothing merges, closes or opens a PR from a run.`;
  }
  if (group === "api") {
    const method = apiMethod(apiArgs(args));
    if (method === "GET") return null;
    if (ctx.resolver) return `gh api with method ${method} is blocked. Only GET calls are allowed. ${RESOLVER_SENDS}`;
    if (ctx.handoff && !ctx.handoff.merge) {
      return `gh api with method ${method} is blocked. Only GET calls are allowed. Call update_pr to set the PR body or to mark the PR ready.`;
    }
    return `gh api with method ${method} is blocked. Only GET calls are allowed.`;
  }
  if (!group || GH_READS[group]?.has(action)) return null;
  const blocked = `gh ${[group, action].filter(Boolean).join(" ")} is blocked. A run uses gh only to read: ${GH_READ_LIST}.`;
  if (ctx.resolver) return `${blocked} ${RESOLVER_SENDS}`;
  if (!ctx.handoff) return `${blocked} Call open_pr to open the draft PR.`;
  if (ctx.handoff.merge) return `${blocked} Commit, then call push_branch. Nothing posts to GitHub from a merge run.`;
  return `${blocked} Call push_branch to push, and update_pr to set the PR body or to mark the PR ready. Nothing posts a comment or a review to GitHub from a run.`;
}

// True when the gh command only reads: a command of GH_READS, or gh api with GET. gh with no command reads.
function isGhRead(group: string, action: string, args: string[]): boolean {
  if (group === "api") return apiMethod(apiArgs(args)) === "GET";
  return !group || Boolean(GH_READS[group]?.has(action));
}

// The arguments of gh api after the word api.
function apiArgs(args: string[]): string[] {
  return args.slice(args.indexOf("api") + 1);
}

// The words of a gh command with no flags, and the arguments after the global flags. A flag such as -R
// before the command does not hide the command from the gate.
function ghCommand(args: string[]): { words: string[]; args: string[] } {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) words.push(arg);
    else if (GH_OPTIONS_WITH_VALUE.has(arg)) i++;
  }
  return { words, args };
}

// gh api uses POST when the call has fields and no method. Short flags can be in one word, as in -iXPOST
// or -fbody=x: a flag that takes a value takes the rest of the word, or the next word. gh uses the last
// method of the call, as in -X GET -X POST.
function apiMethod(args: string[]): string {
  let fields = false;
  let method: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--method") method = args[++i] ?? "";
    if (arg.startsWith("--method=")) method = arg.slice(9);
    if (/^--(field|raw-field|input)(=|$)/.test(arg)) fields = true;
    if (arg.startsWith("--") || !arg.startsWith("-")) continue;
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!;
      if (!GH_API_SHORT_WITH_VALUE.has(flag)) continue;
      const rest = arg.slice(j + 1).replace(/^=/, "");
      const value = rest || (args[i + 1] ?? "");
      if (flag === "X") method = value;
      if (flag === "f" || flag === "F") fields = true;
      if (!rest) i++;
      break;
    }
  }
  return method?.toUpperCase() ?? (fields ? "POST" : "GET");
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
