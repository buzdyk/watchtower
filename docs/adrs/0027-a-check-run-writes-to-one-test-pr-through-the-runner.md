# 0027. A check run writes to one test PR through the runner

Status: accepted
Date: 2026-11-07

## Context

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) makes a check run
read-only. A check that needs a write, such as a handoff run, a review thread or a reply round on a
PR, ends `needs-user` and becomes an ask. Many checks of the runner and of the review flow need such
a write.

## Decision

`watchtower.yaml` names one test PR:

```yaml
release_test_pr: 123   # a PR number in WATCHTOWER_REPO
```

When it is set, a check run also has four `watchtower` tools, the test tools. When it is not set,
a check run has the tools of ADR 0024 only.

| Tool | Write |
| --- | --- |
| `test_start_run({ pr, kind })` | A `handoff` or an `answer` run on the test watch, through the route of the Hand off and Answer review buttons. Gives `runId`. |
| `test_post({ pr, body, path?, line? })` | With `path` and `line`: a review thread on that line at the current PR head. Without them: a PR comment. Gives `url`. |
| `test_send_replies({ roundId })` | The send of a reply round of the test watch, through the route of Send on the watch page. |
| `test_wait({ runId } \| { roundId }, timeoutMin?)` | No write. Returns `{ status, timedOut }` when the run ends or the round leaves `sending`, or after `timeoutMin` (default 60, at most 120). |

The test watch is the newest open watch whose PR is the test PR in the target repo of the runner.

A gate in each tool refuses a write to any other PR or watch. Nothing is written after a refusal:

- A `pr` that is not `release_test_pr`. The reason names the test PR.
- A run or a reply round that is not of the test watch.
- No open watch has the test PR, or the test PR is not open on GitHub. The check then ends
  `needs-user`.

The api applies the checks of its routes. A second run on the test watch while a run is queued,
running or waiting gets the 409 of the start route.

The runner, not the agent, does each write. The runner calls the api with its own token, and posts
to GitHub with its own `gh` token. The agent of the check run keeps the limits of ADR 0024: no
`GH_TOKEN`, no `Bash`, no `Edit`, `Write` or `Agent`. The runner masks the secrets in each input of a
test tool, as in each `watchtower` tool.

When the runner cannot read the target repo, the gate cannot tell the test PR from a PR of another
repo. A check run then has no test tools, and the runner logs one line.

A write that the test tools do not cover is still `needs-user`. The prompt of the check run says
this. A run that a test tool starts goes on after the check run ends. The check result stays as the
agent recorded it.

Rejected:

- `GH_TOKEN` or `Bash` in the check run: the agent could then write to each PR and to the live
  stack.
- Merge and dev runs on the test PR: a merge changes the base, and a dev run needs an issue in Todo.
- A test PR in another repo than `WATCHTOWER_REPO`: the runner reads only the origin of the target
  repo.
- A write to Linear for a check: the issue of the test PR is not part of the check.

## Consequences

- A check of a handoff, an answer run, a review thread or a reply round can pass with no step of the
  user.
- The user sets up the test PR and its open watch. When the PR closes or the watch is done, each
  check that needs a write becomes an ask again.
- A new write in a check run needs a new tool with the same gate, and a change to this ADR.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md).
- Issues: WT-646, WT-631, WT-617.
