import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readMakeTargets, stackMode, stackModeLine, TargetRepoError, targetRepoLine } from "../src/makefile.ts";

function repoWith(makefile: string | null): string {
  const repo = mkdtempSync(join(tmpdir(), "makefile-"));
  if (makefile !== null) writeFileSync(join(repo, "Makefile"), makefile);
  return repo;
}

describe("readMakeTargets", () => {
  it("reads the explicit rules of the targets", async () => {
    const repo = repoWith(".PHONY: worktree up down install\nworktree :\n\tscripts/worktree\nup: deps\n\tdocker compose up\ndown:\n\tdocker compose down\ninstall:\n\tpnpm install\n");
    expect(await readMakeTargets(repo)).toEqual({ makefile: true, worktree: true, up: true, down: true, install: true });
  });

  it("reads no rule from a .PHONY line, an indented line, an assignment or a longer name", async () => {
    const repo = repoWith(".PHONY: up down\nup := 1\n\tdown:\nworktree-runner:\ninstaller:\n");
    expect(await readMakeTargets(repo)).toEqual({ makefile: true, worktree: false, up: false, down: false, install: false });
  });

  // POSIX make has the assignments ::= and :::=. A double-colon rule (up::) is a rule.
  it("reads no rule from a ::= or :::= assignment, and reads a double-colon rule", async () => {
    const assigned = repoWith("worktree:\nup ::= 1\ndown :::= 1\n");
    const targets = await readMakeTargets(assigned);
    expect(targets).toEqual({ makefile: true, worktree: true, up: false, down: false, install: false });
    expect(stackMode(targets)).toEqual({ mode: "no-stack" });
    const partial = await readMakeTargets(repoWith("worktree:\nup:\ndown ::= 1\n"));
    expect(stackMode(partial)).toEqual({ mode: "partial", missing: ["down"] });
    expect(await readMakeTargets(repoWith("worktree::\nup::\ndown ::\n"))).toEqual({
      makefile: true,
      worktree: true,
      up: true,
      down: true,
      install: false,
    });
  });

  // GNU make has no rule for a target-specific variable (down: FLAGS := -v) or for a line in a define block.
  it("reads no rule from a target-specific variable or from a line in a define block", async () => {
    const targets = await readMakeTargets(repoWith("worktree:\ndefine HELP\nup: start\nendef\ndown: FLAGS := -v\n"));
    expect(targets).toEqual({ makefile: true, worktree: true, up: false, down: false, install: false });
    expect(stackMode(targets)).toEqual({ mode: "no-stack" });
    for (const line of ["down: FLAGS = x", "down: export FOO=1", "down: override X += 1", "down: private Y ?= 1", "down:: Z != date"]) {
      expect((await readMakeTargets(repoWith(`${line}\n`))).down, line).toBe(false);
    }
    const defines = "export define A :=\nup:\nendef\noverride define B =\ndefine C\ndown:\nendef\ninstall:\nendef\n";
    expect(await readMakeTargets(repoWith(defines))).toEqual({ makefile: true, worktree: false, up: false, down: false, install: false });
  });

  // In a define block, GNU make reads a line that starts with a tab as a line of text, not as define or endef. A space
  // then a tab is not a tab line.
  it("ends a define block at an endef with no tab first, and not at a tab line endef", async () => {
    const tabbed = await readMakeTargets(repoWith("worktree:\ndefine A\n\tdefine B\nx\n\tendef\nup: y\nendef\n"));
    expect(tabbed.up).toBe(false);
    const spaced = await readMakeTargets(repoWith("worktree:\n \tdefine A\nup: y\n \tendef\ndown:\n"));
    expect([spaced.up, spaced.down]).toEqual([false, true]);
  });

  // make joins a line that ends with a backslash and the next line before it reads them.
  it("joins a continued line before it reads the rules", async () => {
    const targets = await readMakeTargets(repoWith("worktree:\ndown: \\\n  FLAGS := -v\nup:\n"));
    expect(targets.down).toBe(false);
    expect(targets.up).toBe(true);
    const comment = await readMakeTargets(repoWith("worktree:\n# a note \\\ndown:\nup:\n"));
    expect(comment.down).toBe(false);
    // Two backslashes are a backslash, not a continuation.
    const escaped = await readMakeTargets(repoWith("worktree:\nX = a\\\\\ndown:\nup:\n"));
    expect(escaped.down).toBe(true);
  });

  it("reads a rule with prerequisites, an order-only prerequisite or a recipe on its line, and after a recipe line define", async () => {
    const repo = repoWith("worktree: install\n\tdefine X\nup: | dir\ndown: ; @echo FOO=1\ninstall::\n");
    expect(await readMakeTargets(repo)).toEqual({ makefile: true, worktree: true, up: true, down: true, install: true });
  });

  it("gives no target and no Makefile for a repo with no Makefile", async () => {
    expect(await readMakeTargets(repoWith(null))).toEqual({ makefile: false, worktree: false, up: false, down: false, install: false });
  });
});

