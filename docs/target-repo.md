# The contract of a target repo

The runner works in a target repo: `WATCHTOWER_REPO` ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). This doc gives the `make` targets and the env that the runner uses there. A side project can have the stack of Watch Tower, another stack, or no stack.

## How the runner reads the targets

The runner reads the targets as explicit rules in `Makefile` at the root of `WATCHTOWER_REPO`: a line that matches `^<target>\s*:`. An assignment (`up := 1`), a `.PHONY` line and an indented line are not rules. The runner reads the Makefile before each `make worktree`, before each pass of the sweep and of the stack report, and once at its start for the log (`packages/runner/src/makefile.ts`).

## Targets and env

```
make worktree   required. cwd: the main checkout. Env in: NAME, BRANCH, BASE, WORKTREE_SKIP_FETCH=1 (optional: do not fetch).
                Makes .worktrees/$NAME, or uses an existing worktree of BRANCH in .worktrees/. Exit 0 on an existing worktree.
                stdout: the last line is WORKTREE=<absolute path>. stderr: WARN: lines are logged, and the run starts.
                Non-zero exit: the run fails with stderr. A stack repo writes COMPOSE_PROJECT_NAME, one for each worktree, to the .env of the worktree.
make up         optional, with down. The agent of a run runs it in a worktree. With WATCHTOWER_RUN set, it starts no runner.
make down       optional, with up. The sweep runs it in a worktree with WATCHTOWER_RUN=1, no COMPOSE_FILE and no COMPOSE_PROJECT_NAME, for at most 2 min. It stops only the stack.
make install    optional. The agent runs it when the deps of a worktree are missing.
```

The prompt of a dev run names `make install` only when the repo has the `install` target.

## The modes

| Targets in the Makefile | make worktree and the run | Stack report to the run | Sweep |
| -- | -- | -- | -- |
| `worktree`, `up`, `down` (stack mode) | runs | yes ([ADR 0010](adrs/0010-the-runner-reports-the-stacks-of-its-runs.md)) | `make down`, then the removal |
| `worktree` only (no-stack mode) | runs | none: no `PUT /runs/:id/stack`, the run card shows no stack line | no `make down`, the removal when the checks pass |
| no `worktree`, or only one of `up` and `down`, or no `Makefile` (a partial set) | the run fails before `make worktree`. The error names the missing targets and points to this doc | none, as for a repo with no `up` | no `make down`, as for a repo with no `down` |

A scoping run and a chat need no target: they run in each mode. A run in a worktree (dev, handoff, answer, merge) runs `make worktree`, so a partial set fails it.

The snapshot of `PUT /stacks` ([ADR 0032](adrs/0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md)) is the same in each mode.

## The start log

At its start, the runner logs one line: the mode of the repo, or the error of a partial set. Examples:

```
target repo: /workspace/repos/side is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.
target repo: The Makefile of /workspace/repos/side misses the make targets down. A target repo has worktree, up and down, or worktree only. See docs/target-repo.md of Watch Tower. Each run in a worktree fails before make worktree. A scoping run and a chat run start.
```

## Out of the contract

- A stack that does not start through `make`.
- The skills, the docs of a run and the scripts that the prompts name, for example `scripts/open-threads`.
- `make prune` of the disk hold, which runs in the checkout of the runner.
- The ops actions `up`, `pull` and `release`, which exist only for `WT`.
