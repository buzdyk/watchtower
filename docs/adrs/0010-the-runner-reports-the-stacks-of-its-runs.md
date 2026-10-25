# 0010. The runner reports the stacks of its runs

Status: accepted
Date: 2026-10-25

## Context

`scripts/worktree` gives each worktree its own compose project and host ports. A session runs
`make up` in its worktree for a proof, and the stack stays up after the run ends. Nothing in
Watch Tower shows which stacks exist or which are up. Only `docker compose ls -a` on the host
shows them.

The runner is a process in the devcontainer, which runs Docker in Docker. The runner can reach
every compose project there. The api runs in a container with no Docker access.

## Decision

Nothing in Watch Tower starts, stops or removes a stack.

### Runner

- Only the runner calls Docker.
- It only reads a stack, with `docker compose ps`.
- It reports the stack of each of its runs to the api.
- It finds the project from the run: `COMPOSE_PROJECT_NAME` in the `.env` of the run's
  worktree.
- It does not list all projects.
- It does not report:
  - a run with no worktree;
  - a worktree that is not in `.worktrees/` of the target repo;
  - the project of the main checkout of the target repo;
  - the project of its own stack.

### API

- The api has no Docker access.
- It stores the last report of each run, and serves it with the run.
- The route for a report takes a run id. No route takes a project name.
- So no route can reach:
  - the stack of the main checkout;
  - a stack that a person started;
  - the stack of another run.

### Web app

- The web app has no Docker access.
- It only shows a report. It has no action on a stack.
- It shows a report that is too old as unknown, not as down.

Rejected: routes that start or stop a stack. A wrong project name would stop the stack that
serves the api, or a stack that another run needs.

## Consequences

- A stack that a person starts by hand does not show in Watch Tower.
- The report can be old. The web app shows its age.
- A change that lets Watch Tower act on a stack needs a new ADR.
- The cleanup of worktrees and their stacks stays in WT-82.

## Related

- ADRs: [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md).
- Issues: WT-156 (epic), WT-157 (api), WT-158 (runner), WT-159 (web), WT-82, WT-115.