describe("readMakeTargets and a Makefile that does not read", () => {
  // A directory in the place of the Makefile: the read fails with EISDIR, and the repo has a Makefile.
  it("throws the error of the read, and does not report no Makefile", async () => {
    const repo = repoWith(null);
    mkdirSync(join(repo, "Makefile"));
    const read = readMakeTargets(repo);
    await expect(read).rejects.toBeInstanceOf(TargetRepoError);
    await expect(read).rejects.toThrow(`The Makefile of ${repo} does not read: EISDIR`);
  });

  it("logs the error of the read at the start", async () => {
    const repo = repoWith(null);
    mkdirSync(join(repo, "Makefile"));
    const line = await targetRepoLine(repo);
    expect(line).toMatch(new RegExp(`^target repo: The Makefile of ${repo} does not read: EISDIR`));
    expect(line).toContain("Each run in a worktree fails before make worktree.");
    expect(line).not.toContain("has no Makefile");
  });
});

describe("stackMode", () => {
  const t = (worktree: boolean, up: boolean, down: boolean) => ({ makefile: true, worktree, up, down, install: false });

  it.each([
    ["worktree, up and down", t(true, true, true), { mode: "stack" }],
    ["worktree only", t(true, false, false), { mode: "no-stack" }],
    ["worktree and up", t(true, true, false), { mode: "partial", missing: ["down"] }],
    ["worktree and down", t(true, false, true), { mode: "partial", missing: ["up"] }],
    ["up and down", t(false, true, true), { mode: "partial", missing: ["worktree"] }],
    ["only up", t(false, true, false), { mode: "partial", missing: ["worktree", "down"] }],
    ["no target", t(false, false, false), { mode: "partial", missing: ["worktree"] }],
  ])("gives the mode of a repo with %s", (_name, targets, mode) => {
    expect(stackMode(targets)).toEqual(mode);
  });
});

describe("stackModeLine", () => {
  it("gives the stack mode, the no-stack mode, or the error of a partial set", async () => {
    const stack = repoWith("worktree:\nup:\ndown:\n");
    expect(stackModeLine(stack, await readMakeTargets(stack))).toBe(`target repo: ${stack} is in stack mode: make worktree, up and down.`);
    const none = repoWith("worktree:\n");
    expect(stackModeLine(none, await readMakeTargets(none))).toBe(
      `target repo: ${none} is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.`,
    );
    const partial = repoWith("worktree:\nup:\n");
    expect(stackModeLine(partial, await readMakeTargets(partial))).toBe(
      `target repo: The Makefile of ${partial} misses the make targets down. A target repo has worktree, up and down, or worktree only. ` +
        "See docs/target-repo.md of Watch Tower. Each run in a worktree fails before make worktree. A scoping run and a chat run start.",
    );
    const empty = repoWith(null);
    expect(stackModeLine(empty, await readMakeTargets(empty))).toContain(`${empty} has no Makefile, so it misses the make targets worktree.`);
  });
});

// serve logs this line at its start.
describe("targetRepoLine", () => {
  it("logs the no-stack mode for a repo with worktree only, and the error of a partial set", async () => {
    const none = repoWith("worktree:\n");
    expect(await targetRepoLine(none)).toBe(
      `target repo: ${none} is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.`,
    );
    const partial = repoWith("worktree:\nup:\n");
    expect(await targetRepoLine(partial)).toBe(
      `target repo: The Makefile of ${partial} misses the make targets down. A target repo has worktree, up and down, or worktree only. ` +
        "See docs/target-repo.md of Watch Tower. Each run in a worktree fails before make worktree. A scoping run and a chat run start.",
    );
  });
});
