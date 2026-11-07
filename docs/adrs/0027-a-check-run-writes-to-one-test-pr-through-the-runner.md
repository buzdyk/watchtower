# 0027. A check run writes to one test PR through the runner

Status: accepted
Date: 2026-11-07

## Context

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) makes a check run
read-only. A check that needs a write, such as a handoff run, a review thread or a reply round on a
PR, ends `needs-user` and becomes an ask. Many checks of the runner and of the review flow need such
a write.

A write to the live stack is acceptable when it goes only to one test PR and its watch. The user
sets up this PR and this watch for the checks.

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
| `test_post({ pr, body, path?, line? })` | With `path` and `line`: a review thread on that line at the current PR head. The line must be an added or unchanged line in the PR diff, else GitHub refuses the thread. Without them: a PR comment. Gives `url`. |
| `test_send_replies({ roundId })` | The send of a reply round of the test watch, through the route of Send on the watch page. |
| `test_wait({ runId } \| { roundId }, timeoutMin?)` | No write. Returns `{ status, timedOut }` when the run ends or the round leaves `sending`, or after `timeoutMin` (default 60, at most 120). A `waiting` run waits for the user: `test_wait` returns at once, and the check is `needs-user`. |

The test watch is the newest open watch with an issue whose PR is the test PR in the target repo of
the runner. A handoff and an answer run need a watch with an issue.

A gate in each tool refuses a write to any other PR or watch. Nothing is written after a refusal:

- A `pr` that is not `release_test_pr`. The reason names the test PR.
- A run or a reply round that is not of the test watch.
- No open watch with an issue has the test PR, or the test PR is not open on GitHub. The check
  then ends `needs-user`.

The api applies the checks of its routes. The start route gives 409 when the test watch has an
active run: `queued`, `running`, `waiting` or `interrupted`. It also gives 409 when the issue of the
test watch has an active run on another watch. The runner also starts runs on the test watch, for
example a merge run. A 409 is not a failure of the check: the check is `needs-user`. The prompt of
the check run says this.

A write to GitHub can fail after GitHub stored it, for example on a timeout. The error of
`test_post` then says that the post can be on the PR, and that the agent reads the PR before a
retry.

The runner, not the agent, does each write. The runner calls the api with its own token, and posts
to GitHub with its own `gh` token. The agent of the check run keeps the limits of ADR 0024: no
`GH_TOKEN`, no `Bash`, no `Edit`, `Write` or `Agent`. The runner masks the secrets in each input of a
test tool, as in each `watchtower` tool.

When the runner cannot read the target repo, the gate cannot tell the test PR from a PR of another
repo. A check run then has no test tools, and the runner logs one line.

The merge check of [ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) does not
merge the test PR, also with `auto_merge: rules`. It stores a hold whose reason names the test PR.
Without the target repo, it holds each PR with the number of the test PR.

The file of the test tools, `packages/runner/src/test-tools.ts`, is a hold path of ADR 0021, in the
default list and in `merge_hold_paths` of `watchtower.yaml`. It holds the gate of the test tools and
the test PR match of the merge check. The gate and the match read the PR number and the repo of a
URL with `prOf` of `packages/runner/src/answer-tools.ts`, so that file is also a hold path. A
person merges a change to these files.

A write that the test tools do not cover is still `needs-user`. The prompt of the check run says
this. A run that a test tool starts goes on after the check run ends. The check result stays as the
agent recorded it.

A handoff or an answer run that `test_start_run` starts is a normal run of the test watch. It
writes to the Linear issue of the test watch as each run does, for example the proof and its
comments. The check run itself writes nothing to Linear.

Rejected:

- `GH_TOKEN` or `Bash` in the check run: the agent could then write to each PR and to the live
  stack.
- Merge and dev runs on the test PR: a merge changes the base, and a dev run needs an issue in Todo.
- A test PR in another repo than `WATCHTOWER_REPO`: the runner reads only the origin of the target
  repo.
- A write to Linear by the check run: the issue of the test PR is not part of the check. The runs
  that the check run starts still write to that issue.

## Consequences

- A check of a handoff, an answer run, a review thread or a reply round can pass with no step of the
  user.
- The user sets up the test PR and its open watch with an issue. When the PR closes or the watch
  is done, each check that needs a write becomes an ask again.
- The runner never merges the test PR.
- A new write in a check run needs a new tool with the same gate, and a change to this ADR.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md).
- Issues: WT-646, WT-631, WT-617.
