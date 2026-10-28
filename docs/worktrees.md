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
- When the branch is checked out in another worktree under `.worktrees/`, the command uses that worktree and changes nothing.
- When the branch is checked out in the primary checkout or outside `.worktrees/`, the command fails.

When an entry of `node_modules/.bin` at the root of the worktree or in a `packages/*` is not an executable file, the command lists it and fails. This check also applies to an existing worktree. Without it, a command in the worktree runs the bin of another checkout on PATH. To fix it, run `pnpm install --frozen-lockfile` in the worktree again.

## The stack of a worktree

`make up` in the worktree runs beside the primary stack, with no runner. `make up WORKTREE_RUNNER=1` or `make runner` starts one. That runner uses the api of the worktree, also when the shell has another `WATCHTOWER_API_URL`. `make up WORKTREE_RUNNER=1` also starts a supervisor when none runs: see [supervisor.md](supervisor.md). Each worktree has its own database: see [stack.md](stack.md).

## A run of the runner

A run of the runner starts no runner through make. The runner sets `WATCHTOWER_RUN=1` in the env of each run. With it:

- `make up` starts no runner and no supervisor.
- `make up` and `make down` do not stop the runner.
- `make runner` and `make supervisor` fail.

This applies in a worktree and in the primary checkout of the runner, where a chat runs. A chat shares the pid file of the live runner: a stop of the runner ends the chat too, and nothing starts the runner again. In a worktree, a run also keeps a runner that a person started there. That runner then talks to the new api of the `make up`.

## Remove a worktree

1. Run `make down` in the worktree.
2. Run `git worktree remove --force .worktrees/<name>`, or `rm -rf .worktrees/<name>`.

The database goes with `.data/`, and no Docker volume stays.
