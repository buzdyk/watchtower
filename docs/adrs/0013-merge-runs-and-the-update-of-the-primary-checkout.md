# 0013. Merge runs, and the update of the primary checkout

[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) changes the rule that a restart of the runner stays manual: the web app restarts the runner with `make runner`, through a supervisor.

[ADR 0019](0019-chats-are-read-only.md) takes `GH_TOKEN` from a chat. Only a handoff run and an answer run
([ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md)) get it.

[ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md) adds a rule to the queue of a merge run: the runner queues none in a watch whose newest reply round is in `draft`, `sending` or `failed`.

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) changes the claim for the branch `watchtower/release-checks`: when the branch diverged from `origin`, the runner moves it to `origin/<branch>`, and the run does not fail.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner, with one primary checkout. "The runner" is the runner of the team of the watch or the chat.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves `merge_main` to the runner settings of the team in the store.

Status: accepted
Date: 2026-10-26

## Context

The runner makes each worktree off `origin/main`. When `main` moves, the branches of the open
PRs go stale. Step 0 of `/handoff-pr` merges the base, but a handoff run also runs the rest of
the skill.

The primary checkout of the runner (`WATCHTOWER_REPO`) stays on `main`. `make worktree`
fetches `origin`, but nothing moves the checkout. Scoping runs and the runs of a watch without
an issue read it, so they read old code.

[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) and
[ADR 0009](0009-runner-handoff-runs.md) say which runs push, and through which tools. A
scoping, dev or merge run gets no token. [ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md)
gives `GH_TOKEN` to the session of a handoff run and of a chat.

The api of a compose stack runs `tsx watch` on a bind mount. New files restart it. The runner
has no recovery of the runs that a restart stops (WT-32).

## Decision

A run has the kind `merge`. It merges `origin/main` into the branch of the PR of the watch.

- The user starts it from the watch page ("Merge main"), or with `cli run <key> --kind merge`.
  The watch needs an issue, and the branch of the issue needs an open PR. The open PR must be
  the PR of the watch. A watch with no PR takes the open PR of the branch. The base of the PR
  must be `main`. Else the run fails before the fetch and the agent. When the run resumes, the
  runner checks the base again.
- The runner also queues it once each minute, at most 2 at a time, and at most one run for each
  commit of `origin/main`, as `merge_main` says. The PR of the watch must be the open PR of the
  branch, with the base `main`, and behind `origin/main`. The watch must have no active run.
- `merge_main` in the runner settings of the team in the store
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) sets when the runner
  queues a merge run. `never`: the runner queues none. `conflicts`: only when `git merge-tree`
  finds conflicts in a merge of `origin/main` into the branch. `always`: on each commit of
  `origin/main`. The default is `conflicts`. The runner reads the settings of its team from the
  api, and a change applies to the next decision with no restart. A merge run that the user
  starts runs in each mode.
- A stacked PR has the branch of another PR as its base. A merge of `main` into it adds the
  commits of `main` to its diff. The runner queues no merge run for it, and a merge run that
  the user starts fails.
- The merged-PR check retargets a stacked PR to `main` when the code of its base PR is on
  `main` (WT-555). The code is on `main` when each lower base PR merged at or after the time the
  PR above it merged into its branch, and the lowest base PR merged into `main`. The runner
  does not retarget the PR while its base branch has an open PR: that PR can add commits that
  the stacked PR builds on. Then the PR gets merge runs as the other PRs do. For a PR in another
  repo than the target repo by its current name, such as the repo of Watch Tower
  when the runner targets a product repo, the base of the retarget is the default branch of that
  repo, and the walk of the chain reads that repo (WT-662). Such a PR gets no merge run: the
  runner reads the open PR of the branch only in the target repo, and queues a merge run only on a
  PR whose base is `WATCHTOWER_PR_BASE`. The runner matches the open PR to the PR of the watch by
  the current name of the repo on GitHub and the number (WT-693). It gets that name from the same
  read of the repo as the merge check, which keeps the name for one hour. When the name is not the
  repo of the open PR, the runner reads GitHub again: the repo can have moved again (WT-691).
