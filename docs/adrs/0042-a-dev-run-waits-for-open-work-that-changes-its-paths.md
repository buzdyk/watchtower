# 0042. A dev run waits for open work that changes its paths

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

Status: accepted
Date: 2026-11-27

## Context

Blocked-by orders the dev runs that a person or a scoping run declares
([0018](0018-dev-runs-are-ordered-by-blocked-by-hold-or-stack.md),
[0020](0020-the-publish-queues-the-dev-runs.md)). Issues with no blocked-by relation can change the same files.
Their dev runs start off `origin/main` at the same time, and each merge puts the next PR in conflict. On
2026-11-27, four PRs changed `docs/team-tokens.md` and the team-token routes at the same time, and two of them
needed merge runs and more handoffs.

## Decision

The spec of an issue declares its files in a `Paths:` line, the last line of its `## Scope` section before the
`Out:` line:

```
Paths: `docs/team-tokens.md`, `packages/api/src/routes/team-tokens.ts`, `packages/api/test/`
```

A path is a file of the repo, or a directory with a trailing `/`. Two paths overlap when they are the same file, or
when one is a file in the directory of the other.

Open work is a watch of the same team, not done, with an issue, that has a PR that is not merged and not closed, or
whose newest run is a dev run that is running, waiting or interrupted. The test PR of the release checks is no
open work, as for the limit of the open PRs. The files of open work are the diff of its branch against its base on
`origin` (`git diff --name-only origin/<base>...origin/<branch>` in the primary checkout), when `origin` has the
branch and the checkout has its refs. The base is the base of the newest dev run of the issue when `origin` has
it, else the base of the PRs. When the base is not the base of the PRs, the files are only the files that are also in
the diff against the base of the PRs: a stacked base that `origin` keeps after its merge does not have the later
commits of the base of the PRs. Else the files are the `Paths:` line of the issue in the API copy.

A queued dev run waits while open work has a file that overlaps its `Paths:` line. `Run.heldByPaths` names each
issue of that open work and the paths of the line that overlap. The claim of the API skips a run with a non-empty
`heldByPaths`, as it skips a run with a non-empty `heldBy`. The runner sets and clears the field at the claim and
in the check of the queue, and logs one line for each change, for example
`run <id>: waits for WT-993 (same paths: docs/team-tokens.md)`. The check of the queue reads the open work and
the files of each open work once.

The run is not held for an overlap when:

- Its issue has no `Paths:` line. The runner does not guess the paths.
- The overlapping work is an open blocker of the issue. The rules of 0018 and 0020 apply to it: stack or hold.
- The overlapping work is a dev run that is running, waiting or interrupted, has no branch on `origin`, and that
  the API claimed after this run. The earlier claim goes first, so that two runs do not hold each other.
- The run is forced (Start now). The claim of the API takes a forced run with a non-empty `heldByPaths`, and
  clears the field.
- The run has a worktree (a resume or a restart), as for the blockers. A new dev run of an issue whose earlier dev run
  has a branch has no worktree: it keeps the base of that run, and open work with the same paths holds it.
- The blockers of 0018 hold it. `heldByPaths` is then empty, and the check of the queue reads the overlap after
  the blockers free the run.

The check of the queue frees the run when the open PR merges or closes, its watch ends, or its dev run ends with no
branch. The claim then starts the run off `origin/main`, or stacks it on the branch of its one open blocker.

Only dev runs wait for an overlap. Handoff, merge, answer and check runs work on a branch that exists. The check
reads only the open work of the team of the issue: another team has another repo.

## Consequences

- Issues with paths that do not overlap run in parallel.
- The parallel work of a team on shared files goes one PR at a time, also without blocked-by.
- An issue with no `Paths:` line, or with a line that does not name its files, still races.
- The diff of the branch of open work comes from the refs that the last fetch of the primary checkout got. Before
  that fetch, the `Paths:` line of its issue gives the files.

## Related

- [0018](0018-dev-runs-are-ordered-by-blocked-by-hold-or-stack.md) and
  [0020](0020-the-publish-queues-the-dev-runs.md): the hold of a dev run on its blockers. This ADR adds a hold on
  open work that is not a blocker.
