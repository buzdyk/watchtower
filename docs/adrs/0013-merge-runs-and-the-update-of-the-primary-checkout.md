# 0013. Merge runs, and the update of the primary checkout

[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) lets the web app restart the runner.
[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner and primary checkout.

Status: accepted
Date: 2026-10-26

## Context

The runner makes each worktree off `origin/main`. When `main` moves, the branches of the open
PRs become old. A handoff run merges the base, but it also runs the rest of the skill.

The primary checkout of the runner (`WATCHTOWER_REPO`) stays on `main`, and nothing moves it.
Scoping runs, chats and the runs of a watch with no issue read it, so they read old code.

## Decision

A run of the kind `merge` merges the base into the branch of the PR of the watch, and pushes
it. It runs in the worktree of the issue, on the branch of that PR. It works only on the PR of
the watch, when that PR is the open PR of the branch in the target repo and its base is
`main`. A stacked PR gets no merge run until the runner retargets it to `main`.

The user can start a merge run. The runner also queues one on an open PR that is behind its
base, as the team setting `merge_main` says: `never`, `conflicts` (only when the merge has
conflicts, the default) or `always`. The setting is in the runner settings of the team in the
store ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)).

The agent of a merge run gets no GitHub token, so the runner fetches `origin` before each
turn. Of the PR tools, the agent gets only `push_branch`, which pushes with no force. The push
gate of [ADR 0007](0007-runner-implementation-runs-commit-and-push.md) and
[ADR 0009](0009-runner-handoff-runs.md) applies. A merge run does not change the status of the
issue, and it does not open, merge, close or edit a PR. The agent asks the user when a
conflict needs a decision.

The runner fast-forwards the primary checkout to `origin/<base>` only with
`git merge --ff-only`. It never merges, resets or stashes there. It does not update a checkout
that has local changes, local commits, another branch, a compose stack that runs, or a turn
that runs. It reports the result of each update once a minute at most, with the reason when it
skips an update. An update moves only files: it does not restart the runner or a stack.

Rejected:

- A handoff run with a merge prompt: a handoff run runs the whole skill.
- A merge by the runner with no agent: a conflict needs judgement.
- `git pull` in the checkout: it can make a merge commit on `main`.
- A restart of the runner after an update: it stops each turn that runs.

## Consequences

- With `merge_main: conflicts`, a PR with conflicts gets a merge run with no user action. A
  branch that is only behind stays behind until a user starts a merge run or a handoff run
  merges the base.
- A merge run can push conflict fixes that nobody reviewed. The review of the PR covers them.
- A checkout with local changes or a stack that runs stays old. The web app shows the reason
  and how far the checkout is behind.
- New runner code in the checkout takes effect only after a restart.
- A change to what a merge run can push or write needs a new ADR.

## Related

- [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0011](0011-chats-run-in-the-primary-checkout.md),
  [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
  [0036](0036-the-store-holds-the-runner-settings-of-each-team.md).
