import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The test files of src, as text. The keys are paths from src, such as pages/WatchPage.test.tsx.
// The test reads the files when it runs. An import.meta.glob result can come from the transform cache, which
// does not see a new test file.
const src = resolve(import.meta.dirname, "..");
const testFiles = Object.fromEntries(
  globSync("**/*.test.tsx", { cwd: src }).map((path) => [path, readFileSync(resolve(src, path), "utf8")]),
);

// A direct call of userEvent: setup, and also an action such as click, type or keyboard, which makes its own user.
const DIRECT_CALL = /userEvent\.\w+\(/;

// The test files that call userEvent directly. Only test/render.tsx can call it, in setupUser.
function directCalls(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path, text]) => path !== "test/render.tsx" && DIRECT_CALL.test(text))
    .map(([path]) => path)
    .sort();
}

function expectNoDirectCall(files: Record<string, string>) {
  const paths = directCalls(files);
  if (paths.length === 0) return;
  throw new Error(
    [
      "These test files call userEvent directly:",
      ...paths.map((path) => `  ${path}`),
      "Use setupUser(signal) from test/render.tsx. It stops the user events of a test at its timeout.",
    ].join("\n"),
  );
}

describe("the check for a direct userEvent call", () => {
  it("reads the test files of src", () => {
    expect(Object.keys(testFiles)).toContain("pages/WatchPage.test.tsx");
  });

  it("finds no direct userEvent call in a test file", () => {
    expectNoDirectCall(testFiles);
  });

  it("fails on a test file with a direct userEvent.setup and names the file", () => {
    const files = {
      "pages/Late.test.tsx": "const user = userEvent.setup();",
      "pages/Safe.test.tsx": "const user = setupUser(signal);",
    };
    expect(() => expectNoDirectCall(files)).toThrow(
      "These test files call userEvent directly:\n  pages/Late.test.tsx\nUse setupUser(signal) from test/render.tsx.",
    );
  });

  it.each(["click(button)", "type(input, 'a')", "keyboard('{Enter}')", "dblClick(row)"])(
    "fails on a test file with a direct userEvent.%s",
    (call) => {
      expect(directCalls({ "pages/Late.test.tsx": `await userEvent.${call};` })).toEqual(["pages/Late.test.tsx"]);
    },
  );

  it("does not count userEvent in a test name", () => {
    expect(directCalls({ "test/render.test.tsx": 'it("types like userEvent.setup while the signal", () => {});' })).toEqual(
      [],
    );
  });

  it("allows a direct userEvent call in test/render.tsx", () => {
    expect(directCalls({ "test/render.tsx": "return userEvent.setup({ ...options });" })).toEqual([]);
  });
});