- A branch can have more than one PR: a new PR can open from it after its first PR merged.
  The merged PR that carries the code of a PR above it is the first PR of the branch that
  merged at or after that PR. A PR from a fork does not count.
- The merge of a stacked PR ends its watch only when each base PR of its chain merged at or
  after the time the PR above it merged into its branch, and the lowest base PR merged into
  `main`. The watch gets the merge time of the PR that merged into `main`.
- The run runs in the worktree of the issue, on the branch of the PR.
- The runner fetches `origin` in the worktree before each turn: before the first turn, and before
  each resume (WT-587). The agent has no token. A fetch before a resume runs in the queue of the
  fetches. When it fails, the turn starts on the refs that it has, and the runner logs the error.
- On the claim of a merge run, after the fetch, the runner fast-forwards the branch to
  `origin/<branch>`, as for an answer run
  ([ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md)). A branch that is only
  ahead of `origin` keeps its commits. When the two diverged, the run fails and no agent starts
  (WT-833), apart from the branch of the test PR ([ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)). Without this step, a merge on an old `HEAD` gives a push that is not a fast-forward.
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
  During a turn, the runner only fetches and counts, and the turn does not wait for this check.
  The check gives current when the checkout is on `<base>` at `origin/<base>`, with no changes
  to tracked files. Else it gives a skip. The reason of the skip is the blocker of an update,
  such as another branch or changes to tracked files, with the turn in brackets. When no blocker
  stops an update, the reason is the turn.

Each update reads the local blockers first, with no fetch: the branch, changes to tracked files,
then a compose stack that runs. These reads do not wait in the queue of the fetches. When one of
them stops the fast-forward, the update returns at once, and a run that starts in the checkout
does not wait for GitHub. A read that fails, such as a `docker compose ls` that times out, is also
a blocker, and its error is the reason. The fetch of `origin/<base>` and the count then run in the
background, in the queue of the fetches, and the skip reports after them. The background never
fast-forwards. After the fetch, the skip reads the branch and the changes to tracked files again,
and their blocker is the reason. With no such blocker, a checkout at `origin/<base>` is current,
except after a read that failed: then the skip stays. While the background skip runs, an update
starts no fast-forward. The next update after the skip reads the checkout again. When no local
blocker stops the fast-forward, the update fetches `origin/<base>` first and then reads the
checkout. A fetch moves only refs. A skip says how many commits of `origin/<base>` the checkout
does not have, as of this fetch. After a failed fetch, the skip has no count, and its reason gives
the error of the fetch.

An update moves only files. It does not restart the runner or a compose stack. A restart stays
manual until the runner recovers the runs that a restart stops (WT-32).

Rejected:

- A handoff run with a merge prompt: a handoff run runs the whole skill.
- A merge by the runner with no agent: a conflict needs judgement.
- `git pull` in the checkout: it can make a merge commit on `main`.
- A restart of the runner after an update: it fails each run in a turn.

## Consequences

- With `merge_main: conflicts`, a branch whose PR has the base `main` gets a merge run with no
  user action, and no handoff, when the merge has conflicts. A branch that is only behind stays
  behind until the user starts a merge run or a handoff run merges the base. A stacked PR stays
  stale until its retarget (WT-555).
- A merge run can push conflict fixes that nobody reviewed. The review of the PR covers them.
- A merge that starts after a resume of a merge run merges `origin/main` as the fetch before the
  resume finds it. A merge that was in progress at the resume keeps its base, so the branch can
  stay behind the new base, as the first item says. The `baseSha` of the run stays the sha of the
  first turn.
- A checkout with local changes, or with a stack up, stays old. The runner log says why, once
  for each reason. The web app shows the reason and how far the checkout is behind.
- New runner code in the checkout takes effect only after a manual restart.
- A change to what a merge run can push or write needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0011](0011-chats-run-in-the-primary-checkout.md),
  [0018](0018-dev-runs-are-ordered-by-blocked-by-hold-or-stack.md).
- Issues: WT-113, WT-228, WT-234, WT-120, WT-121, WT-555, WT-32, WT-443.
