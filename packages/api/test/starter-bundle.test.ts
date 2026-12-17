import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUNDLE_FILE_MAX_BYTES, BUNDLE_LOADED_DIRS, BUNDLE_VERSION_MAX_BYTES, bundleSkills, checkHandoffFiles, HANDOFF_DIR, WriteBundleVersion } from "@watchtower/contract";
import { readStarterBundle, STARTER_DIR } from "../src/starter-bundle.ts";

// The top of the checkout of this test: the tree of the starter bundle is in git.
const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const files = readStarterBundle(checkout);
const paths = files.map((f) => f.path);
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("readStarterBundle", () => {
  it("gives the files of the tree in path order, and only the script is executable", () => {
    expect(paths).toEqual([...paths].sort());
    expect(paths).toContain("handoff/shapes.json");
    expect(files.filter((f) => f.executable).map((f) => f.path)).toEqual(["scripts/open-threads"]);
    expect(files.find((f) => f.path === "scripts/open-threads")!.content).toMatch(/^#!/);
  });

  it("names the path when the directory does not exist", () => {
    // A path of the checkout that does not exist.
    const top = join(checkout, "packages/api/test/no-such-checkout");
    expect(() => readStarterBundle(top)).toThrow(join(top, STARTER_DIR));
  });
});

// Root reads each file, so the row needs another user.
describe.skipIf(process.getuid?.() === 0)("readStarterBundle with a file that it cannot read", () => {
  it("gives the error of the file with its path, not the error of a missing directory", () => {
    const top = mkdtempSync(join(tmpdir(), "starter-bundle-"));
    try {
      const file = join(top, STARTER_DIR, "docs/a.md");
      mkdirSync(join(top, STARTER_DIR, "docs"), { recursive: true });
      writeFileSync(file, "a\n", { mode: 0o000 });
      chmodSync(file, 0o000);
      expect(() => readStarterBundle(top)).toThrow(`EACCES: permission denied, open '${file}'`);
      expect(() => readStarterBundle(top)).not.toThrow("is not a directory");
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
});

describe("the starter bundle", () => {
  it("passes the checks of the handoff files, and has no block that the table does not name", () => {
    const checked = checkHandoffFiles(files);
    expect(checked).toEqual({ config: expect.anything() });
    const { table, blocks } = (checked as Extract<typeof checked, { config: unknown }>).config;
    const named = new Set([
      table.header,
      table.range,
      table.roundCap,
      ...table.steps.filter((s) => s !== "review" && s !== "proof"),
      ...Object.values(table.reviews).map((r) => r.block),
      ...Object.values(table.proofs).flatMap((p) => [p.block, p.rangeBlock]),
    ]);
    expect(Object.keys(blocks).sort()).toEqual([...named].sort());
    expect(paths.filter((p) => p.startsWith(HANDOFF_DIR)).length).toBe(named.size + 1);
  });

  it("has the five skills, and no path outside the directories of a bundle", () => {
    expect(bundleSkills(paths)).toEqual(["answer-pr", "grill-pr", "grill-pr-review", "handoff-pr", "proof-pr"]);
    const dirs = [HANDOFF_DIR, ...BUNDLE_LOADED_DIRS];
    expect(paths.filter((p) => !dirs.some((dir) => p.startsWith(dir)))).toEqual([]);
  });

  // A handoff run that follows /handoff-pr has no shape, and the api refuses its outcome (HANDOFF_SHAPE_NOT_SET).
  it("does not tell a run that follows /handoff-pr to record the outcome of a handoff", () => {
    expect(files.find((f) => f.path === "docs/skills/handoff-pr/SKILL.md")!.content).not.toContain("record_handoff_outcome");
  });

  it("parses as the files of a version, in the size limits", () => {
    const note = "The starter bundle";
    expect(WriteBundleVersion.safeParse({ base: null, note, files }).error?.issues ?? []).toEqual([]);
    expect(files.filter((f) => bytes(f.content) > BUNDLE_FILE_MAX_BYTES).map((f) => f.path)).toEqual([]);
    expect(files.reduce((sum, f) => sum + bytes(f.content), bytes(note))).toBeLessThanOrEqual(BUNDLE_VERSION_MAX_BYTES);
  });
});
