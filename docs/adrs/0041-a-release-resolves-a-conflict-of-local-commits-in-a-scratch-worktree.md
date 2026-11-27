# 0041. A release resolves a conflict of local commits in a scratch worktree

Status: accepted
Date: 2026-11-27

## Context

A `release` with commits on `main` that `origin/main` does not have merges `origin/main` into them
with `git merge --no-edit` in the checkout that runs the runner
([ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md)). On a
conflict, the supervisor runs `git merge --abort`, and a person resolves the conflict. The ops
agent has only fixed tools and no tools that edit files
([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)).

When `git merge --abort` fails, for example on a stale index entry as on 2026-11-27, the checkout
stays half merged. The api runs from the checkout and loads the new contract. The runner keeps the
old code and claims no run (`olderContract`). A person must end the merge by hand.

## Decision

### The conflict check

Before the merge step with local commits (`MERGE_STEP`), the supervisor runs
`git merge-tree --write-tree origin/main HEAD`. The check runs before the pause of
`watchtower-api` and `watchtower-web`, and it does not touch the index or the work tree.
`op_execute` of `pull` and `release` gives the result in `conflictCheck`.

| Case | Result |
| -- | -- |
| `merge-tree` exits 0 | The pause, the merge, the push and `make install` run, as in ADR 0035. |
| `merge-tree` exits 1 (conflict) | No pause and no merge step run. `failedStep` is `MERGE_STEP`, and `conflictCheck.conflicts` names the files. HEAD and the work tree do not move. |
| `merge-tree` exits with another code | No merge step runs. `conflictCheck.error` has the output, and nothing in the checkout changes. |
| `ahead` 0 | No check runs: a fast-forward has no conflict. |

A `pull` with a conflict fails at the merge step, with the files. It gets no resolver.

### The abort of a failed merge

When a merge in the checkout fails all the same and a merge is in progress, the supervisor runs
`git update-index --refresh`, then `git merge --abort`. With a conflicted file, the refresh exits 1.
Its exit code goes in the output and does not stop the abort. When the abort fails, it runs
`git reset --merge`, and `resetMerge` is `true` when that command exits 0. The output has each
command. The rule of ADR 0035 stays: the supervisor aborts only a merge that the run started.

When `git reset --merge` fails too, the merge stays in progress (`aborted: false`). The summary gives
the commands for a person.

### The resolver session

When the check of a `release` finds a conflict, `op_execute` stops after the check and tells the
ops agent to call `op_resolve`. `op_resolve` is a new fixed tool of the ops agent. It has no input:
the supervisor takes the refs from the check of `op_execute`.

```ts
op_resolve: {} => {
  status: "resolved" | "asked-stop" | "failed";
  sha?: string;        // the merge commit, when resolved
  files: string[];     // the conflicted files
  tests?: string[];    // the test commands that the session ran, with their exit codes
  reason?: string;     // when failed
}
```

- The supervisor makes a scratch worktree at HEAD of `main` and starts a resolver session in it.
- The session has the tools of a merge run
  ([ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)) other than `push_branch`:
  the supervisor pushes `main`. The session gets no token.
- The session merges the commit of `origin/main` that the check of `op_execute` saw, and it does not
  fetch: the fetch step of the merge-base block does not apply to the session. The session
  resolves each conflict with the rules of the merge-base block
  (`packages/runner/src/handoff/merge-base.md`). Where a local commit only repeats a change of a
  merged PR, the session keeps `origin/main`. The merge-base block and the prompt of a merge run
  get this rule too.
- The session asks the user with `ask_question` on the ops watch only for a conflict that changes
  behavior. The run is `waiting` until the answer.
- The session runs the tests of the conflicted packages and the type check, then commits the merge.
  It starts no stack.

| Case | Result |
| -- | -- |
| The session commits a merge of HEAD and `origin/main`, with a clean tree and tests that pass | `resolved`. During the pause, `op_resolve` moves the checkout to `sha` with `git merge --ff-only`. Then `op_resolve` runs the push, `make install`, the drain of WT-818 and the follow-up, as `op_execute` does. |
| The user answers stop | `asked-stop`. The checkout does not move, and the release fails with the reason. |
| The session ends with no commit | `failed`. The checkout does not move, and the release fails with the reason. |
| The commit does not have the parents HEAD and `origin/main` of the check, or the tests fail | `failed`. The checkout does not move. |
| HEAD, `MERGE_HEAD` or a tracked file of the checkout changed during the session | `failed`, and the checkout does not move to `sha`. The supervisor aborts nothing: it cannot tell whether a person or the session made the change. The summary names the changes for a person. |
| `origin/main` moved during the session | The push fails. The merge commit stays unpushed, as in ADR 0035, and the next release goes on from it. |
| Each end | The supervisor removes the scratch worktree and its branch. |

The release record (ADR 0023) takes the failed step of `op_resolve`. A `resolved` release
replaces the `MERGE_STEP` of `op_execute`: its failed step is the step of `op_resolve` that did not
exit 0, or null for a `done` release. A release that ends `asked-stop` or `failed` has the failed
step `op_resolve`.

The Bash of the session has no fence: the scratch worktree shares `.git` with the checkout, and Bash
can write outside the worktree (ADR 0007). So before the fast-forward, the supervisor checks that
HEAD, `MERGE_HEAD` and the tracked files of the checkout did not change since the check of
`op_execute`. The ops agent keeps its fixed tools. It gets `op_resolve`, and no Bash, `Read`, `Edit`
or `Write`. The supervisor moves the checkout only by a fast-forward to a commit that it checked.

For `pull`, only the conflict check and the abort change ADR 0035: a pull with a conflict fails with
the files, and it gets no `op_resolve`. The update of the primary checkout by the runner (ADR 0013)
does not change. Merge runs and handoff runs change only by the rule for a repeated change.

Rejected:

- Tools that edit files for the ops agent, in the checkout: the api and the web app run from the
  checkout, so a half-resolved merge loads into them, as on 2026-11-27.
- A merge run of the runner: a merge run needs a watch with an issue and the branch of an open PR,
  and a release has neither.

## Consequences

- A release on a checkout whose local commit conflicts with `origin/main` can end `done`. The
  checkout never has `MERGE_HEAD` for the conflict, and the runner claims runs during the release.
- The pause of ADR 0035 covers only the merge step or the fast-forward and the cleanup after it. The
  resolver session runs with the services unpaused.
- A write of the session outside the scratch worktree reaches the checkout, and the running api and
  web app, before the check of the supervisor. The check only stops the fast-forward, and the
  summary names the changed files.
- `main` on `origin` gets merge commits with conflict fixes that no PR reviewed. The release record
  lists them as commits with no PR (ADR 0023).
- A release with a conflict waits for the resolver session and its tests. A question of the session
  makes the release wait for the user.
- A change to the tools of the resolver session needs a new ADR, as for the tools of the ops agent.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md),
  [0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md).
- Issues: WT-1031 (epic), WT-1034 (ADR), WT-1035 (the check and the abort), WT-1036 (the resolver
  session).
