// The test commands of the Bash calls of the resolver session of op_resolve (ADR 0041). It imports no module of the
// runner: ops-tools.ts and resolver.ts both read it.

import { posix } from "node:path";

// The package managers, and the options of each that take the next word as their value. The other options take no
// value.
const RUNNERS: Record<string, Set<string>> = {
  pnpm: new Set(["-F", "--filter", "--filter-prod", "-C", "--dir", "--reporter", "--loglevel", "--workspace-concurrency", "--test-pattern"]),
  npm: new Set(["-w", "--workspace", "--prefix", "--loglevel"]),
  yarn: new Set(["--cwd"]),
};
// The options of npx that take a value.
const NPX_OPTIONS = new Set(["-p", "--package", "-c", "--call"]);
// The scripts and programs of a test or the type check (test:unit too).
const TEST_WORDS = /^(?:test|typecheck|vitest|tsc)(?::\S*)?$/;
// The programs that run vitest or tsc, after npx or exec.
const TEST_PROGRAMS = new Set(["vitest", "tsc"]);
// The options that only show the version or the help: the call runs no test.
const NO_RUN = new Set(["--version", "--help", "-v", "-h"]);

// The parts of a Bash line, split at |, ||, &&, ;, &, a newline and a parenthesis, with the words of each part and the
// operator after it. A quoted text is one word. The & of a redirection (2>&1, &>file) does not split. A part with no
// words before a newline, a ; or the end is not a part, and a newline or a ; at the end of the line is no operator: the
// line `pnpm test\n` is one test command.
function lineParts(line: string): { words: string[]; op: string | null }[] {
  const parts: { words: string[]; op: string | null }[] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endPart = (op: string | null) => {
    endWord();
    parts.push({ words, op });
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
    } else if (c === "&" && (line[i - 1] === ">" || line[i + 1] === ">")) {
      word = (word ?? "") + c;
    } else if ((c === "&" || c === "|") && line[i + 1] === c) {
      endPart(c + c);
      i++;
    } else if (";&|()\n".includes(c)) {
      endPart(c);
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endPart(null);
  const kept = parts.filter((p) => p.words.length || (p.op !== null && p.op !== "\n" && p.op !== ";"));
  const last = kept.at(-1);
  if (last && (last.op === "\n" || last.op === ";")) last.op = null;
  return kept;
}

// The words of the program of a part, with no leading assignments of variables (CI=1 pnpm test) and no wrapper: env
// with its options and assignments, timeout with its options and its duration, and time. dirs gets the directory of
// each -C or --chdir of env, in order (-C dir, -Cdir, --chdir dir, --chdir=dir).
function programWords(all: string[], dirs: string[] = []): string[] {
  let words = all;
  for (;;) {
    const [first = "", ...rest] = words;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) words = rest;
    else if (first === "env") {
      dirs.push(...envDirs(rest));
      words = skipOptions(rest, new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]));
    } else if (first === "timeout") words = skipOptions(rest, new Set(["-s", "--signal", "-k", "--kill-after"])).slice(1);
    else if (first === "time") words = skipOptions(rest, new Set(["-f", "--format", "-o", "--output"]));
    else return words;
  }
}

// The directories of the -C and --chdir options of env, in order, from the words after env.
function envDirs(words: string[]): string[] {
  const dirs: string[] = [];
  for (let i = 0; i < words.length && words[i]!.startsWith("-"); i++) {
    const w = words[i]!;
    if (w === "-C" || w === "--chdir") dirs.push(words[++i] ?? "");
    else if (w.startsWith("--chdir=")) dirs.push(w.slice("--chdir=".length));
    else if (/^-C./.test(w)) dirs.push(w.slice(2));
    else if (w === "-u" || w === "--unset" || w === "-S" || w === "--split-string") i++;
  }
  return dirs;
}

// The words after the leading options, each option with its value when it is in withValue.
function skipOptions(words: string[], withValue: Set<string>): string[] {
  let i = 0;
  while (i < words.length && words[i]!.startsWith("-")) i += withValue.has(words[i]!) ? 2 : 1;
  return words.slice(i);
}

