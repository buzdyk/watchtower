import { ApiRequestError, type Client, type PutTestFailure, type Team } from "@watchtower/contract";
import { tail } from "./ops-exec.ts";
import { sentenceOf } from "./ops-parse.ts";
import { type TestCommand, testPackageOf } from "./ops-resolve.ts";
import { TEST_MIN_MS, TYPECHECK_RESERVE_MS } from "./ops-steps.ts";

// The report of op_resolve (ADR 0041): the lines of the summary, and the test files that failed in the test phase.
// A failed test does not stop the release: the supervisor files an extraction for each failed file (WT-1154).

// The most characters of the output of a failed command of the test phase in the reason of op_resolve, and in the
// body of the extraction of a failed test file: the end of the output, with the summary of the test runner.
export const TEST_FAILURE_TAIL = 2000;

// A test file that failed in the test phase, with the extraction that the supervisor filed for it. file: the path in
// the repo, null when the output names no test file. tests: the names of the failed tests, "describe > test".
// extractionId: null when the record failed. error: why the record or the file of the extraction failed.
// notRun: the test command of the package did not run (notRunFailure), so the failure is of no test file. The release
// record keeps it.
export type TestFailure = PutTestFailure & { tests: string[]; error?: string; notRun?: true };

// The result of op_resolve (ADR 0041), and the data of its line of the summary. sha: the merge commit, when resolved.
// files: the files with a conflict. tests: the runs of the test phase of the supervisor, in order: "<command> (exit
// <n>)" or "<command> (timed out after <m> min)", with m the deadline of the phase (TEST_PHASE_TIMEOUT_MS) for the
// install and the type check, and the timeout of the command (testTimeout) for a test command. None when no run of
// the phase ended before a stop of the supervisor. reason: when failed or asked-stop. testFailures: the
// failed test files of a resolved release, each with its extraction (WT-1154).
export type ResolveReport = {
  status: "resolved" | "asked-stop" | "failed";
  sha?: string;
  files: string[];
  tests?: string[];
  reason?: string;
  testFailures?: TestFailure[];
};

// The steps of op_resolve that rejected after the resolver session committed sha. started: false when the note
// before the steps rejected, so no step ran.
export type ResolveError = { sha: string; reason: string; started: boolean };

// The escape sequences of a terminal, which a test runner can write also with no terminal.
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

// The failed test files of the output of a vitest run, in the order of the output, each with the names of its failed
// tests. vitest names each failed test on a line "FAIL  <file> > <describe> > <test>", and a file that did not load
// on a line "FAIL  <file> [ <file> ]". A prefix of pnpm before FAIL counts for nothing. Empty when the output names no
// test file.
export function failedTestFiles(output: string): { file: string; tests: string[] }[] {
  const files = new Map<string, string[]>();
  for (const line of output.replace(ANSI, "").split("\n")) {
    const m = /(?:^|\s)FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>\s+(.+?)|\s+\[.*\])?\s*$/.exec(line);
    if (!m) continue;
    const tests = files.get(m[1]!) ?? [];
    if (m[2] && !tests.includes(m[2])) tests.push(m[2]);
    files.set(m[1]!, tests);
  }
  return [...files].map(([file, tests]) => ({ file, tests }));
}

// What the steps of the release from the fast-forward on did, after the test phase. failedStep: the step that failed,
// null when each step exited 0. headMoved: true when the fast-forward moved the checkout to the merge commit.
// stopped: a person stopped the drain, so stoppedStep and each step after it did not run (WT-997).
export type StepsOutcome = { failedStep: string | null; headMoved?: boolean; stopped?: true; stoppedStep?: string };

// The sentence of the body of an extraction about the steps after the test phase. rule: false when the body already
// says why the supervisor did not stop the release, so the sentence does not give the rule of a failed test.
function stepsSentence({ failedStep, headMoved, stopped, stoppedStep }: StepsOutcome, rule = true): string {
  const failed = "A failed test does not stop a release (ADR 0041).";
  if (stopped) return `${rule ? `${failed} ` : ""}The checkout moved to the merge commit, then a person stopped the drain, so \`${stoppedStep ?? "the restart step"}\` did not run.`;
  if (failedStep === null) return rule ? "The release went on: a failed test does not stop a release (ADR 0041)." : "The release went on.";
  if (headMoved === true) return `${rule ? `${failed} ` : ""}The checkout moved to the merge commit, then \`${failedStep}\` of the release failed.`;
  return rule ? `A failed test does not stop a release (ADR 0041), but \`${failedStep}\` of the release failed.` : `\`${failedStep}\` of the release failed.`;
}

