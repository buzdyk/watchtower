# 0010. The runner reports the stacks of its runs

[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) changes three rules of the Decision: nothing in Watch Tower starts a stack, the runner is the only part that calls Docker, and the web app has no action on a stack. Through a supervisor, the web app runs `make up` in the checkout that runs the runner, and the supervisor reads its compose stack.

[ADR 0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md) changes three rules of the Decision: nothing in Watch Tower stops or removes a stack, the runner only reads Docker, and the runner does not list all projects. In a sweep, the runner stops the stack of a done watch and each orphan stack in `.worktrees/`, and lists compose projects to find the orphan stacks. ADR 0022 also holds the cleanup of stacks and worktrees (WT-632). The rest of this ADR stays.

[ADR 0032](0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md) changes three rules of the Decision: Watch Tower shows only the stacks of its runs, the runner does not list all projects, and no route takes a project name. The runner lists the compose projects and sends one read-only snapshot of all worktree stacks to `PUT /stacks`, also of a stack with no run. `PUT /stacks` takes the project names of the snapshot, and no route takes a project name to act on a stack. So two consequences do not apply to the snapshot: "a stack that a person starts by hand does not show" for a stack in a worktree, and "a stack whose worktree is gone has no run, so it does not show". `PUT /runs/:id/stack` and the run card stay.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own devcontainer with its own DinD. "The devcontainer" is the devcontainer of the runner of the team, and the runner reaches only the compose projects of its own dockerd.

Status: accepted
Date: 2026-10-25

## Context

`scripts/worktree` gives each worktree its own compose project and host ports. The agent of a run
runs `make up` in its worktree for a proof, and the stack stays up after the run ends. Nothing in
Watch Tower shows which stacks exist or which are up. Only `docker compose ls -a` on the host
shows them.

The runner is a process in the devcontainer, which runs Docker in Docker. The runner can reach
every compose project there. The api runs in a container with no Docker access.

## Decision

Nothing in Watch Tower starts, stops or removes a stack. Watch Tower only shows the stacks of
its runs.

The runner is the only part that calls Docker, and it only reads. For each worktree in
`.worktrees/` of the target repo, it finds the compose project in the `.env` of the worktree,
reads the stack with `docker compose ps`, and sends the report to the api. The report goes to
the newest run of that worktree, whatever the status of the run or of its watch. So a stack
that stays up after its run ends still shows. The runner does not list all projects. It does
not report the project of the main checkout or its own stack.

The api has no Docker access. It stores the last report of each run. It serves the report only
with the newest run of its worktree, over all watches and chats: the run with the highest
createdAt, then seq. An older run of the worktree gets no report.
The route for a report takes a run id, and no route takes a project name. So no route can reach
the stack of the main checkout, a stack that a person started, or the stack of another run.

The web app has no Docker access either. It shows the report and has no action on a stack. When
a report is too old, the web app shows the stack as unknown, not as down.

Rejected: routes that start or stop a stack. A wrong project name would stop the stack that
serves the api, or a stack that another run needs.

## Consequences

- A stack that a person starts by hand does not show in Watch Tower.
- The report can be old. The web app shows its age.
- A change that lets Watch Tower act on a stack needs a new ADR.
- A stack whose worktree is gone has no run, so it does not show. A cleanup must remove the
  stack before the worktree.
- The cleanup of stacks and worktrees is in
  [ADR 0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md) (WT-632).

## Related

- ADRs: [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md).
- Issues: WT-162 (epic), WT-156 (ADR), WT-157 (api), WT-158 (runner), WT-159 (web), WT-82, WT-115, WT-161, WT-722.
