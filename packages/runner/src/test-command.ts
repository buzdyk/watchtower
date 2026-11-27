// The test commands of the Bash calls of the resolver session of op_resolve (ADR 0041). No imports: ops-tools.ts and
// resolver.ts both read it.

// The programs of a test command, and the words after them that make the call a test or the type check.
const TEST_RUNNERS = new Set(["pnpm", "npm", "npx", "yarn"]);
const TEST_WORDS = /^(?:test|typecheck|vitest|tsc)(?::\S*)?$/;

// The parts of a Bash line, split at |, ||, &&, ;, &, a newline and a parenthesis, with the words of each part and the
// operator after it. A quoted text is one word. The & of a redirection (2>&1, &>file) does not split.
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
  return parts.filter((p) => p.words.length || p.op !== null);
}

// The words of a part with no leading assignments of variables (CI=1 pnpm test).
function withoutEnv(words: string[]): string[] {
  const i = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return i === -1 ? [] : words.slice(i);
}

// True when the words run tests or the type check: pnpm, npm, npx or yarn with the word test, typecheck, vitest or tsc
// (test:unit too), bash or sh with a script in a test/ directory, or make test. A path or a package name with "test"
// in it (test/a.ts, @watchtower/test-utils) is not the word test.
function isTestCall(all: string[]): boolean {
  const [program = "", ...args] = withoutEnv(all);
  const name = program.split("/").at(-1)!;
  if (TEST_RUNNERS.has(name)) return args.some((a) => TEST_WORDS.test(a));
  if (name === "bash" || name === "sh") return /(?:^|\/)test\/[^/\s]+\.sh$/.test(args.find((a) => !a.startsWith("-")) ?? "");
  if (name === "make") return args.some((a) => a === "test");
  return false;
}

// The test command of a Bash line: null when the line runs no test command. known is true only when the line is one
// test command, with an optional leading `cd <dir> &&`: then the exit of the Bash call is the exit of the test.
export function testCommand(line: string): { known: boolean } | null {
  const parts = lineParts(line);
  if (!parts.some((p) => isTestCall(p.words))) return null;
  const first = parts[0]!;
  const cd = first.op === "&&" && first.words.length === 2 && first.words[0] === "cd";
  const rest = cd ? parts.slice(1) : parts;
  return { known: rest.length === 1 && rest[0]!.op === null && isTestCall(rest[0]!.words) };
}

// The test call of a Bash line, as one text of its words with no leading assignments and no redirection: the key of
// the last run of a test (ops-tools.ts). So a run alone after a run with a pipe counts as the next run of the same
// test. null when the line runs no test command.
export function testKey(line: string): string | null {
  const part = lineParts(line).find((p) => isTestCall(p.words));
  if (!part) return null;
  const words = withoutEnv(part.words);
  // A redirection (2>&1, > out.txt) is not part of the test call.
  const redirect = words.findIndex((w) => /^(?:\d*>|&>|<)/.test(w));
  return (redirect === -1 ? words : words.slice(0, redirect)).join(" ");
}
