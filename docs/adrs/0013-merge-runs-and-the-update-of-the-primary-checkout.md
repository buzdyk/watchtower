# 0013. Merge runs, and the update of the primary checkout

Status: accepted
Date: 2026-10-26

## Context

The runner makes each worktree off `origin/main`. When `main` moves, the branches of the open
PRs go stale. Step 0 of `/handoff-pr` merges the base, but a handoff run also runs the rest of
the skill.

The primary checkout of the runner (`WATCHTOWER_REPO`) stays on `main`. `make worktree`
fetches `origin`, but nothing moves the checkout. Scoping runs and the runs of a watch without
an issue read it, so they read old code.

[ADR 0007](0007-runner-implementation-sessions-commit-and-push.md) and
[ADR 0009](0009-runner-handoff-sessions.md) say which runs push, and through which tools. A
run of the runner gets no token.

The api of a compose stack runs `tsx watch` on a bind mount. New files restart it. The runner
has no recovery of the runs that a restart stops (WT-32).

## Decision

A run has the kind `merge`. It merges `origin/main` into the branch of the open PR of the issue.

- The user starts it from the watch page ("Merge main"), or with `cli run <key> --kind merge`.
  The watch needs an issue, and the branch of the issue needs an open PR. Else the run fails.
- The runner also queues it, once each 60 seconds, for each watch that is not done, has an
  issue and an open PR, and has no active run, when `origin/<branch>` is behind `origin/main`.
  Each move of `main` counts, not only a conflict that GitHub shows.
- The run keeps the commit of `origin/main` that it merges. The runner queues one merge run for
  each watch and each commit of `origin/main`, also when that run failed. A run that the runner
  queues gets its commit when the runner queues it, so a run that fails before its agent starts
  also keeps its commit. The PR then gets its next merge run when `main` moves again, or when
  the user starts one.
- The runner queues no merge run while 2 merge runs are active.
- The run runs in the worktree of the issue, on the branch of the PR.
- The runner fetches `origin` in the worktree before the agent starts. The agent has no token.
- The agent has `Read`, `Glob`, `Grep`, `Edit`, `Write` and `Bash`, the `watchtower` tools,
  and `push_branch` of the handoff tools. It has no `update_pr`, no proof tools, no `Agent`,
  no `Skill`, no `open_pr` and no `hand_back`.
- The push gate of ADR 0007 and ADR 0009 applies. `push_branch` pushes HEAD to the PR branch
  with no force. The issue keeps its status. Nothing merges, closes or opens a PR, and the PR
  body stays as it is.
- The agent asks the user with `ask_question` when a conflict needs a decision.

The runner fast-forwards the primary checkout to `origin/<base>`:

- at most once each 60 seconds, and before a run that starts in the checkout;
- only with `git merge --ff-only`. It never merges, resets or stashes;
- not when the checkout is on another branch, has changes to tracked files, has commits that
  `origin/<base>` does not have, or has a compose stack that runs;
- not while a turn runs in the checkout. A turn in the checkout waits for an update that runs.

An update moves only files. It does not restart the runner or a compose stack. A restart stays
manual until the runner recovers the runs that a restart stops (WT-32).

Rejected:

- A handoff run with a merge prompt: a handoff run runs the whole skill.
- A merge by the runner with no agent: a conflict needs judgement.
- `git pull` in the checkout: it can make a merge commit on `main`.
- A restart of the runner after an update: it fails each run in a turn.

## Consequences

- A stale branch gets a merge run with no user action, and no handoff.
- A merge run can push conflict fixes that nobody reviewed, with no user action. The review of
  the PR covers them.
- A checkout with local changes, or with a stack up, stays old. The runner log says why, once
  for each reason.
- New runner code in the checkout takes effect only after a manual restart.
- When `main` moves, each open PR of a watch whose branch is behind `main` gets a merge run,
  whatever moved `main`.
  WT-121 keeps only the stacked PRs (a change of the base to `main` after the base PR merges)
  and the new numbers of the migrations.
- A change to what a merge run can push or write needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-sessions-commit-and-push.md),
  [0009](0009-runner-handoff-sessions.md), [0011](0011-chats-run-in-the-primary-checkout.md).
- Issues: WT-113, WT-228, WT-121, WT-32.