// The title and the body of the extraction of a failed test file of pkg. command: the command of the test phase.
// output: the end of its output, masked. steps: what the steps of the release did after the test phase. timedOut: the
// timeout in milliseconds, when the supervisor killed the command at its deadline. notRun: the command did not run, as
// the test phase had no time left before the time of the type check (testTimeout).
export function failureExtraction(
  f: { package: string; file: string | null; tests: string[] },
  ctx: { runId: string; sha: string; command: string; output: string; steps: StepsOutcome; timedOut?: number; notRun?: boolean },
) {
  const where = f.file ?? `packages/${f.package}`;
  const at = `in the test phase of op_resolve of the release of ops run ${ctx.runId}, on the merge commit ${ctx.sha}`;
  if (ctx.notRun) {
    const why = `\`${ctx.command}\` did not run ${at}: the phase had less than ${minutesOf(TEST_MIN_MS)} min left before the ${minutesOf(TYPECHECK_RESERVE_MS)} min that it keeps for the type check. No test of the package ran, and the supervisor did not stop the release for it.`;
    return { title: `Tests did not run after a release resolve: ${where}`, body: [`${why} ${stepsSentence(ctx.steps, false)}`, `Package: ${f.package}\nFile: ${where}`].join("\n\n") };
  }
  const tests = f.tests.length ? f.tests.map((t) => `- ${t}`).join("\n") : "- The output names no failed test.";
  const what = ctx.timedOut === undefined ? "failed" : `timed out after ${minutesOf(ctx.timedOut)} min, so the supervisor killed it,`;
  const body = [
    `\`${ctx.command}\` ${what} ${at}. ${stepsSentence(ctx.steps)}`,
    `Package: ${f.package}\nFile: ${where}`,
    `Failed tests:\n${tests}`,
    `The end of the output:\n\n\`\`\`\n${ctx.output}\n\`\`\``,
  ].join("\n\n");
  return { title: `Test fails after a release resolve: ${where}`, body };
}

// A failed test file of the test phase, before the supervisor files it: the command and the end of its output, masked.
// timedOut: the timeout of the command in milliseconds, when the supervisor killed it at its deadline. notRun: the
// command did not run, as the phase had no time left before the time of the type check.
export type FailedTest = { package: string; file: string | null; tests: string[]; command: string; output: string; timedOut?: number; notRun?: true };

// The failure of a test command that did not run: the test phase had no time left before the time of the type check
// (testTimeout). One failure for the package, with no file: no test of the package ran.
export function notRunFailure(command: TestCommand): FailedTest {
  return { package: testPackageOf(command) ?? command.join(" "), file: null, tests: [], command: command.join(" "), output: "", notRun: true };
}

// The failed test files of a command of the test phase that exited with a code other than 0, or that the supervisor
// killed at its deadline (timedOut, in milliseconds), as in its output. A failed or timed-out test command does not
// stop the release (WT-1154): the supervisor files an extraction for each file. A test command whose output names no
// test file gives one failure with no file. Null for the install and the type check: they stay a gate, as does the
// deadline of the phase for them.
export function failedTestsOf(command: TestCommand, output: string, mask: (text: string) => string, timedOut?: number): FailedTest[] | null {
  const pkg = testPackageOf(command);
  if (pkg === null) return null;
  const at = { package: pkg, command: command.join(" "), output: failureTail(output, mask), ...(timedOut === undefined ? {} : { timedOut }) };
  // The names of the tests and the files go into the body of the extraction, so the supervisor parses the masked output.
  const files = failedTestFiles(mask(output));
  if (!files.length) return [{ ...at, file: null, tests: [] }];
  return files.map(({ file, tests }) => ({ ...at, file: `packages/${pkg}/${file.replace(/^\.\//, "")}`, tests }));
}

// The failed test files of the report of the release (PUT /runs/:id/release), as its field: the API fills the issues.
// None with no failed test.
export function releaseTestFailures(r: ResolveReport | undefined): { testFailures?: PutTestFailure[] } {
  const failures = r?.testFailures ?? [];
  return failures.length ? { testFailures: failures.map((f) => ({ package: f.package, file: f.file, extractionId: f.extractionId, ...(f.notRun ? { notRun: f.notRun } : {}) })) } : {};
}

