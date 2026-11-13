# 0022. The runner stops the stack and removes the worktree of a done watch

[ADR 0032](0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md) changes one statement of the Decision: "a stack without a worktree has no run and no report". The snapshot of ADR 0032 also shows a stack whose worktree is gone. The rules of this ADR stay.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner. `<repo>` is the repo of each runner, and the sweep acts only in the dockerd of its devcontainer.

Status: accepted
Date: 2026-11-01

## Context

The runner makes a worktree in `.worktrees/` of the target repo for each issue, with
`make worktree NAME=<name>`. The name is the issue key in lowercase, e.g. `.worktrees/wt-123`.
The runs of the issue use the same worktree. The agent of a run starts a compose stack there for
its proof. The stack and the worktree stay after the watch is done. The compose services have
`restart: unless-stopped`, so a restart of the devcontainer starts each old stack again.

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
| Stack | `make down` in the worktree, with `WATCHTOWER_RUN=1` in its env. In Watch Tower, `make down` without `WATCHTOWER_RUN` also stops a runner of that checkout. With it, `make down` stops only the stack (`docker compose down -v`). The database in `.data/` stays until the worktree goes. When the target repo is not in stack mode (`worktree`, `up` and `down`, see [docs/target-repo.md](../target-repo.md)), the sweep skips the stack, logs it, and continues to the worktree. |
| Orphan stack | A compose project whose working directory is in `<repo>/.worktrees/` and is gone: `docker compose -p <project> down -v`. The runner can list projects only to find these. |
| Worktree | Removed after its stack, or after the sweep skips the stack, only when it holds no work that is not pushed. Else it stays, and the runner logs the reason. The removal renames the worktree to `<repo>/.worktrees/.trash/<name>-<time>`, with its ignored files. After the removals of a sweep, `git worktree prune` runs once, and then the sweep deletes the trash. |
| Never | The project of `<repo>`, the stack that the runner uses, the worktrees of `.worktrees/` in the checkout that runs the runner. When `<repo>` is the checkout that runs the runner, this rule wins: the sweep does nothing. A runner that runs from a git worktree does not sweep. Its checkout is a worktree as the test of `WORKTREE` in the Makefile finds it: its `.git` file points into a `worktrees/` directory, or its git dir is not the common git dir. |
| Off switch | An env var turns the sweep off. |
| A reopened watch | Its next run, or the next resume of a run (a chat message, an answer to a question, an answer to a review), makes the worktree again with `make worktree` at the same path, from the local branch, fast-forwarded to `origin/<branch>`, before the turn. |

`<repo>` is the target repo of the runner (`WATCHTOWER_REPO`). The sweep acts only in
`<repo>/.worktrees/`. When `WATCHTOWER_REPO` is not set, `<repo>` is the main checkout of the repo
that runs the runner, also when the runner runs from a worktree. A runner in the main checkout then
has `<repo>` as the checkout that runs it, and the sweep does nothing.

A worktree runner (`make up WORKTREE_RUNNER=1` or `make runner`) has its own api, its own database and its own
serial queue. It can have the same `<repo>` as the primary runner: the devcontainer sets
`WATCHTOWER_REPO` for each process. Its sweep could then remove a worktree that a run of the
primary runner uses. For this reason, a runner in a worktree does not sweep.

The sweep and `make worktree` do not run at the same time on the same worktree. The sweep reads
the trigger again just before `make down`, and the trigger and the pushed check again just before
the removal. Each read and the step after it (`make down`, the removal) run in one slot of the serial
queue that the runner uses for `make worktree`. For an orphan stack, the sweep checks again that
the working directory is gone, and runs `down -v`, in one slot of that queue. A run that the runner claims between the first read and
the removal keeps its worktree.

The runner stops the stack before it removes the worktree. A stack without a worktree has no run
and no report ([ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md)).

Work that is not pushed is a change to a tracked file, an untracked file that git does not ignore,
or a commit that is on no branch of `origin`. A worktree with one of these stays.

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
- A removed worktree gives back its host ports. `scripts/worktree` picks free ports and skips the
  ports in the `.env` of the other worktrees, so the ports of a removed worktree are free again.
- When the target repo is not in stack mode (`worktree`, `up` and `down`, see [docs/target-repo.md](../target-repo.md)), the
  sweep removes the worktree but stops no stack.
- The pushed check fits merge commits. A target repo that squash-merges or rebase-merges, and
  deletes the branch on merge, keeps the worktrees of its merged watches: their commits are on no
  branch of `origin`. A person removes these worktrees.
- A resume after the removal runs in a new worktree at the same path, so the Agent SDK session of
  the run continues. WT-635 tests it with a chat-reply resume after the removal.
- WT-634 and WT-635 test a claim between the read of the trigger and the removal: the worktree
  stays.
- WT-634 and WT-635 test that a runner in a worktree does not sweep.
- A person removes the worktrees and stacks of `.worktrees/` in the checkout that runs the runner.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md).
- Issues: WT-632 (epic), WT-633 (ADR), WT-634 (stack), WT-635 (worktree), WT-82, WT-161, WT-162.