// True when the words run tests or the type check: a test script as the command of pnpm, npm or yarn, or after run or
// exec (pnpm --filter @watchtower/runner exec vitest run), vitest or tsc after npx, bash or sh with a script in a test/
// directory, or make test. A test word as an argument (pnpm add -D vitest, pnpm why vitest), a path or a package name
// with "test" in it (test/a.ts, @watchtower/test-utils), and a call for the version or the help are not a test.
function isTestCall(all: string[]): boolean {
  const [program = "", ...args] = programWords(all);
  const name = program.split("/").at(-1)!;
  if (args.some((a) => NO_RUN.has(a))) return false;
  const withValue = RUNNERS[name];
  if (withValue) {
    let [command = "", ...rest] = skipOptions(args, withValue);
    // yarn workspace <name> <script>
    if (name === "yarn" && command === "workspace") [, command = "", ...rest] = rest;
    if (command === "run" || command === "run-script" || command === "exec") [command = ""] = skipOptions(rest, withValue);
    return TEST_WORDS.test(command);
  }
  if (name === "npx") return TEST_PROGRAMS.has(skipOptions(args, NPX_OPTIONS)[0] ?? "");
  if (name === "bash" || name === "sh") return /(?:^|\/)test\/[^/\s]+\.sh$/.test(args.find((a) => !a.startsWith("-")) ?? "");
  if (name === "make") return args.some((a) => a === "test");
  return false;
}

// The directory of the words `cd <dir>` or `pushd <dir>`, with no leading ./ and no trailing /: "" for the current
// directory. null when the words are not cd or pushd with one directory.
function cdDir(words: string[]): string | null {
  if (words.length !== 2 || (words[0] !== "cd" && words[0] !== "pushd")) return null;
  return normalDir(words[1]!);
}

// The directory dir with no leading ./, no trailing / and no .. that it can resolve: "" for the current directory.
function normalDir(dir: string): string {
  const normal = posix.normalize(dir).replace(/(?<=.)\/+$/, "");
  return normal === "." ? "" : normal;
}

// The directory into after the directory dir: an absolute directory replaces dir, and a relative one goes on from it.
function enter(dir: string, into: string): string {
  if (into.startsWith("/")) return normalDir(into);
  return into ? normalDir(posix.join(dir, into)) : dir;
}

// The test command of a Bash line: null when the line runs no test command. known is true only when the line is one
// test command, with an optional leading `cd <dir> &&`: then the exit of the Bash call is the exit of the test.
export function testCommand(line: string): { known: boolean } | null {
  const parts = lineParts(line);
  if (!parts.some((p) => isTestCall(p.words))) return null;
  const first = parts[0]!;
  const cd = first.op === "&&" && cdDir(first.words) !== null;
  const rest = cd ? parts.slice(1) : parts;
  return { known: rest.length === 1 && rest[0]!.op === null && isTestCall(rest[0]!.words) };
}

// The test call of a Bash line, as one text: the directory of the test, then the words of the program with no leading
// assignment, no wrapper and no redirection (`cd packages/runner && pnpm test`). It is the key of the last run of a
// test (ops-tools.ts). The directory of the test starts at cwd, the directory of the Bash call relative to the scratch
// worktree ("" for the scratch worktree, an absolute path outside it), then goes into each cd part before the test and
// each -C or --chdir of env. So a run alone after a run with a pipe counts as the next run of the same test, and the
// same command in two directories is two tests. The same test from the scratch worktree with `cd packages/runner &&`
// and from packages/runner with no cd has one key. An option of the program that changes its directory (pnpm -C,
// npm --prefix, yarn --cwd, make -C) stays in the words, so two of its directories are two keys. null when the line
// runs no test command.
export function testKey(line: string, cwd = ""): string | null {
  let dir = normalDir(cwd);
  for (const part of lineParts(line)) {
    const into = cdDir(part.words);
    if (into !== null) {
      dir = enter(dir, into);
      continue;
    }
    if (!isTestCall(part.words)) continue;
    const chdirs: string[] = [];
    const words = programWords(part.words, chdirs);
    for (const d of chdirs) dir = enter(dir, normalDir(d));
    // A redirection (2>&1, > out.txt) is not part of the test call.
    const redirect = words.findIndex((w) => /^(?:\d*>|&>|<)/.test(w));
    const call = (redirect === -1 ? words : words.slice(0, redirect)).join(" ");
    return dir ? `cd ${dir} && ${call}` : call;
  }
  return null;
}
