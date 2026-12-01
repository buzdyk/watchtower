# 0035. Pull and release merge origin/main into local commits and push main

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own releases. A release of a project records the SHA of `origin/main` and does not merge, push or install. This ADR applies to the pull and the release of `WT`.

[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) changes the item "The ops agent resolves no conflict", the abort and the rejected option of an ops agent that resolves conflicts. Before the merge step, the supervisor checks the merge with `git merge-tree --write-tree`. A release with a conflict calls `op_resolve`, and the checkout moves only by a fast-forward. A failed `git merge --abort` gets `git update-index --refresh` before it and `git reset --merge` after it.

Status: accepted
Date: 2026-11-13

## Context

`pull` ([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)) and
`release` ([ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)) use
`git merge --ff-only origin/main`. `op_execute` refused a checkout on `main` with commits that
`origin/main` does not have. A person then merged `origin/main` and pushed `main` by hand, as on
2026-11-10. The release record lists the PRs on the second parent of such a merge, and the commits
with no PR of the main line.

The api and the web app of the stack watch the files of the checkout. On the virtiofs mount of a
Mac host, git cannot unlink a file that such a process has open, and the merge fails with "unable
to unlink". A failed merge can leave changes to tracked files, and the next `pull` or `release`
then refuses.

## Decision

The steps of `pull` and `release` come from the checkout after `git fetch origin main`. `ahead` is
the count of the commits of `main` that `origin/main` does not have.

| Checkout | Steps |
| -- | -- |
| `ahead` 0 | `git fetch origin main && git merge --ff-only origin/main && make install` |
| `ahead` more than 0 | `git fetch origin main && git merge --no-edit origin/main && git push origin main && make install` |

A release then runs its follow-up, as in ADR 0023. No input of the agent goes into a step.

- The merge has a timeout of 60 s, and the push 120 s.
- The push runs with `GIT_TERMINAL_PROMPT=0` and the git credentials of the checkout. The
  supervisor gets no new token.
- The merge commit takes the git identity of the checkout.
- With `behind` 0, the merge is a no-op and makes no merge commit. The push sends the local commits.
- When the merge step times out, the first step of the cleanup is the removal of the index lock
  that the git of the merge step left
  ([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)): the lock
  did not exist before the merge step, the git of the merge step got the SIGKILL of the timeout,
  and no git process of this container runs in the checkout.
  The removal runs whether HEAD moved or not. Then `git merge --abort`, the removal of the files
  and the restore run, as the items below say. They fail while the lock exists. Each other lock
  stays, and the cleanup runs all the same.
- When the merge fails or times out and a merge is in progress (`MERGE_HEAD`), the supervisor reads
  the files with a conflict, then runs `git merge --abort`. HEAD and the work tree go back to where
  they were. The run fails at the merge step, and the summary lists the files. Nothing is pushed.
  The supervisor aborts only a merge that the run started: `MERGE_HEAD` did not exist before the
  merge step.
- When git cannot read `MERGE_HEAD` before the merge step, the merge does not run, and no abort
  runs. The run fails at the merge step, and the output has the read.
- Before the merge step, the supervisor reads the paths that `origin/main` adds
  (`git diff --name-only -z --no-renames --diff-filter=A HEAD origin/main`), and the ones of them
  that exist in the work tree. When the merge step fails, with `--ff-only` or `--no-edit`, and HEAD
  did not move, the supervisor removes each added path that is untracked and did not exist before
  the merge step. It also removes each directory of such a path that did not exist before and is
  empty after the removal. The removal runs after the failed merge, and after `git merge --abort`
  when one runs. A failed merge can write the new files of `origin/main` and then stop, for example
  on "unable to unlink". The summary and `removedFiles` of the result name the removed paths. When HEAD moved, or git cannot read HEAD,
  nothing is removed: the files can be in HEAD. When git cannot read the added paths, the merge
  runs, and nothing is removed. With `--no-renames`, the new path of a renamed file is an added path
  too. When git cannot read which paths are untracked, nothing is removed, and the summary and
  `keptFiles` name each new path that stays. A path that cannot be removed stays, the output has the
  error, and the summary and `keptFiles` name it: the next `pull` or `release` fails on it until a
  person removes it. The merge does not run again.
- Before the merge step, the supervisor also reads the paths that the merge changes
  (`git diff --name-only -z --no-renames HEAD origin/main`) and the changed tracked files. When the
  merge step fails, HEAD did not move, and no merge is in progress, the supervisor restores each of
  these paths that is changed now and was not changed before the merge step:
  `git --literal-pathspecs restore --source=HEAD --staged --worktree -- <paths>`. A restore that
  leaves changes runs again after 1 s, up to 3 tries in all. The summary and `restoredFiles` name
  the restored files. Files that keep changes go in `changesLeft`, and the summary gives the
  command for a person: the next `pull` or `release` refuses until a person restores them. This
  restore puts back only what the failed merge of the run changed. It is not a reset: HEAD does not
  move, and no change from before the merge step goes.
