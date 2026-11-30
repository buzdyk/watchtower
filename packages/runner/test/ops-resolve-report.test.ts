import { describe, expect, it } from "vitest";
import { failedTestFiles, failedTestsOf } from "../src/ops-resolve-report.ts";
import { testPackageOf, testPhaseCommands } from "../src/ops.ts";

// The failed test files of the test phase of op_resolve (WT-1154), from the output of vitest.
describe("failedTestFiles", () => {
  it.each([
    ["a FAIL line for each failed test, grouped by file in the order of the output", " FAIL  test/a.test.ts > a > one\n FAIL  test/b.test.ts > b\n FAIL  test/a.test.ts > a > two\n", [{ file: "test/a.test.ts", tests: ["a > one", "a > two"] }, { file: "test/b.test.ts", tests: ["b"] }]],
    ["a file that did not load has no test names", " FAIL  test/a.test.ts [ test/a.test.ts ]\nError: Cannot find module\n", [{ file: "test/a.test.ts", tests: [] }]],
    ["a test named twice counts once", " FAIL  test/a.test.ts > a\n FAIL  test/a.test.ts > a\n", [{ file: "test/a.test.ts", tests: ["a"] }]],
    ["colors and a prefix of pnpm count for nothing", "packages/api test: \x1b[31m FAIL \x1b[39m src/x.spec.tsx > renders\n", [{ file: "src/x.spec.tsx", tests: ["renders"] }]],
    ["the list of the run with ❯ and × is no FAIL line", " ❯ test/a.test.ts (3 tests | 1 failed)\n   × a 3ms\nTests  1 failed\n", []],
    ["no test file", "Segmentation fault\n", []],
  ])("%s", (_name, output, want) => {
    expect(failedTestFiles(output)).toEqual(want);
  });
});

describe("failedTestsOf", () => {
  const [install, api, typecheck] = testPhaseCommands(["api"], false);
  const mask = (text: string) => text.replaceAll("secret", "***");

  it("gives the files in the repo for a test command, with the command and the masked end of the output", () => {
    expect(testPackageOf(api!)).toBe("api");
    expect(failedTestsOf(api!, " FAIL  test/a.test.ts > a\nsecret\n", mask)).toEqual([
      { package: "api", file: "packages/api/test/a.test.ts", tests: ["a"], command: api!.join(" "), output: "FAIL  test/a.test.ts > a\n***" },
    ]);
    expect(failedTestsOf(api!, "killed\n", mask)).toEqual([{ package: "api", file: null, tests: [], command: api!.join(" "), output: "killed" }]);
  });

  it("masks a secret in the name of a test and of a file: they go into the body of the extraction", () => {
    expect(failedTestsOf(api!, " FAIL  test/secret.test.ts > uses secret\n", mask)).toMatchObject([{ file: "packages/api/test/***.test.ts", tests: ["uses ***"] }]);
  });

  it("gives null for the install and the type check: they stay a gate", () => {
    for (const command of [install!, typecheck!, ["scripts/install-deps"] as const]) {
      expect(testPackageOf(command)).toBeNull();
      expect(failedTestsOf(command, " FAIL  test/a.test.ts > a\n", mask)).toBeNull();
    }
  });
});
