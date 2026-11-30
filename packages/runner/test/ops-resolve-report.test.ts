import { ApiRequestError, type Client } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { type FailedTest, failedTestFiles, failedTestsOf, failureExtraction, fileTestFailures, notRunFailure, releaseTestFailures, testFailuresLine } from "../src/ops-resolve-report.ts";
import { fakeClient } from "./fakes.ts";
import { TEST_MIN_MS, TYPECHECK_RESERVE_MS, testPackageOf, testPhaseCommands, testTimeout } from "../src/ops.ts";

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
    // A test command that the supervisor killed at its deadline keeps the timeout, for the body of the extraction.
    expect(failedTestsOf(api!, "killed\n", mask, 60_000)).toEqual([{ package: "api", file: null, tests: [], command: api!.join(" "), output: "killed", timedOut: 60_000 }]);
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

// A test command ends TYPECHECK_RESERVE_MS before the deadline of the phase, so that a test that hangs leaves the
// type check its time (WT-1154). A test command with less than TEST_MIN_MS over the reserve does not run. The install and the type
// check get the time left, at least 1 ms.
describe("testTimeout", () => {
  const [install, api, typecheck] = testPhaseCommands(["api"], false);
  it.each([
    ["a test command, with the reserve left", api!, TYPECHECK_RESERVE_MS + 60_000, 60_000],
    ["a test command, with the least time over the reserve", api!, TYPECHECK_RESERVE_MS + TEST_MIN_MS, TEST_MIN_MS],
    ["a test command, with 1 ms over the reserve: it does not run", api!, TYPECHECK_RESERVE_MS + 1, null],
    ["a test command, with no time over the reserve: it does not run", api!, TYPECHECK_RESERVE_MS, null],
    ["the install", install!, 20 * 60_000, 20 * 60_000],
    ["the type check", typecheck!, TYPECHECK_RESERVE_MS, TYPECHECK_RESERVE_MS],
    ["the type check after the deadline", typecheck!, -5, 1],
  ])("%s", (_name, command, left, want) => {
    expect(testTimeout(command, left)).toBe(want);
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
    ["each step exited 0", { failedStep: null, headMoved: true }, undefined, "The release went on: a failed test does not stop a release (ADR 0041)."],
    ["a person stopped the drain", { failedStep: null, headMoved: true, stopped: true as const, stoppedStep: "make up" }, undefined, "The checkout moved to the merge commit, then a person stopped the drain, so `make up` did not run."],
    ["a step after the fast-forward failed", { failedStep: "make install", headMoved: true }, undefined, "The checkout moved to the merge commit, then `make install` of the release failed."],
    ["the fast-forward failed", { failedStep: "git merge --ff-only abc", headMoved: false }, undefined, "but `git merge --ff-only abc` of the release failed."],
    ["the command timed out", { failedStep: null, headMoved: true }, 90_000, "`pnpm test` timed out after 1.5 min, so the supervisor killed it, in the test phase"],
  ])("%s", (name, steps, timedOut, want) => {
    const { body } = failureExtraction(f, { ...ctx, steps, timedOut });
    expect(body).toContain(want);
    if (name !== "each step exited 0" && !timedOut) expect(body).not.toContain("The release went on");
    if (!timedOut) expect(body).toContain("`pnpm test` failed in the test phase");
  });
});

// A test command with no time left before the time of the type check did not run: its extraction says so, with no
// timeout, no failed test and no output (WT-1154).
describe("a test command that did not run", () => {
  it("gives one failure for the package, with no file, and an extraction that says that it did not run", () => {
    const [, api] = testPhaseCommands(["api"], false);
    const failure = notRunFailure(api!);
    expect(failure).toEqual({ package: "api", file: null, tests: [], command: api!.join(" "), output: "", notRun: true });
    const { title, body } = failureExtraction(failure, { runId: "ops1", sha: "abc", command: failure.command, output: "", steps: { failedStep: null, headMoved: true }, notRun: true });
    expect(title).toBe("Tests did not run after a release resolve: packages/api");
    expect(body).toBe(
      `\`${api!.join(" ")}\` did not run in the test phase of op_resolve of the release of ops run ops1, on the merge commit abc: the phase had less than 1 min left before the 5 min that it keeps for the type check. No test of the package ran, and the supervisor did not stop the release for it. The release went on.\n\nPackage: api\nFile: packages/api`,
    );
    // The sentence of the steps does not give the rule of a failed test: no test of the package failed.
    const failedStep = failureExtraction(failure, { runId: "ops1", sha: "abc", command: failure.command, output: "", steps: { failedStep: "make install", headMoved: true }, notRun: true }).body;
    expect(failedStep).toContain("the supervisor did not stop the release for it. The checkout moved to the merge commit, then `make install` of the release failed.");
    expect(failedStep).not.toContain("A failed test");
  });
});

// The release record keeps the package, the file and the extraction of each failure, and notRun for a package whose
// tests did not run (WT-1154).
describe("releaseTestFailures", () => {
  it("sends notRun only for a package whose tests did not run", () => {
    const failures = [
      { package: "api", file: "packages/api/test/a.test.ts", tests: ["a"], extractionId: "e1", error: "x" },
      { package: "runner", file: null, tests: [], extractionId: "e2", notRun: true as const },
    ];
    expect(releaseTestFailures({ status: "resolved", files: [], testFailures: failures })).toEqual({
      testFailures: [
        { package: "api", file: "packages/api/test/a.test.ts", extractionId: "e1" },
        { package: "runner", file: null, extractionId: "e2", notRun: true },
      ],
    });
  });
});

describe("testFailuresLine", () => {
  const at = { package: "api", tests: [] };
  it.each([
    ["no extraction, with the error", { ...at, file: "packages/api/test/a.test.ts", extractionId: null, error: "The supervisor cannot record the extraction: down." }, "packages/api/test/a.test.ts: no extraction. The supervisor cannot record the extraction: down"],
    ["an extraction that stays unfiled, with the error", { ...at, file: null, extractionId: "e1", error: "The extraction stays unfiled: no runner." }, "the tests of packages/api: extraction e1. The extraction stays unfiled: no runner"],
    ["a filed extraction", { ...at, file: "packages/api/test/a.test.ts", extractionId: "e1" }, "packages/api/test/a.test.ts: extraction e1, filed"],
  ])("%s", (_name, failure, item) => {
    expect(testFailuresLine([failure])).toBe(
      `Tests failed in the test phase, and the supervisor did not stop the release for them. The supervisor filed an extraction for each failed test file, and the runner creates its Linear issue: ${item}.`,
    );
  });

  // A package whose test command did not run is no failed test file (WT-1154).
  it("a package whose tests did not run", () => {
    const failures = [
      { ...at, file: "packages/api/test/a.test.ts", extractionId: "e1" },
      { package: "runner", tests: [], file: null, extractionId: "e2", notRun: true as const },
    ];
    expect(testFailuresLine(failures)).toBe(
      "Tests failed or did not run in the test phase, and the supervisor did not stop the release for them. The supervisor filed an extraction for each failed test file and for each package whose tests did not run, and the runner creates its Linear issue: packages/api/test/a.test.ts: extraction e1, filed; the tests of packages/runner did not run: extraction e2, filed.",
    );
  });
});