- When git refuses the merge because a local change or an untracked file is in the way ("would be
  overwritten by merge"), git changed no file. Then no removal and no restore runs: each change is
  of a person. `op_execute` gives `mergeRefused: true`. The summary says that git changed no file,
  and that a person commits, stashes or removes the change or the file before a new run.
- The supervisor pauses `watchtower-api` and `watchtower-web` (`docker compose pause`) for the merge
  step and the cleanup after it, then unpauses them. The reads of the paths come after the pause,
  just before the merge. A service that does not run gets no pause. A service that is paused
  already gets no pause, and gets the unpause after the merge. A failed pause goes in the output,
  and the merge runs all the same. A pause that failed or timed out can have paused the service, so
  that service gets the unpause too. An unpause that says "is not paused" passes: the service runs.
  Each `docker compose pause` and `unpause` has a timeout of 3 s, and then 2 s to exit after its
  SIGTERM. The `docker compose ps` before the pause has a timeout of 10 s: a cold Docker Desktop can
  take more than 3 s, and the ps runs before the first pause, so it is not in the 25 s. The
  services pause at the same time, and unpause at the same time. An unpause that fails
  runs again after 1 s, up to 3 tries in all, so an unpause lasts at most 17 s. When the merge or
  the cleanup still runs 8 s after the pause, the supervisor unpauses the services, and the summary
  says so. So a service stays paused at most 25 s (`PAUSE_MAX_MS`). After an unpause that fails, the
  supervisor reads the state of the service again with `docker compose ps`: a pause can fail
  because the container exited or was removed, and then the service is not paused. Only a service
  that `docker compose ps` gives as paused, or each service when the read fails, stays paused.
  `stillPaused` and the summary name a service that stays paused, and give the unpause command
  with the project of the checkout. The stderr of the supervisor has the same command.
- The ops agent resolves no conflict. A person merges, resolves the conflict and pushes `main`.
- When the push is rejected, the run fails at the push step. The merge commit stays, and nothing
  resets it. The next `pull` or `release` merges `origin/main` again, and pushes again.
- When the push times out, the run fails at the push step, and `origin/main` can have the local
  commits. Nothing is reset. The next `pull` or `release` fetches `origin/main` and pushes what it
  does not have.
- A pull that fails at the push names the follow-up of the merged files, as after a failed
  `make install`.
- `op_execute` still refuses a checkout on another branch, a checkout with changes to tracked
  files, and a fetch that fails. It also refuses a checkout with a merge in progress, for example
  the merge of a person with its conflicts resolved, and a checkout with an index lock, stale or
  of a git that runs
  ([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)).

The update of the primary checkout by the runner
([ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)) does not change: it still
skips a base with commits that `origin/<base>` does not have.

Rejected:

- A rebase of the local commits onto `origin/main`: it rewrites commits, and the push then needs a
  force.
- An ops agent that resolves conflicts: it needs tools that edit files, and ADR 0017 gives it none.
- A reset of the merge commit after a failed push: ADR 0017 forbids a reset, and the next run
  pushes the same commit.
- A stop and start of the services, or a retry of the merge, instead of the pause: a start takes
  longer, and a retry can meet the same open file.

## Consequences

- A release with local commits on `main` makes a merge commit that is not a PR merge. The release
  record lists the PRs of its second parent and the commits with no PR (ADR 0023).
- A release that fails at the fetch, the merge or the push with local commits leaves HEAD with
  commits that `origin/main` does not have. Its record lists the main line to the end of the
  range: `git merge-base HEAD origin/main`, the newest commit that both HEAD and `origin/main`
  have. So GitHub has a page for each commit, and the list has no commit of `origin/main` that the
  release did not merge into HEAD. The `sha` of the record stays the sha of HEAD. When
  `origin/main` has HEAD, the end is HEAD. After a failed push that follows a merge, the end is
  `origin/main`. After a failed fetch, an aborted merge or a release with no `op_execute`, the end
  is the old base of the local commits. A release with no local commits lists the main line to
  HEAD, also when it failed before `op_execute` after `op_check` fetched `origin/main`.
- `main` on `origin` gets merge commits and direct commits from the checkout of the supervisor.
  When branch protection on `main` rejects the push, the run fails at the push step.
- The note of `op_execute` names the steps that run. A later turn finds the note of either command.
- The Ops page and the api calls of the runner wait during the merge step and its cleanup, at most
  25 s (`PAUSE_MAX_MS`): 8 s before the timer starts the unpause, and 17 s for the tries of the
  unpause. This is less than the timeout of an api call (30 s) and the lease of the runner (60 s).
  A merge and a cleanup that last more than 8 s run with the services unpaused.

## Related

- [ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)
- [ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)
- [ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)
- [ADR 0007](0007-runner-implementation-runs-commit-and-push.md)
