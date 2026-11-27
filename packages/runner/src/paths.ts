// The Paths: line of a spec, and the overlap of two path lists (ADR 0042). The line is in the Scope section of the
// spec, for example:
//
//   Paths: `docs/team-tokens.md`, `packages/api/src/routes/team-tokens.ts`, `packages/api/test/`
//
// A path is a file of the repo, or a directory with a trailing /.

// The paths of the first Paths: line in the Scope section of the description, in their order, each once. A path in
// backticks is as it is. A line with no backticks is split at the commas. A leading ./ goes. Null when the section
// has no Paths: line, or the line has no path. A line in a fenced code block (``` or ~~~) is no heading and no Paths:
// line.
export function parsePaths(description: string): string[] | null {
  let inScope = false;
  // The mark of the open fence: its character and its length. Null outside a fence.
  let fence: { char: string; length: number } | null = null;
  for (const line of description.split("\n")) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      // A closing fence has the same character, at least the same length, and nothing after it.
      if (mark && mark[0] === fence.char && mark.length >= fence.length && line.trim() === mark) fence = null;
      continue;
    }
    // An opening fence of backticks has no backtick after the mark: such a line is inline code.
    if (mark && !(mark[0] === "`" && line.slice(line.indexOf(mark) + mark.length).includes("`"))) {
      fence = { char: mark[0]!, length: mark.length };
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)[\s#]*$/.exec(line);
    if (heading) {
      inScope = /^scope$/i.test(heading[1]!.trim());
      continue;
    }
    if (!inScope) continue;
    const found = /^\s*(?:[*+-]\s+)?(?:\*\*)?Paths:(?:\*\*)?\s*(.*)$/.exec(line);
    if (!found) continue;
    const rest = found[1]!;
    const quoted = [...rest.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    // Linear escapes the marks of markdown in a path with no backticks, for example team\_tokens.
    const raw = quoted.length ? quoted : rest.split(",").map((p) => p.replace(/\\(.)/g, "$1"));
    const paths = [...new Set(raw.map((p) => p.trim().replace(/^\.\//, "")).filter((p) => p !== "" && p !== "/"))];
    return paths.length ? paths : null;
  }
  return null;
}

// True when the directory (with a trailing /) has the path in it.
const holds = (dir: string, path: string) => dir.endsWith("/") && path.startsWith(dir);

// Two paths overlap when they are the same file, or when one is a file in the directory of the other.
export const overlaps = (a: string, b: string) => a === b || holds(a, b) || holds(b, a);

// The paths of mine that overlap a path of theirs, in the order of mine.
export function overlapping(mine: readonly string[], theirs: readonly string[]): string[] {
  return mine.filter((p) => theirs.some((t) => overlaps(p, t)));
}
