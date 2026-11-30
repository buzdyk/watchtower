import { ApiRequestError, type Client } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { type FailedTest, failedTestFiles, failedTestsOf, failureExtraction, fileTestFailures, testFailuresLine } from "../src/ops-resolve-report.ts";
import { fakeClient } from "./fakes.ts";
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

// The client of the supervisor sends a request again after a timeout or a 502 to 504 (WT-1154).
describe("fileTestFailures", () => {
  const failure: FailedTest = { package: "api", file: "packages/api/test/a.test.ts", tests: ["a"], command: "pnpm test", output: "FAIL" };
  const ctx = { runId: "ops1", sha: "abc", team: "WT" as const, steps: { failedStep: null, headMoved: true } };
  const conflict = (error: string) => new ApiRequestError(409, { error });

  it("records with a toolCallId of the run, the package and the file, so that the API gives the stored row to a repeat", async () => {
    const { fake, client } = fakeClient();
    await fileTestFailures(client as unknown as Pick<Client, "extractions">, [failure, { ...failure, file: null }], ctx);
    expect(fake.extractions.record.mock.calls.map(([input]) => (input as { toolCallId: string }).toolCallId)).toEqual([
      "release-test:ops1:api:packages/api/test/a.test.ts",
      "release-test:ops1:api:",
    ]);
  });

  it.each([
    ["being filed: filed", "extraction is already being filed", undefined],
    ["filed: filed", "extraction is already filed", undefined],
    ["dropped: an error", "extraction is already dropped", "The extraction stays unfiled: extraction is already dropped."],
  ])("a 409 of File for an extraction already %s", async (_name, error, want) => {
    const { fake, client } = fakeClient();
    fake.extractions.file.mockRejectedValueOnce(conflict(error));
    const [out] = await fileTestFailures(client as unknown as Pick<Client, "extractions">, [failure], ctx);
    expect(out!.error).toBe(want);
  });
});

// The body of the extraction tells what the steps after the test phase did: only a release whose steps each ran and
// exited 0 went on.
describe("failureExtraction", () => {
  const f = { package: "api", file: "packages/api/test/a.test.ts", tests: ["a"] };
  const ctx = { runId: "ops1", sha: "abc", command: "pnpm test", output: "FAIL" };
  it.each([
    ["each step exited 0", { failedStep: null, headMoved: true }, "The release went on: a failed test does not stop a release (ADR 0041)."],
    ["a person stopped the drain", { failedStep: null, headMoved: true, stopped: true as const, stoppedStep: "make up" }, "The checkout moved to the merge commit, then a person stopped the drain, so `make up` did not run."],
    ["a step after the fast-forward failed", { failedStep: "make install", headMoved: true }, "The checkout moved to the merge commit, then `make install` of the release failed."],
    ["the fast-forward failed", { failedStep: "git merge --ff-only abc", headMoved: false }, "but `git merge --ff-only abc` of the release failed."],
  ])("%s", (name, steps, want) => {
    const { body } = failureExtraction(f, { ...ctx, steps });
    expect(body).toContain(want);
    if (name !== "each step exited 0") expect(body).not.toContain("The release went on");
  });
});

describe("testFailuresLine", () => {
  const at = { package: "api", tests: [] };
  it.each([
    ["no extraction, with the error", { ...at, file: "packages/api/test/a.test.ts", extractionId: null, error: "The supervisor cannot record the extraction: down." }, "packages/api/test/a.test.ts: no extraction. The supervisor cannot record the extraction: down."],
    ["an extraction that stays unfiled, with the error", { ...at, file: null, extractionId: "e1", error: "The extraction stays unfiled: no runner." }, "the tests of packages/api: extraction e1. The extraction stays unfiled: no runner."],
    ["a filed extraction", { ...at, file: "packages/api/test/a.test.ts", extractionId: "e1" }, "packages/api/test/a.test.ts: extraction e1, filed"],
  ])("%s", (_name, failure, item) => {
    expect(testFailuresLine([failure])).toBe(
      `Tests failed in the test phase, and the supervisor did not stop the release for them. The supervisor filed an extraction for each failed test file, and the runner creates its Linear issue: ${item}.`,
    );
  });
});
