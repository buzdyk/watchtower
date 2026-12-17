# 0027. A check run writes to one test PR through the runner

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner, and each runner starts the check runs of its team. The test PR exists only in the `WT` repo: only the runner of the `WT` team writes to it, and a check run of a project gets no test tools.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves `release_check_writes` and `merge_hold_paths` to the runner settings of the team in the store.

Status: superseded by [0043](0043-watch-tower-has-no-release-checks.md)
Date: 2026-11-07

## Context

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) makes a check run
read-only. A check that needs a write, such as a handoff run, a review thread or a reply round on a
PR, ends `needs-user` and becomes an ask. Many checks of the runner and of the review flow need such
a write.

A write to the live stack is acceptable when it goes only to one test PR and its watch. The test PR
never merges, but a person can close it or mark its watch done. A setting that names the PR by its
number then names a dead PR.

## Decision

The test PR is the open PR of the branch `watchtower/release-checks` in `WATCHTOWER_REPO`
(`RELEASE_TEST_BRANCH` in `packages/contract/src/settings.ts`). The runner owns the branch.

The runner settings of the team in the store
([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) have the switch
`release_check_writes`. When it is on, a check run also has four `watchtower` tools, the test tools.
When it is off, a check run has the tools of ADR 0024 only.

At each turn of a check run with `release_check_writes` on, the runner finds the test PR. When the
branch has no open PR, the runner opens it, in these steps:

1. When the open watch of the open Linear issue of the team with the title "Release checks: the
   test PR" has an active run, the step fails and names the run. The push would replace the branch
   that the run works on.
2. It makes one commit on `origin/<base>` that adds the marker file `.watchtower/release-checks.md`.
   The commit uses a temporary index, so no file and no branch of the primary checkout changes.
3. It pushes the commit to the branch with force. No PR of the branch is open, so the push replaces
   the branch of an old test PR.
4. It opens a draft PR of the branch into the base.

Then, with a PR that it found or a PR that it opened, the runner checks the watch of the test PR.
When no open watch with an issue has the PR, it takes the open Linear issue of the team with the
title "Release checks: the test PR" from the store, or makes a new one in "In Review". The open
watch of the issue takes the PR (`POST /watches/:id/pr` with `testPr: true`). When the issue has no
open watch, the runner starts one: `POST /watches` with the branch of the test PR and
`stopFirstRun`. The first run of the watch holds the branch, and the api stops it in the same write,
so the watch has no active run. A handoff or an answer run of the watch then works on the test PR.

The flag `testPr` of the watch marks the test watch. The api sets it at `POST /watches` with
`stopFirstRun`, and at `POST /watches/:id/pr` with `testPr: true`. Nothing clears it. The open PRs
of `max_open_prs` and the overlap hold of the dev runs
([ADR 0042](0042-a-dev-run-waits-for-open-work-that-changes-its-paths.md)) leave out a watch with the
flag. The web app shows the watch with the label "Release checks: test PR, keep open", in one line
above the stages, not in Handoff. The run card of the first run, failed with the error
`TEST_WATCH_FIRST_RUN`, shows "Holds the branch", not "failed". The branch of a run does not mark the
watch: a watch that got the test PR after its start has no run on the branch.

The worktree of the issue can hold the branch of an old test PR, with the old marker commit. On
the claim of a handoff, an answer or a merge run, the runner fast-forwards the branch to
`origin/<branch>`, as for each branch. When the branch of the test PR and `origin` diverged, the
runner moves the branch to `origin/<branch>` with `git reset --hard`, logs it, and the run starts.
The local commits of the branch go. The runner owns the branch, so no person has commits on it. On
each other branch, a diverged branch fails the run
([ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
[ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
[ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md)).

The turn then has the test tools with the number of the PR. When a step fails, the turn has no
test tools, and the prompt gives the step and its error: a check that needs a write ends
`needs-user` with them. The runner logs the step and the error.

| Tool | Write |
| --- | --- |
| `test_start_run({ pr, kind })` | A `handoff` or an `answer` run on the test watch, through the route of the Hand off and Answer review buttons. Gives `runId`. |
| `test_post({ pr, body, path?, line? })` | With `path` and `line`: a review thread on that line at the current PR head. The line must be an added or unchanged line in the PR diff, else GitHub refuses the thread. Without them: a PR comment. Gives `url`. |
| `test_send_replies({ roundId })` | The send of a reply round of the test watch, through the route of Send on the watch page. |
| `test_wait({ runId } \| { roundId }, timeoutMin?)` | No write. Returns `{ status, timedOut }` when the run ends or the round leaves `sending`, or after `timeoutMin` (default 60, at most 120). A `waiting` run waits for the user: `test_wait` returns at once, and the check is `needs-user`. |

The test watch is the newest open watch with an issue whose PR is the test PR in the target repo of
the runner. A handoff and an answer run need a watch with an issue.

A gate in each tool refuses a write to any other PR or watch. Nothing is written after a refusal:

- A `pr` that is not the test PR of the turn. The reason names the test PR.
- A test PR that is not the open PR of the branch now: each write reads the open PR of the branch
  again.
- A run or a reply round that is not of the test watch.
- No open watch with an issue has the test PR, or the test PR is not open on GitHub. The check
  then ends `needs-user`.

The api applies the checks of its routes. The start route gives 409 when the test watch has an
active run: `queued`, `running`, `waiting` or `interrupted`. It also gives 409 when the issue of the
test watch has an active run on another watch. A 409 is not a failure of the check: the check is
`needs-user`. The prompt of the check run says this.

The runner also starts runs on the test watch. With `merge_main` of
[ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md), the runner starts merge runs
on the test PR, and the handoff runs that come after them. The runner does not skip the test PR for
these runs. A check that meets such a run gets 409 and records `needs-user`.

One check run is active at a time, as all check runs share the test watch. The claim of the api
skips a queued check run while another check run is `running`, `waiting` or `interrupted`. Two
releases close together each start a check run: the later check run waits in the queue until the
first ends, and the claim gives the other runs in that time. The rule applies to all check runs,
also when `release_check_writes` is off.

A change to `running` of a check run through `PATCH /runs/:id` gets 409 while another check run is
active. The error names the active check run. Each `Run` that the api gives has `waitsForCheck`:
for a queued check run, the active check run, its watch and the release that started it, else
null. The watch page and the watches list show the short SHA of that release, with a link to the
watch of the active check run. So a queue behind a long usage-limit interrupt does not look stuck.

A write to GitHub can fail after GitHub stored it, for example on a timeout or a network error. The
error of `test_post` then says that the post can be on the PR, and that the agent reads the PR
before a retry. When GitHub refuses the post with a 4xx status, the error gives the refusal and
says that nothing is written.

The runner, not the agent, does each write. The runner calls the api with its own token, and posts
to GitHub with its own `gh` token. The agent of the check run keeps the limits of ADR 0024: no
`GH_TOKEN`, no `Bash`, no `Edit`, `Write` or `Agent`. The runner masks the secrets in each input of a
test tool, as in each `watchtower` tool.

When the runner cannot read the target repo, the gate cannot tell the test PR from a PR of another
repo. A check run then has no test tools, and the runner logs one line.

The merge check of [ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) does not
merge a PR whose head branch is `watchtower/release-checks`, also with `auto_merge: rules`, with
`release_check_writes` on or off, and in any repo. It stores a hold whose reason names the branch.
The overseer reads the head branch of a PR before a merge, and does not merge a PR of the branch.

Three files are hold paths of ADR 0021, in the default hold paths. A person who edits the
`merge_hold_paths` of a team
([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) keeps them in the list. A save of
the `WT` settings with `auto_merge: rules` that drops one gets 400. A person merges a change to them:

- `packages/runner/src/test-tools.ts`: the test tools and their gate.
- `packages/runner/src/test-pr.ts`: the find and the open of the test PR, and its issue and its
  watch. It force-pushes the branch and writes to GitHub, Linear and the api with the tokens of the
  runner process.
- `packages/runner/src/pr-url.ts`: the PR number and the repo of a URL, and the test PR match. The
  gate of the test tools and the hold of the merge check use them.

Four files wire the gate into the runner: `packages/runner/src/runner.ts`,
`packages/runner/src/repos.ts`, `packages/runner/src/agent-turn.ts` and
`packages/runner/src/tools.ts`. The first three are not hold paths, as with the publish check of
[ADR 0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md).
`tools.ts` holds the tool lists of the runs, so it is a default hold path of
[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md).

A write that the test tools do not cover is still `needs-user`. The prompt of the check run says
this. A run that a test tool starts goes on after the check run ends. The check result stays as the
agent recorded it.

A handoff or an answer run that `test_start_run` starts is a normal run of the test watch. It
writes to the Linear issue of the test watch as each run does, for example the proof and its
comments. The agent of the check run writes nothing to Linear.

Rejected:

- `GH_TOKEN` or `Bash` in the check run: the agent could then write to each PR and to the live
  stack.
- A merge or a dev run from `test_start_run`: a merge changes the base, and a dev run needs an
  issue in Todo.
- A test PR in another repo than `WATCHTOWER_REPO`: the runner reads only the origin of the target
  repo.
- The branch of the runs as the mark of the test watch: a watch that got the test PR after its
  start has no run on the branch.
- A match on the PR URL as the mark of the test watch: the URL changes when the runner opens a new
  test PR, and the web app does not know the current test PR.
- A run status for the first run of the test watch: a new status changes each reader of the run
  status.
- A PR number in the settings: a person sets up the PR and its watch by hand, for each team, and a
  closed PR leaves the setting on a dead PR with no sign of the cause.
- A test PR that opens only at the first write of a test tool: the prompt and the tools could not
  name the PR, and the runner cannot tell which checks need a write.
- A Linear write tool for the agent of the check run: the issue of the test PR is not part of the
  check. The runner makes the issue only to set up the test PR. The runs that the check run starts
  still write to that issue.

## Consequences

- A check of a handoff, an answer run, a review thread or a reply round can pass with no step of the
  user.
- The runner sets up the test PR, its issue and its open watch. When the PR closes, the next check
  run opens a new PR on the same branch.
- The runner never merges a PR of the branch. A person closes an old test PR by hand.
- A check run of a later release starts only after the check run before it ends. The pages show
  which check run it waits for.
- A new write in a check run needs a new tool with the same gate, and a change to this ADR.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
  [0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md).
- Issues: WT-646, WT-631, WT-617, WT-680, WT-926.
