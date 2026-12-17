# Worktrees

A feature gets a worktree with its own branch, `.env` files, compose project and ports.

The runner runs `make worktree` in its target repo too. The contract of a target repo, the targets and the env that the runner uses, is in [target-repo.md](target-repo.md).

## Make a worktree

```sh
make worktree NAME=<name> [BRANCH=<branch>] [BASE=<ref>]
```

The command makes `.worktrees/<name>` on its branch, with a copy of the `.env` files, its own compose project and its own API and web ports. The ports are `WATCHTOWER_API_PORT` and `WATCHTOWER_WEB_PORT` in the `.env` of the worktree.

The bundle of `WT` of the worktree stack comes from the primary api. The command writes the current version of the primary api to `.bundles/wt.json` of the new worktree, and the seed of `make up` in the worktree reads it ([stack.md](stack.md)). When the primary api does not answer or has no bundle, or the worktree has no `pnpm install`, the command prints one line and goes on. Then the seed of the worktree stack writes the starter bundle (`bundles/starter/`) as version 1 ([stack.md](stack.md)).

## Branch rules

- When the local branch is behind `origin/<branch>`, the command fast-forwards it.
- When the branch has diverged from `origin/<branch>`, or git refuses the fast-forward, the command warns and uses the local branch.
- When the fast-forward fails, the command resets the worktree to the local branch. It removes the files that the merge added for the commits of origin, so that a `git add -A` in a run does not commit them. It does not remove a file through a symlink. The WARN line gives the reason of git, because the runner log keeps only the WARN lines.
- When the branch is checked out in another worktree under `.worktrees/`, the command uses that worktree and changes nothing.
- When that worktree has a making marker and no `make worktree` makes it now, a cut `make worktree` left it half-made. The command removes it, keeps the branch, and makes `.worktrees/<name>` on the branch. When a `make worktree` makes it now, the command fails. See [target-repo.md](target-repo.md).
- When the branch is checked out in the primary checkout or outside `.worktrees/`, the command fails.

When an entry of `node_modules/.bin` at the root of the worktree or in a `packages/*` is not an executable file, the command lists it and fails. This check also applies to an existing worktree. Without it, a command in the worktree runs the bin of another checkout on PATH. To fix it, run `pnpm install --frozen-lockfile` in the worktree again.

An existing `.worktrees/<name>` that git does not list as a worktree or that has no `.git`, e.g. a plain dir, a worktree whose `.git` is gone, or only the parent of `.worktrees/<name>/x`, makes the command fail with its path. Git commands in it use the main checkout. The command does not change it: remove it by hand, or use another name.

## The stack of a worktree

