import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyTree, removeTree } from "./copy-tree.ts";

describe("copyTree", () => {
  it("copies the files and the folders of a tree, and removeTree removes the copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "watchtower-copy-tree-"));
    try {
      mkdirSync(join(dir, "from", "sub"), { recursive: true });
      writeFileSync(join(dir, "from", "a.ts"), "a");
      writeFileSync(join(dir, "from", "sub", "b.ts"), "b");
      copyTree(join(dir, "from"), join(dir, "to", "copy"));
      expect(readFileSync(join(dir, "to", "copy", "a.ts"), "utf8")).toBe("a");
      expect(readFileSync(join(dir, "to", "copy", "sub", "b.ts"), "utf8")).toBe("b");
      removeTree(join(dir, "to"));
      expect(existsSync(join(dir, "to"))).toBe(false);
    } finally {
      removeTree(dir);
    }
  });
});
