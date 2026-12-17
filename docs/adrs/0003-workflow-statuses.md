# 0003. Workflow statuses

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

[ADR 0028](0028-dev-runs-and-handoff-runs-save-documents-of-their-issue.md) changes the In Review row: an issue is also In Review with a document of the issue and no PR.

Status: accepted
Date: 2026-10-23

## Context

Watch Tower shows each new issue in Backlog, Scoping or Todo as a sighting, and the user decides
on it (see [ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md)). Every status needs one
meaning that people and agents agree on.

## Decision

Both teams (`NS`, `WT`) use the same statuses:

| Status | Meaning | Who moves it out |
|---|---|---|
| Backlog | Idea; not committed to | the user |
| Scoping | Committed, and needs a spec, or a Dev decision of the user | Watch Tower (scoping agent), or the dev run of Dev |
| Todo | Scoped: spec in the issue, open decisions answered | the implementer picks it up |
| In Progress | Being built | the implementer |
| In Review | A PR, open or closed, or a document of the issue and no PR | review, then merge |
| Done / Canceled / Duplicate | Closed | — |

- Broad issues go straight into Scoping when the user is done with broad scoping; Backlog is only
  for things not yet committed to.
- An issue leaves Scoping with a spec in its description and no open decisions, or with a Dev
  decision of the user on its sighting. The user decides when an issue is ready for dev.
- Until Watch Tower's scoping loop runs, Scoping issues are scoped in agent sessions by hand.

## Consequences

- A new issue in Backlog, Scoping or Todo of either team becomes a sighting. A run starts only
  when the user decides so on the sighting.
- Concrete issues that need no spec (housekeeping, small fixes) can go straight to Todo.
- Dev on a sighting starts a dev run on an issue in Backlog, Scoping or Todo. The user decides on
  the sighting, and the runner moves the issue to In Progress. The issue does not go through Todo.
- A dev run that starts in a watch needs an issue in Todo or In Progress.
- A scoping run needs an issue that is not closed: not Done, Canceled or Duplicate, and with no close
  time. The API checks the store, and the runner checks the live issue at the claim.
- An issue in In Review has a PR, open or closed, or a document of the issue and no PR
  ([ADR 0028](0028-dev-runs-and-handoff-runs-save-documents-of-their-issue.md)).
- A person can close the PR of an issue in In Review on GitHub with no merge. Nothing moves the
  issue: the user reopens the PR, or moves the issue in Linear
  ([ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md)).
- The API refuses a dev run of an issue that the store has in In Review (`requireDevStatus`). The
  store can be one sync behind Linear: then the API queues the dev run, and its claim reads the
  issue in Linear, fails the run and starts no turn. A claim of a new dev run on an issue in In
  Review starts no turn.
- Fix here or a user message on the done dev run of the PR resumes that dev run. The issue stays
  In Review while the dev run is active.
