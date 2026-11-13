import { BundlePath, type BundleFile, clashingPaths } from "@watchtower/contract";
import { type DiffLine, lineDiff } from "./diff.ts";

// The change of one file from a version to another. A changed file has a change of its content, of its executable
// flag, or of both. lines: the line diff of the content, empty when only the flag changed. The line diff does not show
// the newline at the end of the file, so newline gives its change: before and after are true when the content ends
// with a newline. newline is null when that is the same, or when the file is added or removed.
export type FileChange = {
  path: string;
  kind: "added" | "removed" | "changed";
  before: BundleFile | null;
  after: BundleFile | null;
  lines: DiffLine[];
  newline: { before: boolean; after: boolean } | null;
};

// The files that differ from before to after, in path order. A file with no change is not in the list. With
// withLines false, each change has no lines, so a call on each key press stays cheap.
export function diffFiles(before: BundleFile[], after: BundleFile[], withLines = true): FileChange[] {
  const old = new Map(before.map((f) => [f.path, f]));
  const now = new Map(after.map((f) => [f.path, f]));
  const paths = [...new Set([...old.keys(), ...now.keys()])].sort();
  const changes: FileChange[] = [];
  for (const path of paths) {
    const a = old.get(path) ?? null;
    const b = now.get(path) ?? null;
    if (a && b && a.content === b.content && a.executable === b.executable) continue;
    const kind = !a ? "added" : !b ? "removed" : "changed";
    const lines = !withLines || a?.content === b?.content ? [] : lineDiff(a?.content ?? "", b?.content ?? "");
    const endA = a?.content.endsWith("\n");
    const endB = b?.content.endsWith("\n");
    const newline = a && b && endA !== endB ? { before: endA!, after: endB! } : null;
    changes.push({ path, kind, before: a, after: b, lines, newline });
  }
  return changes;
}

// The error of each path of the editor, or null for a valid path: an empty path, a path that BundlePath refuses (a
// leading "/", a ".." or "." segment, an empty segment, a "\"), a path of two files, or the path of a file that is
// also a directory of another file. The last two are the clashes that WriteBundleVersion refuses.
export function pathErrors(paths: string[]): (string | null)[] {
  const counts = new Map<string, number>();
  for (const path of paths) counts.set(path, (counts.get(path) ?? 0) + 1);
  const clashes = new Set(clashingPaths(paths.map((path) => ({ path }))));
  return paths.map((path) => {
    if (path === "") return "The path is empty.";
    if (!BundlePath.safeParse(path).success) return 'Give a relative path with "/" between its parts, with no "..", "." or empty part.';
    if (counts.get(path)! > 1) return "Another file has this path.";
    if (clashes.has(path)) return "This path is a directory of another file.";
    return null;
  });
}

// The URL of a version page, and of the diff of two versions.
export const versionPath = (bundle: string, number: number) => `/bundles/${encodeURIComponent(bundle)}/versions/${number}`;
export const diffPath = (bundle: string, from: number, to: number) => `/bundles/${encodeURIComponent(bundle)}/diff?from=${from}&to=${to}`;
