# 0032. The runner reports each worktree stack of the host in a read-only snapshot

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner. `<repo>` is the repo of each runner, and the snapshot holds only the stacks of the dockerd of its devcontainer.

Status: accepted
Date: 2026-11-10

## Context

[ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md) says that Watch Tower shows only
the stacks of its runs. The runner does not list the compose projects for the report, and no
route takes a project name. So a stack in a worktree that has no run does not show, for example
the stack in a worktree of a person.

WT-760 adds a Stacks tab to the Ops page. The tab shows each worktree stack on the host, also a
stack with no run.

## Decision

The runner reports each worktree stack of the host in one read-only snapshot.

| Rule | Decision |
| -- | -- |
| List | The runner lists the compose projects with `docker compose ls -a`. |
| Worktree stack | A project whose working directory is in `<repo>/.worktrees/`, or in `.worktrees/` of the checkout that runs the runner. A directory whose name starts with a dot is not a worktree, for example `.worktrees/.trash/`. The snapshot also holds the project when its working directory is gone, for example an orphan stack of ADR 0022. |
| Never | The project of `<repo>` and the stack that the runner uses. The snapshot does not hold them. |
| Route | The runner sends one snapshot of all worktree stacks to `PUT /stacks`. The snapshot carries the project names. |
| Use | The snapshot is only shown. No route or button acts on a stack of the snapshot. |
| Age | The api stores the time of the snapshot. The web app shows its age. When the snapshot is too old, the web app shows each stack as unknown, not as down, as ADR 0010 says for the report of a run. |
| Per-run report | `PUT /runs/:id/stack` and the run card stay as ADR 0010 says. |

`<repo>` is the target repo of the runner (`WATCHTOWER_REPO`), as in
[ADR 0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).

ADR 0010 rejects routes that act on a stack, because a wrong project name can stop the stack
that serves the api or a stack that another run needs. The snapshot carries project names, but
no route takes a project name to act on it. So this reason stays.

Rejected:

- A report of each project that `docker compose ls -a` lists: it also shows the stack of
  `<repo>`, the stack of the runner, and stacks that are not in a worktree.
- One report for each stack through `PUT /runs/:id/stack`: a stack with no run has no run id.

## Consequences

- This ADR changes three rules of the Decision of ADR 0010: Watch Tower shows only the stacks
  of its runs, the runner does not list all projects, and no route takes a project name. The
  runner lists the compose projects and reports each worktree stack. `PUT /stacks` takes the
  project names of the snapshot, and no route takes a project name to act on a stack. The rest
  of ADR 0010 stays.
- A stack whose worktree is gone shows in the snapshot. The consequence of ADR 0010 that such
  a stack does not show applies only to the report of a run.
- A stack that a person starts in a worktree shows in Watch Tower. A stack that a person starts
  outside a worktree does not show.
- The sweep of [ADR 0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md)
  does not change. It does not act in `.worktrees/` of the checkout that runs the runner, but
  the snapshot shows the stacks there.
- A route or a button that acts on a stack of the snapshot needs a new ADR.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).
- Issues: WT-760 (epic), WT-770 (ADR), WT-158.
