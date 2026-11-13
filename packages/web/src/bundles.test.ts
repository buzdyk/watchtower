import { describe, expect, it } from "vitest";
import { diffFiles, pathErrors, rebaseFiles } from "./bundles.ts";

const file = (path: string, content = "a\n", executable = false) => ({ path, content, executable });

describe("diffFiles", () => {
  it("gives each file added, removed or changed in path order, and leaves out a file with no change", () => {
    const before = [file("b"), file("c"), file("d", "x\n")];
    const after = [file("d", "y\n"), file("a"), file("b")];
    expect(diffFiles(before, after).map((c) => [c.path, c.kind])).toEqual([
      ["a", "added"],
      ["c", "removed"],
      ["d", "changed"],
    ]);
  });

  it("gives the line diff of a changed content, and no lines for a change of executable only", () => {
    const [content, flag] = diffFiles([file("a", "x\ny\n"), file("s")], [file("a", "x\nz\n"), file("s", "a\n", true)]);
    expect(content!.lines).toEqual([
      { kind: "same", text: "x" },
      { kind: "del", text: "y" },
      { kind: "add", text: "z" },
    ]);
    expect(flag).toMatchObject({ kind: "changed", lines: [], before: { executable: false }, after: { executable: true } });
  });

  it("gives the content of an added file as added lines, and of a removed file as removed lines", () => {
    const [added] = diffFiles([], [file("a", "x\n")]);
    const [removed] = diffFiles([file("a", "x\n")], []);
    expect(added!.lines).toEqual([{ kind: "add", text: "x" }]);
    expect(removed!.lines).toEqual([{ kind: "del", text: "x" }]);
  });

  it("gives the removed newline at the end of a file whose lines are all the same, and no newline change for other files", () => {
    const [eol, other] = diffFiles([file("a", "x\ny\n"), file("b", "x\n")], [file("a", "x\ny"), file("b", "y\n")]);
    expect(eol).toMatchObject({ kind: "changed", newline: { before: true, after: false } });
    expect(eol!.lines.every((l) => l.kind === "same")).toBe(true);
    expect(other!.newline).toBeNull();
  });

  it("with withLines false, gives the changes with no lines", () => {
    expect(diffFiles([file("a", "x\n")], [file("a", "y\n")], false)).toMatchObject([{ kind: "changed", lines: [] }]);
  });
});

describe("pathErrors", () => {
  it("marks an empty path, a path that is not relative or has a .. or . part, and each path of two files", () => {
    const paths = ["", "../a", "a/../b", "/a", "a/", "a//b", "./a", "a\\b", "ok/a.md", "dup", "dup"];
    const errors = pathErrors(paths);
    expect(errors[0]).toBe("The path is empty.");
    expect(errors.slice(1, 8).every((e) => e?.startsWith("Give a relative path"))).toBe(true);
    expect(errors.slice(8)).toEqual([null, "Another file has this path.", "Another file has this path."]);
  });

  it("marks the path of a file that is a directory of another file, as WriteBundleVersion refuses it", () => {
    expect(pathErrors(["docs/a.md", "docs"])).toEqual([null, "This path is a directory of another file."]);
    expect(pathErrors(["a/b/c.md", "a/b"])).toEqual([null, "This path is a directory of another file."]);
    expect(pathErrors(["docs/a.md", "docs.md"])).toEqual([null, null]);
  });
});

describe("rebaseFiles", () => {
  const base = [file("a", "a\n"), file("b", "b\n"), file("c", "c\n"), file("d", "d\n")];

  it("gives a file that ours did not change the file of theirs, and keeps each edit of ours", () => {
    // Ours: changes a, removes c, adds e. Theirs: changes b, removes d, adds f.
    const ours = [file("a", "a2\n"), file("b", "b\n"), file("d", "d\n"), file("e", "e\n")];
    const theirs = [file("a", "a\n"), file("b", "b3\n"), file("c", "c\n"), file("f", "f\n")];
    expect(rebaseFiles(base, ours, theirs)).toEqual({
      files: [file("a", "a2\n"), file("b", "b3\n"), file("e", "e\n"), file("f", "f\n")],
      kept: [],
    });
  });

  it("keeps ours on a path that both changed to different files, and names it in kept", () => {
    // a: both change the content. b: ours removes it, theirs flips executable. c: both add c with another content.
    // d: both make the same change, so it is not in kept.
    const ours = [file("a", "ours\n"), file("c", "c\n"), file("d", "d2\n"), file("e", "ours\n")];
    const theirs = [file("a", "theirs\n"), file("b", "b\n", true), file("c", "c\n"), file("d", "d2\n"), file("e", "theirs\n")];
    expect(rebaseFiles(base, ours, theirs)).toEqual({
      files: [file("a", "ours\n"), file("c", "c\n"), file("d", "d2\n"), file("e", "ours\n")],
      kept: ["a", "b", "e"],
    });
  });
});