// Records an extraction on the ops watch of the run for each failure, and files it: the runner of the team creates
// the Linear issue in Backlog (leftover: the action is of Watch Tower). The supervisor calls it only after the steps
// of the release returned, so that the body tells what they did. A failed record or file does not stop the release:
// the failure keeps the error, and the summary names it.
export async function fileTestFailures(
  client: Pick<Client, "extractions">,
  failures: FailedTest[],
  ctx: { runId: string; sha: string; team: Team; steps: StepsOutcome },
): Promise<TestFailure[]> {
  const out: TestFailure[] = [];
  for (const { command, output, timedOut, notRun, ...f } of failures) {
    const { title, body } = failureExtraction(f, { runId: ctx.runId, sha: ctx.sha, command, output, steps: ctx.steps, timedOut, notRun });
    // The client sends a request again after a timeout or a 502 to 504: the API gives the stored row for the same
    // toolCallId, so a repeat makes no second extraction.
    const toolCallId = `release-test:${ctx.runId}:${f.package}:${f.file ?? ""}`;
    const recorded = await client.extractions.record({ runId: ctx.runId, title, body, team: ctx.team, toolCallId }).catch((err: Error) => err);
    if (recorded instanceof Error) {
      out.push({ ...f, ...(notRun ? { notRun } : {}), extractionId: null, error: sentenceOf(`The supervisor cannot record the extraction: ${recorded.message}`) });
      continue;
    }
    // A 409 of a repeat whose first request filed the extraction: it is filed.
    const fileError = await client.extractions.file(recorded.id, { leftover: true }).then(
      () => null,
      (err: Error) => (alreadyFiled(err) ? null : err),
    );
    out.push({ ...f, ...(notRun ? { notRun } : {}), extractionId: recorded.id, ...(fileError ? { error: sentenceOf(`The extraction stays unfiled: ${fileError.message}`) } : {}) });
  }
  return out;
}

// The 409 of File with leftover when the extraction is filing or filed (requireUnfiled of the API).
const alreadyFiled = (err: Error) =>
  err instanceof ApiRequestError && err.status === 409 && (err.message === "extraction is already being filed" || err.message === "extraction is already filed");

// The line of the summary about the test files that failed in the test phase of a resolved release, and the packages
// whose test command did not run.
export function testFailuresLine(failures: TestFailure[]): string {
  const items = failures.map((f) => {
    const where = f.notRun ? `the tests of packages/${f.package} did not run` : (f.file ?? `the tests of packages/${f.package}`);
    // The error is a sentence, and the line ends with its own period.
    const error = f.error?.replace(/\.$/, "");
    if (f.extractionId === null) return `${where}: no extraction. ${error}`;
    return `${where}: extraction ${f.extractionId}${error ? `. ${error}` : ", filed"}`;
  });
  const what = failures.some((f) => f.notRun) ? ["failed or did not run", "failed test file and for each package whose tests did not run"] : ["failed", "failed test file"];
  return `Tests ${what[0]} in the test phase, and the supervisor did not stop the release for them. The supervisor filed an extraction for each ${what[1]}, and the runner creates its Linear issue: ${items.join("; ")}.`;
}

// The line of the summary about op_resolve (ADR 0041). moved: the fast-forward to the merge commit exited 0.
export function resolveLine(r: ResolveReport, moved = false): string {
  const files = `the conflict in ${r.files.join(", ")}`;
  const tests = r.tests?.length ? ` Tests: ${r.tests.join("; ")}.` : "";
  const failures = r.testFailures?.length ? ` ${testFailuresLine(r.testFailures)}` : "";
  if (r.status === "resolved") {
    const ff = moved ? ", and the supervisor fast-forwarded the checkout to it" : ". The checkout did not move to it";
    return `A resolver session resolved ${files} in a scratch worktree with the merge commit ${r.sha}${ff}.${tests}${failures}`;
  }
  const what = r.status === "asked-stop" ? "The user stopped the resolver session of" : "The resolver session did not resolve";
  return `${what} ${files}: ${r.reason} HEAD and the work tree did not move, and nothing was pushed. The scratch worktree is removed.${tests} A person merges origin/main into main, resolves the conflict and pushes main, or starts a new release.`;
}

// The line of the steps of op_resolve that rejected after the resolver session committed sha (ADR 0041).
export function resolveErrorLine({ sha, reason, started }: ResolveError): string {
  if (!started) {
    return `op_resolve failed after the resolver session committed ${sha}, before the fast-forward: ${sentenceOf(reason)} No step ran, so the checkout did not move.`;
  }
  return `op_resolve failed after the resolver session committed ${sha}: ${sentenceOf(reason)} The supervisor does not know which steps from the fast-forward on ran: read the output on the watch, and check HEAD and origin/main.`;
}

// Milliseconds as minutes, with at most one decimal.
export const minutesOf = (ms: number) => Math.round(ms / 6_000) / 10;

// The end of the output of a failed command of the test phase, for a reason or an extraction.
export const failureTail = (output: string, mask: (text: string) => string) => mask(tail(output.trim(), TEST_FAILURE_TAIL)) || "no output";
