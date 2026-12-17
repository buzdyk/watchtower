// Load on the host stops no flaky test: it makes the host slow for each run and stack on it. The rule protects the host,
// not one repo, so each run with Bash gets it from the runner package, also with a bundle that does not have it.
export const LOAD_LINES = [
  "Do not prove or reproduce a flaky test by load: no loops of a test suite, no runs of it in parallel, no stress-ng or other load tools. Load on the host makes it slow for all runs and stacks on it.",
  "Run a test once and read its output. A flaky test goes to the user as a question or an extraction, with the output of the failed run.",
  "Start a long check once and wait for its exit. Do not poll its log in a loop.",
];

// The reruns of a run that changes code and runs its tests: a dev, a handoff, a merge or an answer run (WT-1101). A
// whole suite runs two times, before and after the fixes. Between them, only the failing test files run. A check run
// changes no code, so it gets only LOAD_LINES.
const FAILING_FILES = "rerun only the failing test files (`vitest run <file> …`, or `-t <name>` for one test), until they pass";
const NO_SUITE_LOOP = "no `for` or `while` loop, no script that runs the suite again, and no rerun of the same suite with no change of code between";
export const SUITE_LINES = [
  "For the first check of a change, run the tests of each changed package once. AGENTS.md of the repo names the command.",
  `When tests fail, ${FAILING_FILES}. Do not run the whole suite again to check a fix.`,
  "For the last check, run the tests of each changed package once more, after the fixes.",
  `Do not run a whole suite in a loop, for any reason: ${NO_SUITE_LOOP}.`,
];

// The system prompt goes only to the main agent: a subagent that runs tests gets the rules from it.
export function subagentLoadLine(pr: number): string {
  return [
    "Tell each subagent that runs tests: do not prove or reproduce a flaky test by load (no loops of a test suite, no runs of it in parallel, no stress-ng or other load tools).",
    `Run the tests of each changed package once, then ${FAILING_FILES}, then run the tests of each changed package once more.`,
    `Do not run a whole suite in a loop, for any reason (${NO_SUITE_LOOP}).`,
    `Run a test once, and for a flaky test stop with \`QUESTIONS — PR #${pr} <step>\` and put the output of the failed run in its report.`,
  ].join(" ");
}