`make up` in the worktree runs beside the primary stack, with no runner. `make up WORKTREE_RUNNER=1` or `make runner` starts one. That runner uses the api of the worktree, also when the shell has another `WATCHTOWER_API_URL`. `make up WORKTREE_RUNNER=1` also starts a supervisor when none runs: see [supervisor.md](supervisor.md). Each worktree has its own database: see [stack.md](stack.md). A runner in a worktree does not sweep: it stops no stack and removes no worktree. See [The sweep of the runner](#the-sweep-of-the-runner). A runner in a worktree publishes no release: see [The publish check](runner.md#the-publish-check).

The port of the primary api is `WATCHTOWER_API_PORT` of the `.env` of the primary checkout, else 8100. In a worktree, no runner starts when the port of the runner URL is empty or is the port of the primary api. Examples: a worktree `.env` without `WATCHTOWER_API_PORT`, a copy of the primary `.env`, or the port of the primary api in `WATCHTOWER_API_PORT` on the command line.

## A run of the runner

A run of the runner starts no runner and no supervisor through make, `cli serve` or `cli supervise`. The runner sets `WATCHTOWER_RUN=1` in the env of each run. With it:

- `make up` starts no runner and no supervisor.
- `make up` and `make down` do not drain or stop the runner.
- `make runner` and `make supervisor` fail.
- `cli serve` fails before it reads `LINEAR_TOKEN`. This also applies to `pnpm --filter @watchtower/runner start serve`. `pnpm dev:runner serve` writes the same error and starts no runner, but it does not exit: `tsx watch` waits for a change to a file. An empty `WATCHTOWER_RUN` is the same as no `WATCHTOWER_RUN`.
- `cli supervise` fails before it starts a supervisor. This also applies to `pnpm --filter @watchtower/runner start supervise`. `pnpm dev:runner supervise` writes the same error and starts no supervisor, but it does not exit: `tsx watch` waits for a change to a file. A second supervisor is a risk because its commands have no `WATCHTOWER_RUN`: its `make up` can start a runner. An empty `WATCHTOWER_RUN` is the same as no `WATCHTOWER_RUN`.

This applies in a worktree. A chat runs in the primary checkout of the runner and has no `Bash` ([ADR 0019](adrs/0019-chats-are-read-only.md)), so it runs no make target. In a worktree, a run also keeps a runner that a person started there. That runner then talks to the new api of the `make up`.

## The sweep of the runner

The runner stops the stack of each worktree of `WATCHTOWER_REPO` whose watch is done, and each orphan stack: a compose project whose worktree directory in `.worktrees/` is gone. The containers go, so a restart of the devcontainer does not start them again. Then the sweep removes the worktree, when it holds no work that is not pushed: see [Remove a worktree](#remove-a-worktree). `make down` runs with `WATCHTOWER_RUN=1`, so it does not stop a runner that a person started in the worktree. The sweep runs each `make down` and each removal in a slot of the serial queue of `make worktree`: a new run in the worktree waits for the end of the slot. Only the primary runner sweeps: a worktree runner does not. When `WATCHTOWER_REPO` is the checkout of the runner, the runner does not sweep. `WATCHTOWER_STACK_CLEANUP=0` turns the sweep off. See [runner.md](runner.md#the-sweep-of-the-stacks) and [ADR 0022](adrs/0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).

## Remove a worktree

The runner removes the worktrees of its repo (`repos/<repo>/.worktrees/`). A person removes the worktrees of the primary checkout.

### The runner

The sweep of the runner stops the stack of each done watch with `make down`. When `make down` exits 0, or when the sweep skips the stack, the sweep removes the worktree of that watch (`packages/runner/src/worktree-removal.ts`). The sweep skips the stack when no stack of the worktree runs, or when the repo is not in stack mode (see [target-repo.md](target-repo.md)).

Work that is not pushed is a change to a tracked file, an untracked file that git does not ignore, or a commit on no branch of `origin` (ADR 0022). A worktree with such work stays. The cases:

| Case | Result |
| -- | -- |
| The worktree is clean, and each commit of its HEAD is on a branch of origin, for example `origin/<branch>` or `origin/main` | A rename moves the worktree to `<repo>/.worktrees/.trash/`. The ignored files (`.env`, `.data/`, `node_modules`) go with the worktree. One log line. |
| `git status --porcelain --untracked-files=all` shows a change to a tracked file, or an untracked file that is not ignored | The worktree stays. One log line with the reason and the count of files. The same line logs once. The next sweeps run only the checks, with no `make down`. |
| HEAD has commits that are on no branch of origin | The worktree stays. One log line with the reason and the count of commits. The next sweeps run only the checks, with no `make down`. |
| The worktree is locked (`git worktree lock`) | The worktree stays. One log line. `git worktree prune` keeps the entry of a locked worktree. The next sweeps run only the checks, with no `make down`. |
| The directory is not a worktree: git in it finds another directory, for example the main checkout when the `.git` file is gone | The worktree stays. One log line with the directory that git finds. Remove the directory by hand. The next sweeps run only the checks, with no `make down`. |
| A check fails | The worktree stays. One log line with the command and the output of git. The next sweep tries again. |
| `make down` failed in this sweep | The worktree stays. The next sweep tries again. |
| The rename fails | The worktree stays. One log line with the error. The next sweep tries again. |
| The watch gets a new run during the sweep, for example after the user reopens it | No `make down` and no removal. |
| The runner claims a run of the worktree between the first read of the runs and the removal | The worktree stays. The sweep reads the runs and runs the checks again just before the removal, in the slot of the removal. |
| The repo is not in stack mode (`worktree`, `up` and `down` in its Makefile) | The sweep skips the stack and logs it once. It removes the worktree when the checks pass. |
| The Makefile of the repo does not read, for example a directory in the place of the file | No `make down` and no removal in this sweep. The sweep logs it once. The next sweep reads the Makefile again. |
| No stack of the worktree runs: `docker compose ls` has no project of the worktree | The sweep skips the stack. It removes the worktree when the checks pass. |
| The checkout of the runner is a git worktree, as the test of `WORKTREE` in the Makefile finds it | No sweep. No worktree is removed. |

The options of `git status` override the config of the repo, so `status.showUntrackedFiles=no` does not hide an untracked file. When the output of `git status` is too long, the log line gives "at least" the count, and the paths of the end of the list.

The sweep does not fetch. The check of the commits uses the refs of origin as the last fetch of a run left them. A commit that is on origin but not in these refs keeps the worktree until a sweep after the next fetch.

The sweep reads the runs and the watches again before `make down`, and again just before the removal. A worktree stays when its watch is not done now, when it has a newer run, or when a run of it is queued or running. The removal runs the checks again. The reads, `make down` and the removal run in one slot of the queue of `make worktree`: a `make worktree` of a new run waits for the end of the slot, and then makes the worktree again.

A worktree that stays for a change, for commits, for a lock, or because it is not a worktree gets `make down` once for its newest run. Only a person changes these cases. The next sweeps run only the checks, so a stack that a person starts in the worktree runs on. When the checks pass, the sweep runs `make down`, and then the removal, which checks again. A failed `make down` or a failed check tries all again on the next sweep.

The trash is in `.worktrees/`, so it is on the disk of the worktrees also when `.worktrees` is a symlink to another disk. Thus the rename is one step, and a stop of the runner leaves the worktree whole or gone. Each check gets 2 minutes. The delete of the trash gets 10 minutes, and a stop of the runner kills it.

After the removals of a sweep, `git worktree prune` runs once, so that git forgets the removed directories. Then `rm -rf` deletes `.worktrees/.trash/`. A sweep that finds `.worktrees/.trash/` at its start is after a sweep that stopped: it deletes the trash first, and runs `git worktree prune` after its removals. The sweep skips each directory of `.worktrees/` whose name starts with a dot, so it does not read the trash as a worktree. `make worktree` refuses `NAME=.trash`, and the ports of the removed worktrees in the trash are free.

The local branch stays. When the user reopens the watch, its next run makes the worktree again with `make worktree`, from the pushed branch. A run of a reopened watch that resumes (a chat message, an answer to a question, an answer to a review), or that sends a reply round, also makes the worktree again when its worktree is gone. `make worktree` makes it at the same path, from the local branch, and fast-forwards the local branch to `origin/<branch>`. When a worktree of another name has the branch, the run uses that worktree. The resume continues the Agent SDK session of the run. The check waits for the slot of the sweep that runs, and for a `make worktree` of that worktree, but not for the `make worktree` of other worktrees. The run makes again only a worktree in `.worktrees/` of the repo of the runner. A gone worktree in another directory is of another repo, for example before a change of `WATCHTOWER_REPO`. Then no `make worktree` runs, and the resume or the reply round fails.

### A person

1. Run `make down` in the worktree.
2. Run `git worktree remove --force .worktrees/<name>`, or `rm -rf .worktrees/<name>`.

The database goes with `.data/`, and no Docker volume stays.
