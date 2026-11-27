# 0018. Dev runs are ordered by blocked-by: hold or stack

[ADR 0020](0020-the-publish-queues-the-dev-runs.md) adds a hold: an open blocker with an active dev run and no branch on `origin` holds the run.

[ADR 0042](0042-a-dev-run-waits-for-open-work-that-changes-its-paths.md) adds a hold: open work of the team that changes a path of the `Paths:` line of the issue holds the run (`Run.heldByPaths`).

Status: accepted
Date: 2026-10-28

## Context

The runner claims each queued run at once, and each new worktree starts off `origin/main`. Two
runs that change the same code race, and the PR that comes second gets a manual rebuild. Linear
has a "blocked by" relation that declares the order of two issues.

## Decision

The "blocked by" relations of the issue of a dev run set the order of the run. A blocker is
open when Linear has not completed or canceled it. The branch of a blocker is the `branch` of
its last dev run, when `origin` has that branch.

- No open blocker with a branch: the worktree starts off `origin/main`, as before.
- One open blocker with a branch: the run is stacked. Its worktree starts off the branch of the
  blocker, and its PR goes into that branch.
- Two or more open blockers with a branch: the run is held. It stays queued, and `Run.heldBy`
  names the blockers. The claim of the API skips a held run.
- A blocker in another team is no base and does not hold the run. Its code is in another repo.
- A scoping run and a chat run are never held and have no base. They run in the primary
  checkout ([0011](0011-chats-run-in-the-primary-checkout.md)).

At the claim, the runner reads the blockers from Linear. On each poll, the check of the queue
reads the copy that the sync keeps in the API, and holds or frees each queued dev run. The
check does not free a held run while the last sync is older than the hold, or while the copy
does not have the issue.

The base is kept on the run (`Run.base`). The runner writes it before `make worktree` makes the
branch. A resume, and a later dev run of the issue, use the base of the newest dev run of the
issue. A later dev run takes that base only when the primary checkout or `origin` has the
branch. Else the blockers give the order again. `make worktree` does not move an existing branch
to a new base.

The base falls back to `main` when `origin` does not have the branch of the blocker. The check
reads `origin` with `git ls-remote`, not the fetched refs. It is at `open_pr`, at the claim of a
later dev run of the issue, and for the branch files that Jev gets.

Rejected:

- A hold on one open blocker: the runner can stack the run on the branch of the blocker.
- A stack on two or more blockers: no branch has the code of all of them.

## Consequences

- A stacked PR has the branch of its blocker as its base. It does not get a merge run of `main`
  ([0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)). After the PR of its
  blocker lands, the merged-PR check retargets it to `main` (WT-555).
- A held run waits until all but one of its blockers with a branch close. The web app shows
  "Waiting for" and the blockers.
- A run that is held from Linear at the claim can wait one sync more before the check frees it.
- A sync can read the blockers before a claim holds the run, and end after the hold. Then the next
  check frees the run once, and the next claim holds it again from Linear. This is accepted: it
  corrects itself after one cycle.

## Related

- ADRs: [0011](0011-chats-run-in-the-primary-checkout.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md).
- Issues: WT-120, WT-106, WT-119, WT-121, WT-555.
