# Worktrees

A feature gets a worktree with its own branch, `.env` files, compose project and ports.

## Make a worktree

```sh
make worktree NAME=<name> [BRANCH=<branch>] [BASE=<ref>]
```

The command makes `.worktrees/<name>` on its branch, with a copy of the `.env` files, its own compose project and its own API and web ports. The ports are `WATCHTOWER_API_PORT` and `WATCHTOWER_WEB_PORT` in the `.env` of the worktree.

## Branch rules

- When the local branch is behind `origin/<branch>`, the command fast-forwards it.
- When the branch has diverged from `origin/<branch>`, or git refuses the fast-forward, the command warns and uses the local branch.
- When the fast-forward fails, the command resets the worktree to the local branch. It removes the files that the merge added for the commits of origin, so that a `git add -A` in a run does not commit them. It does not remove a file through a symlink. The WARN line gives the reason of git, because the runner log keeps only the WARN lines.
- When the branch is checked out in another worktree under `.worktrees/`, the command uses that worktree and changes nothing.
- When the branch is checked out in the primary checkout or outside `.worktrees/`, the command fails.

When an entry of `node_modules/.bin` at the root of the worktree or in a `packages/*` is not an executable file, the command lists it and fails. This check also applies to an existing worktree. Without it, a command in the worktree runs the bin of another checkout on PATH. To fix it, run `pnpm install --frozen-lockfile` in the worktree again.

## The stack of a worktree

`make up` in the worktree runs beside the primary stack, with no runner. `make up WORKTREE_RUNNER=1` or `make runner` starts one. That runner uses the api of the worktree, also when the shell has another `WATCHTOWER_API_URL`. `make up WORKTREE_RUNNER=1` also starts a supervisor when none runs: see [supervisor.md](supervisor.md). Each worktree has its own database: see [stack.md](stack.md). A runner in a worktree does not sweep: it stops no stack and removes no worktree. See [The sweep of the runner](#the-sweep-of-the-runner).

The port of the primary api is `WATCHTOWER_API_PORT` of the `.env` of the primary checkout, else 8100. In a worktree, no runner starts when the port of the runner URL is empty or is the port of the primary api. Examples: a worktree `.env` without `WATCHTOWER_API_PORT`, a copy of the primary `.env`, or the port of the primary api in `WATCHTOWER_API_PORT` on the command line.

## A run of the runner

A run of the runner starts no runner and no supervisor through make, `cli serve` or `cli supervise`. The runner sets `WATCHTOWER_RUN=1` in the env of each run. With it:

- `make up` starts no runner and no supervisor.
- `make up` and `make down` do not stop the runner.
- `make runner` and `make supervisor` fail.
- `cli serve` fails before it reads `LINEAR_TOKEN`. This also applies to `pnpm --filter @watchtower/runner start serve`. `pnpm dev:runner serve` writes the same error and starts no runner, but it does not exit: `tsx watch` waits for a change to a file. An empty `WATCHTOWER_RUN` is the same as no `WATCHTOWER_RUN`.
- `cli supervise` fails before it starts a supervisor. This also applies to `pnpm --filter @watchtower/runner start supervise`. `pnpm dev:runner supervise` writes the same error and starts no supervisor, but it does not exit: `tsx watch` waits for a change to a file. A second supervisor is a risk because its commands have no `WATCHTOWER_RUN`: its `make up` can start a runner. An empty `WATCHTOWER_RUN` is the same as no `WATCHTOWER_RUN`.

This applies in a worktree. A chat runs in the primary checkout of the runner and has no `Bash` ([ADR 0019](adrs/0019-chats-are-read-only.md)), so it runs no make target. In a worktree, a run also keeps a runner that a person started there. That runner then talks to the new api of the `make up`.

## The sweep of the runner

The runner stops the stack of each worktree of `WATCHTOWER_REPO` whose watch is done, and each orphan stack: a compose project whose worktree directory in `.worktrees/` is gone. The containers go, so a restart of the devcontainer does not start them again. The worktree stays: WT-635 adds the removal of the worktree. `make down` runs with `WATCHTOWER_RUN=1`, so it does not stop a runner that a person started in the worktree. The sweep runs each `make down` in a slot of the serial queue of `make worktree`: a new run in the worktree waits for the end of the `make down`. Only the primary runner sweeps: a worktree runner does not. When `WATCHTOWER_REPO` is the checkout of the runner, the runner does not sweep. `WATCHTOWER_STACK_CLEANUP=0` turns the sweep off. See [runner.md](runner.md#the-sweep-of-the-stacks) and [ADR 0022](adrs/0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).

## Remove a worktree

The runner does not remove a worktree yet. When a watch is done, the sweep of the runner stops the stack, and the worktree stays (see [The sweep of the runner](#the-sweep-of-the-runner)). WT-635 adds the removal: then the sweep also removes the worktree of a done watch, in `.worktrees/` of the target repo. A worktree with work that is not pushed then stays, and the runner log gives the reason. Only a runner in the main checkout sweeps. A runner in a worktree does not sweep, because it can have the same target repo as the primary runner and remove a worktree that a run of the primary runner uses. See [ADR 0022](adrs/0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).

Until WT-635, a person removes a worktree. A person always removes the worktrees in `.worktrees/` of the checkout that runs the runner:

1. Run `make down` in the worktree.
2. Run `git worktree remove --force .worktrees/<name>`, or `rm -rf .worktrees/<name>`.

The database goes with `.data/`, and no Docker volume stays.
