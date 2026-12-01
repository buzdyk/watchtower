# The contract of a target repo

The runner works in a target repo: `WATCHTOWER_REPO` ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). This doc gives the `make` targets and the env that the runner uses there. A side project can have the stack of Watch Tower, another stack, or no stack.

## How the runner reads the targets

The runner reads the targets as explicit rules in `Makefile` at the root of `WATCHTOWER_REPO`: a line that matches `^<target>\s*:`. An assignment (`up := 1`, `up ::= 1`, `up :::= 1`), a `.PHONY` line and an indented line are not rules. A double-colon rule (`up::`) is a rule. A target-specific variable (`down: FLAGS := -v`) and a line in a `define` block are not rules. A `define` or an `endef` line that starts with a tab is a line of a recipe, as in GNU make: it does not start or end a block. The runner joins a line that ends with a backslash and the next line before it reads the rules, as make does. The runner reads the Makefile before each `make worktree`, before each pass of the sweep and of the stack report, and once at its start for the log (`packages/runner/src/makefile.ts`).

The runner does not read these targets:

- A target on a line with more than one target, for example `up down:`.
- A rule in a file that the Makefile includes (`include`).
- A pattern rule, for example `%:`.
- A target that comes from a variable, for example `$(UP):`.
- A target in a makefile with another name, for example `GNUmakefile` or `makefile`. The runner reads only `Makefile`.

When the Makefile does not read for a reason other than no file, for example a directory in its place, the runner does not know the targets. A run in a worktree then fails with the error of the read. The sweep runs no `make down` and no removal in that pass, and the stack report sends no report to a run in that pass. Each logs the error once.

## Targets and env

```
make worktree   required. cwd: the main checkout. Env in: NAME, BRANCH, BASE, WORKTREE_SKIP_FETCH=1 (optional: do not fetch).
                Makes .worktrees/$NAME, or uses an existing ready worktree of BRANCH in .worktrees/. Exit 0 on an existing ready worktree.
                It uses an existing .worktrees/$NAME only when git worktree list --porcelain lists it and it has its .git. Any
                other existing .worktrees/$NAME, e.g. a plain dir, a worktree whose .git is gone, or only the parent of
                .worktrees/$NAME/x, makes it fail with the path, and it changes nothing in that dir: git commands in it use the
                main checkout.
                On a failure or a SIGTERM, it removes the worktree that it added and the branch that it made. A SIGKILL can cut that
                undo. A worktree that a cut make left has a making marker (<git common dir>/watchtower-worktree-making/<key>, where
                <key> is the path under .worktrees/ with each '/' as ':', e.g. pre:x for .worktrees/pre/x). The next make worktree
                warns on one line, removes that worktree, keeps its branch and makes .worktrees/$NAME. When another worktree is in
                that worktree, e.g. .worktrees/s/x in .worktrees/s, it fails with the paths and removes nothing. A make worktree
                holds a flock on <git common dir>/watchtower-worktree-making/<key>@lock to its exit, so a SIGKILL frees it. A
                second make worktree of the same NAME, or of the BRANCH of a worktree that a make worktree makes now, fails and
                changes nothing. With no flock on the host, a worktree with a making marker makes make worktree fail with the path:
                remove it by hand. When .worktrees/$NAME has a making marker and is only the parent of worktrees, the marker goes
                (with no flock, it stays), and make worktree fails as above. When .worktrees/$NAME has a making marker, is not a
                worktree and has no worktree in it, make worktree fails with the path, and the marker stays: remove
                .worktrees/$NAME by hand.
                stdout: the last WORKTREE=<absolute path> line names the worktree. With no such line, the runner uses .worktrees/$NAME.
                stderr: WARN: lines are logged, and the run starts.
                Non-zero exit: the run fails with stderr. On a ready worktree of BRANCH, the error names this contract:
                see "A make worktree that breaks the contract" below. A stack repo writes COMPOSE_PROJECT_NAME, one for each worktree, to the .env of the worktree.
                Time limit: 10 min (WORKTREE_TIMEOUT_MS). Then the runner kills make and its child processes, the run fails with
                an error that names the limit, and the next make worktree in the queue starts.
                A stop of the run, or a stop of the runner during the setup of a claimed run, also kills make and its child
                processes, as the time limit does: SIGTERM, then SIGKILL 30 s later (WORKTREE_KILL_GRACE_MS). A stop of the
                runner does not kill the make worktree of a resume. On SIGTERM, make worktree undoes its partial work: it
                removes the worktree that it added and the branch that it made, and exits. A stop of the runner can cut the
                undo (docs/runner.md).
make up         optional, with down. The agent of a run runs it in a worktree, with WATCHTOWER_RUN=1 in its env.
make down       optional, with up. The sweep runs it in a worktree with WATCHTOWER_RUN=1, no COMPOSE_FILE and no COMPOSE_PROJECT_NAME, for at most 2 min. It stops only the stack.
make install    optional. The agent runs it when the deps of a worktree are missing.
```

The prompt of a dev run names `make install` only when the repo has the `install` target.

