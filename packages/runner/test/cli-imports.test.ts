import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src/", import.meta.url));

// The modules that the static imports of a file of src load, the file itself included: the relative paths and the
// packages. An `import type` loads nothing, and an import() is not static.
function staticImports(file: string, root = src, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const text = readFileSync(join(root, file), "utf8");
  for (const [, spec = ""] of text.matchAll(/^(?:import|export)\s+(?!type\s)(?:[^;"]*?\sfrom\s+)?"([^"]+)";?/gms)) {
    if (spec.startsWith(".")) staticImports(join(dirname(file), spec), root, seen);
    else seen.add(spec);
  }
  return seen;
}

describe("cli.ts", () => {
  it("the static imports of cli.ts do not load the runner, the supervisor, Linear or the agent SDK", () => {
    const loaded = staticImports("cli.ts");
    expect(loaded).toContain("token.ts");
    for (const heavy of ["runner.ts", "supervisor.ts", "linear.ts", "@anthropic-ai/claude-agent-sdk"]) {
      expect(loaded, heavy).not.toContain(heavy);
    }
  });

  it("staticImports follows a relative import over lines, with or without a semicolon, and skips an import type", () => {
    const root = mkdtempSync(join(tmpdir(), "wt-imports-"));
    writeFileSync(join(root, "a.ts"), 'import type { T } from "./t.ts";\nimport {\n  b,\n  type B,\n} from "./b.ts";\n');
    writeFileSync(join(root, "b.ts"), 'export { c } from "./c.ts";\nimport "pkg";\nimport { d } from "./d.ts"\n');
    writeFileSync(join(root, "c.ts"), 'import { a } from "./a.ts";\n');
    writeFileSync(join(root, "d.ts"), "");
    expect([...staticImports("a.ts", root)].sort()).toEqual(["a.ts", "b.ts", "c.ts", "d.ts", "pkg"]);
  });
});
