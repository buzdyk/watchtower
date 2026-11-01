# 0022. The runner stops the stack and removes the worktree of a done watch

Status: accepted
Date: 2026-11-01

## Context

The runner makes a worktree in `.worktrees/` of the target repo for each issue, with
`make worktree NAME=<issue key>`. The runs of the issue use the same worktree. The agent of a run
starts a compose stack there for its proof. The stack and the worktree stay after the watch is
done. The compose services have `restart: unless-stopped`, so a restart of the devcontainer
starts each old stack again.

[ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md) says that nothing in Watch Tower
starts, stops or removes a stack, and that the runner only reads Docker.
[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) changes some
of these rules for the ops actions. No rule lets the runner stop a stack.

## Decision

The runner stops the stack and removes the worktree of a done watch, in a sweep.

| Rule | Decision |
| -- | -- |
| Who acts | The runner, in a sweep. No route of the api or action of the web app acts on a stack. |
| Trigger | The newest run of the worktree belongs to a done watch, and no run of that worktree is queued or running. |
| Stack | `make down` in the worktree: it removes the containers and their anonymous volumes. The database in `.data/` stays until the worktree goes. When the target repo has no `down` target, the sweep skips the stack and logs it. |
| Orphan stack | A compose project whose working directory is in `<repo>/.worktrees/` and is gone: `docker compose -p <project> down -v`. The runner can list projects only to find these. |
| Worktree | Removed after its stack, only when it holds no work that is not pushed. Else it stays, and the runner logs the reason. |
| Never | The project of `<repo>`, the stack that the runner uses, the worktrees of `.worktrees/` in the checkout that runs the runner. |
| Off switch | An env var turns the sweep off. |
| A reopened watch | Its next run makes the worktree again with `make worktree`, from the pushed branch. |

`<repo>` is the target repo of the runner (`WATCHTOWER_REPO`). The sweep acts only in
`<repo>/.worktrees/`.

The runner stops the stack before it removes the worktree. A stack without a worktree has no run
and no report ([ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md)).

Work that is not pushed is a change to a tracked file, an untracked file, or a commit that is on
no branch of `origin`. A worktree with one of these stays.

Rejected:

- A route or a button that stops a stack: a wrong project name stops the stack that serves the
  api, or a stack that another run needs.
- `docker compose down -v` on each project that `docker compose ls -a` lists: it also reaches the
  stack of `<repo>` and the stacks that a person started.
- A removal by a person: the stacks and worktrees of done watches pile up.

## Consequences

- This ADR changes three rules of the Decision of ADR 0010 for the sweep: nothing in Watch Tower
  stops or removes a stack, the runner only reads Docker, and the runner does not list all
  projects. The runner stops stacks and lists compose projects to find orphan stacks. The rest of
  ADR 0010 stays.
- A restart of the devcontainer does not start the stack of a done watch that the sweep stopped.
- A worktree with work that is not pushed stays until a person removes it or pushes its work.
  The runner log gives the reason.
- A removed worktree gives back its port slot, because the slots come from `.worktrees/*/.env`.
- A person removes the worktrees and stacks of `.worktrees/` in the checkout that runs the runner.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md).
- Issues: WT-632 (epic), WT-633 (ADR), WT-634 (stack), WT-635 (worktree), WT-82, WT-162.