`make worktree` and `make down` get the env of the runner without its tokens: no `GH_TOKEN`, `GITHUB_TOKEN`, `LINEAR_TOKEN`, `WATCHTOWER_TOKEN` and `JEV_API_TOKEN` (`SECRETS` in `packages/runner/src/run-env.ts`). Neither target needs a token. The runner fetches origin before each `make worktree`, so `make worktree` gets `WORKTREE_SKIP_FETCH=1` and does not fetch, also when the fetch of the runner failed. The other commands of the sweep (`docker compose`, `git` and `rm`) get no token either. The runner masks each token in the output of these commands that it logs or puts in the error of a run: a `WARN:` line, the error of a failed `make worktree`, and the end of the output of a failed `make down`. A token in the `.env` of a worktree with the same value as a token of the runner is masked too.

The agent of a run does not get the tokens of the runner. Exceptions: a handoff run and an answer run get `GH_TOKEN` ([ADR 0012](adrs/0012-handoff-runs-and-chats-get-the-github-token.md)), and a chat gets `LINEAR_TOKEN` (`SESSION_SECRETS` in `packages/runner/src/run-env.ts`).

## The modes

| Targets in the Makefile | make worktree and the run | Stack report to the run | Sweep |
| -- | -- | -- | -- |
| `worktree`, `up`, `down` (stack mode) | runs | yes ([ADR 0010](adrs/0010-the-runner-reports-the-stacks-of-its-runs.md)) | `make down`, then the removal |
| `worktree` only (no-stack mode) | runs | none: no `PUT /runs/:id/stack`, the run card shows no stack line | no `make down`, the removal when the checks pass |
| no `worktree`, or only one of `up` and `down`, or no `Makefile` (a partial set) | the run fails before `make worktree`. The error names the missing targets and points to this doc | none, as in no-stack mode | no `make down`, the removal when the checks pass, as in no-stack mode |

A scoping run and a chat need no target: they run in each mode. A run in a worktree (dev, handoff, answer, merge) runs `make worktree`, so a partial set fails it.

The snapshot of `PUT /stacks` ([ADR 0032](adrs/0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md)) is the same in each mode.

## A make worktree that breaks the contract

Before each `make worktree`, the runner runs `git worktree list --porcelain` in `WATCHTOWER_REPO`. A ready worktree of `BRANCH` is a worktree that the list gives in `.worktrees/` on `refs/heads/BRANCH`, and that has its `.git`. When the runner finds one and `make worktree` exits non-zero, the run fails with this error (`packages/runner/src/worktree.ts`):

```
make worktree NAME=<name> exited <code> on the ready worktree <path> of <branch>. A target repo exits 0 there: see docs/target-repo.md of Watch Tower. <stderr>
```

The runner keeps that failure, with the time, the run, the name, the branch, the path and the masked stderr, for the runner report. A later `make worktree` that exits 0 on a ready worktree clears it, and a new runner process starts with none. A failure with no ready worktree, a time limit and a stop of the run fail the run with their own errors, and do not change the failure that the runner keeps. When `git worktree list` fails, the runner finds no ready worktree.

## The runner report

The runner report (`PUT /runner`, see [runner.md](runner.md)) has `targetRepo`: the state of the target repo.

| Field | Value |
| -- | -- |
| `mode` | `stack`, `no-stack`, `partial` (a partial set, or no `Makefile`), or `unreadable` (the Makefile does not read) |
| `missing` | the missing targets of `partial`, as the start log gives them. Else `[]` |
| `error` | the masked error of the read of `unreadable`, at most 2000 characters. Else null |
| `worktreeFailure` | the last `make worktree` that broke the contract (see above), or null. Its `error` is the masked stderr of make, at most 2000 characters |
| `unmatchedPaths` | the entries of `merge_hold_paths` and `full_review_paths` of the current settings that match no file of the base ref (`WATCHTOWER_BASE_REF`, else `origin/main`), by `globRegex` as the merge check matches them, with the `settingsVersionId` of the check. Null when the git call fails, and from an older runner |

Each report of the claim reads the Makefile again, so a change of the Makefile shows in the next report. Each report also checks the hold and full review paths again against the files of the base ref, so a new settings version or a fetch that moves the base ref shows in the next report. A change of `targetRepo` sends a report. The api gives the state in `RunnerState.report.targetRepo` of `GET /runners`. A report of an older runner has none: the api gives null.

## The start log

At its start, the runner logs one line: the mode of the repo, the error of a partial set, or the error of a Makefile that does not read. The Ops page shows the same state from the runner report (see [The runner report](#the-runner-report)). Examples:

```
target repo: /workspace/repos/side is in no-stack mode: make worktree only. The runner reports no stack to a run, and the sweep runs no make down.
target repo: The Makefile of /workspace/repos/side misses the make targets down. A target repo has worktree, up and down, or worktree only. See docs/target-repo.md of Watch Tower. Each run in a worktree fails before make worktree. A scoping run and a chat run start.
```

## Out of the contract

- A stack that does not start through `make`.
- The skills, the docs of a run and the scripts that the prompts name, for example `scripts/open-threads`.
- `make prune` of the disk hold, which runs in the checkout of the runner.
- The ops actions `up` and `pull`, which exist only for `WT`. The `release` of a project only records the SHA of `main` ([supervisor.md](supervisor.md#the-release-of-a-project)).
