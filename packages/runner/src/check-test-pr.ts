// The lines of the system prompt of a check run about its test PR (ADR 0027).

// The lines of a check run with the test tools of the test PR with this number (ADR 0027).
export function testPrLines(pr: number): string[] {
  return [
    `You also have the test tools of the test PR #${pr}: test_start_run, test_post, test_send_replies and test_wait. A write goes only to the test PR #${pr} and its watch. The runner does each write with its own token.`,
    "Each test tool names its target, and refuses another PR, or a run or a round of another watch. Nothing is written then.",
    "A check that needs a write that the test tools do not cover is still needs-user. When a test tool refuses because no open watch with an issue has the test PR, or the test PR is not open, record needs-user with the reason.",
    "A run that test_start_run starts goes on after this run ends. Wait for it with test_wait before you record the result. When test_wait gives status waiting, the run waits for the user: record needs-user.",
    "test_start_run gives 409 when another run is active on the test watch or its issue, for example a merge run that the runner started. The check did not fail: record needs-user with the reason, not failed.",
  ];
}

// The lines of a check run whose test PR the runner could not find or open (ADR 0027): the failed step and its error.
export function testPrErrorLines(error: string): string[] {
  return [
    `The runner could not find or open the test PR of the release checks, so you have no test tools: ${error}`,
    "Record needs-user for each check that needs a write, with this step and this error in the result.",
  ];
}
