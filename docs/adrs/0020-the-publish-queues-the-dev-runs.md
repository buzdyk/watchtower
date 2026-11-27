# 0020. The publish queues the dev runs

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves `dev_after_scoping` to the runner settings of the team in the store.

[ADR 0042](0042-a-dev-run-waits-for-open-work-that-changes-its-paths.md) adds a hold of a queued dev run on open work that changes its paths, next to the hold on its blockers.

Status: accepted
Date: 2026-10-31

## Context

A scoping run ends done when its publish moves the issues to Todo
([0008](0008-watch-tower-holds-the-spec-until-scoping-is-complete.md)). In 0008, the gate of the user is the
start of the dev run, so the user starts each dev run by hand. The children of an epic then start one at a
time. When the runner queues them together, a child and its blocker run at the same time. The child is not held
([0018](0018-dev-runs-are-ordered-by-blocked-by-hold-or-stack.md)), because its blocker has no branch on
`origin` yet. Then the child starts off `origin/main`, and the two PRs race.

## Decision

The runner setting `dev_after_scoping` of the team in the store
([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) is the gate of the dev runs after scoping. Its values
are `auto` and `manual`. The default is `manual`.

- `manual`: the user starts each dev run, as in 0008.
- `auto`: the publish queues a dev run for each published issue in Todo, after it ends the scoping run done.
  This applies to the publish of a click and to the publish with no click. A published issue is an issue of a
  doc of the draft that is not a cancel.
  - A single issue gets the dev run in the watch of the scoping run.
  - An epic with published children gets a dev run for each child, in the order of blocked-by in the draft and
    in Linear. The root gets none. A child gets the dev run in its open watch, or else in a new watch.
  - An issue that the publish kept In Progress or later gets no dev run.
  - The runner waits for a sync before the queue, because the API checks its copy of the issue status. When the
    sync fails, the runner queues no dev run and logs one line. The user then starts the dev runs.
  - A queue that fails logs one line, and the publish stays done.
  - The publish queues the dev runs once. A click on a published draft gets 409. When the API completed the
    draft but the runner did not get the response, the runner reads the draft and queues the dev runs.

The publish of an epic with a child closes the watch of the root, with either value of `dev_after_scoping`.
The children get their own watches and the root gets no dev run, so the watch has no more work. The watch
closes with no PR after the checks of Mark done, with its close steps, when the scoping run ended done. The
close comes at the end of the scoping run or at the publish, the later of the two. A watch with a PR or with a
dev run stays open. A blocker of Mark done keeps the watch open. The end of a later scoping run of the watch,
a delivered ack that comes after the end of the turn that got the wakeup, or the last file or drop of an
extraction tries the close again.

The hold of 0018 has one more case, with either value of `dev_after_scoping`. A queued dev run is held while
an open blocker in its team has an active dev run and no branch on `origin`. `Run.heldBy` names that blocker.
An active run is queued, running, waiting or interrupted. Thus a dev run waits for the branch of its blocker:

- The branch of the blocker comes on `origin`: the check of the queue frees the run, and the claim stacks it on
  that branch.
- The dev run of the blocker ends with no branch on `origin`: the run is freed, and starts off `origin/main`.

The check reads the runs of the blocker from the API at the claim and in the check of the queue. The other
rules of 0018 stay. A held run stays held while the last sync is not newer than the hold.

Rejected:

- A flag on each start (`CreateRun` or the Start Run form): the gate is a choice for the runner, not for each
  run.
- Start the dev run from a change of the status in Linear: the publish already knows the issues and their order.

## Consequences

- With `auto`, one start takes an issue or an epic from Scoping to draft PRs.
- A child of an epic can wait in the queue for the full dev run of its blocker, up to `open_pr`.
- A blocker whose dev run fails before `open_pr` frees its children, and they start off `origin/main`.
- A cycle of blocked-by between two queued dev runs holds both runs. The user breaks the cycle in Linear.
- The queue is not kept across a stop or a crash of the runner after the ack of the publish. The published
  issues stay in Todo with no dev run. A stop during the sync logs one line, and a crash can log none. The user
  then starts the dev runs by hand.

## Related

- ADRs: [0008](0008-watch-tower-holds-the-spec-until-scoping-is-complete.md),
  [0018](0018-dev-runs-are-ordered-by-blocked-by-hold-or-stack.md).
- Issues: WT-72, WT-77.
