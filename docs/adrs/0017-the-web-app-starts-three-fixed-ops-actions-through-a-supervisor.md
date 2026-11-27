# 0017. The web app starts three fixed ops actions through a supervisor

[ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md) adds a fourth action, `release`: a pull, the follow-up that the changes since the newest `done` release name (`make up` for the first release), and a check of the health, with a record in a `releases` table. A release runs its follow-up in its own run, so the rule that an ops run does not start another action does not apply to it.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own supervisor. `POST /ops` takes a team, and the Ops page picks it. The api keeps one supervisor report and heartbeat for each team. A supervisor claims only the ops runs of its team, and at most one ops run is active for each team. The supervisor of a project devcontainer has only the `runner` action: it installs the runner package again at the contract version of the api and starts the runner again. After its ops run ends, the supervisor starts again on the new package. `pull` and `up` exist only for `WT`, in the watchtower devcontainer.

[ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md) changes the pull for a checkout with commits that `origin/main` does not have: the pull merges `origin/main` into them with `git merge --no-edit`, pushes `main`, then runs `make install`. `op_execute` does not refuse such a checkout. A merge in progress after a failed merge gets `git merge --abort`. The supervisor also restores the tracked files of a failed merge, and pauses `watchtower-api` and `watchtower-web` for the merge step.

[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) gives the ops agent a new fixed tool, `op_resolve`: on a conflict of a release, the supervisor starts a resolver session with the tools of a merge run ([ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)) in a scratch worktree. The ops agent still has no Bash, `Read`, `Edit` or `Write`.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves the runner settings to the store. A change of the settings needs no `runner` action.

WT-818 adds a drain before a restart of the runner. `runner`, `up` and `release` drain with no question: `op_execute` writes a drain record to the api just before the command that restarts the runner. The record is data in the api, not a signal to the runner process. It names the lease of the current runner. That runner claims no run and resumes no run until the record goes. An op that started before WT-997 can have the go-on question, with the options `go-on`, `drain` and `stop`, or `go-on` and `stop` before WT-818. `op_execute` reads the newest answer to it: `go-on` gives no drain, `drain` gives the drain, and `stop` makes `op_execute` refuse. No answer gives the drain.

WT-847 adds the request and the stop. While a drain record names the runner, the runner asks each running non-ops run to stop at a safe point. A PostToolUse hook adds the drain request to the result of the next tool call of the main agent, once per turn. The request gives the safe point of the kind of the run, for example no merge in progress and the changes committed with no push. The agent saves its state and calls the tool `drain_stop` with a note: where the work stopped and the next step. The turn ends, and the run is `interrupted` with a `drained` wakeup. The `INTERRUPT_LIMIT` count skips a `drained` wakeup. `drain_stop` refuses when no drain names the runner. An agent whose work ends first ends its turn as usual.

After the restart, or after the record goes with no restart, the runner resumes the same session first, with the note of `drain_stop`. While the record names the runner, it resumes no `drained` wakeup.

When no non-ops run of the team is `running` at the start of the drain, `op_execute` writes no record and runs the command at once. If not, `op_execute` waits until no non-ops run of the team is `running`, until `DRAIN_MS` (20 min) passes, or until a person ends it on the drain line of the Ops page. Then it removes the record and runs the command. Force removes the record, and the command runs at once. Stop sets `stopAt` of the record: the drain removes the record, and `op_execute` runs neither the command nor a step after it. The agent then ends the op `failed` with the summary "Stopped by the user." A record that the removal gives with a `stopAt` also ends the drain as a stop, also at `DRAIN_MS` or when no run is `running`. The timeline names each run that stopped at a safe point, with its note. At `DRAIN_MS`, it names the runs that are still in a turn: the restart cuts them, and each gets a `runner-restarted` wakeup, as with no drain. When `op_execute` stops with no cleanup, the record stays. The runner ignores the record after its `until` time. The api removes the record when its ops run ends.

The drain waits only for `running` runs. A run at a question is `waiting`, so the drain does not wait for it. `make runner` and `make up` in a console drain through `watchtower-runner drain` before they stop the runner, unless `DRAIN=0`. The supervisor runs them with `DRAIN=0`, so its drain is only the drain of `op_execute`. The ops agent gets no new tool, and `op_execute` runs no new command. An ops run gets no drain request and no `drain_stop`.

Status: accepted
Date: 2026-10-28

## Context

The user keeps a console open on the devcontainer to run three commands: `make runner`,
a fast-forward of `main` in the checkout that runs the runner (not `WATCHTOWER_REPO`), and
`make up`.

[ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md) says that nothing in Watch Tower
starts, stops or removes a stack. [ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)
says that a restart of the runner stays manual until the runner recovers the runs that a restart
stops (WT-32). WT-32 is done.

The runner cannot run `make runner` or `make up`: they stop it. The api cannot run them: it runs
in a container with no Docker access.

## Decision

The web app has one button for each of three fixed actions. Each action has one fixed command.
The cwd is the checkout that runs the runner. The env has no `WATCHTOWER_RUN`.

| Action   | Command                                                                     |
| -------- | --------------------------------------------------------------------------- |
| `runner` | `make runner`                                                               |
| `pull`   | `git fetch origin main && git merge --ff-only origin/main && make install` |
| `up`     | `make up`                                                                   |

Each button press makes a run of the kind `ops`, in a new watch without an issue. Only
`POST /ops` makes an ops run, and its body has only the action. At most one ops run is active at
a time. The agent, its questions and its report show in the timeline of the watch, as for the
other runs.

A supervisor process runs the ops runs. It runs in the checkout that runs the runner, outside
the runner and outside compose. It claims ops runs and their wakeups, one run at a time. The
runner never claims an ops run or its wakeups, and its stale-heartbeat check skips ops runs. The
supervisor runs the stale-heartbeat check for ops runs, as the runner does for the other runs.

`make up`, `make down` and `make runner` do not stop the supervisor. `make up` starts it when it
does not run, with the conditions under which it starts the runner. The supervisor runs in the
loop of `scripts/supervisor-loop`. `make supervisor` stops the loop and starts a new one. A
supervisor that a Makefile without the loop started gets a handover: `make runner` and `make up`
start a detached process that waits for the end of the ops run and then runs `make supervisor`.
The supervisor reports to the api each minute. When no current report exists, the web app
disables the buttons.

After a run that changed the code of the supervisor ends, and when its `make install` exited 0,
the supervisor stops and exits with 75. The loop then starts it again on the new code. When
`make install` failed or did not run, the old supervisor stays. The next pull or release whose
`make install` exits 0 then restarts it. A supervisor out of the loop does not exit: the summary
says to run `make supervisor`.

The agent of an ops run has only fixed tools:

- `op_check` reads the state for the action: the running runs, the branch, the changed tracked
  files, the commits ahead of and behind `origin/main`, the compose stack, the runner pid.
- `op_execute` runs the one command of the action of the run, at most once. It checks the
  conditions of the action again and refuses when one fails.
- `op_health` reads the health of the compose services, of the api and of the runner.
- `ask_question` asks the user, as in the other runs.
- `op_finish` ends the run with a status and a summary.

The agent has no Bash, `Read`, `Edit`, `Write`, `Agent`, `Skill`, Linear or GitHub tools. So no
route and no chat message can run a command that is not on the list. An ops watch takes no user
message: the ops agent reads only the answers to its questions.

The pull uses `git merge --ff-only` only. It never merges, resets, stashes or forces. After the
fast-forward, `make install` installs the dependencies of the checkout. The runner and the
supervisor run in the devcontainer, and no other action installs their dependencies.
Each step of the pull has a timeout: 60 s for `git fetch origin main` and for
`git merge --ff-only origin/main`, 10 min for `make install`. A step that runs longer gets SIGTERM,
then SIGKILL, and exits 124. The steps after it do not run. After a timeout of `make install`, the
fast-forward stays, and a new pull runs the install again. After a timeout of the merge, the
facts of the pull come from HEAD: the merge can have moved HEAD before it stopped. The merge
changes the work tree before it moves HEAD, so a stopped merge can leave changes to tracked files,
also when HEAD did not move. Then the next pull refuses until a person cleans them. When git
cannot read HEAD or the diff after the merge, the files are not known, and the follow-up is `up`.
This is also true after a merge that exited 0: the steps go on, and the exit code stays 0.
`make up` and `make runner` have no timeout.
`op_execute` refuses the pull when the checkout is not on `main`, has changes to tracked files,
or has commits that `origin/main` does not have.
`op_check` and `op_execute` of `pull` and `release` also refuse a checkout with an index lock:
the merge fails on it with exit 128. The path of the lock comes from
`git rev-parse --git-path index.lock` in the checkout: `.git/index.lock`, or in a worktree a path
in the `.git` directory of the main checkout. When this read fails, the state is `unknown`, and the
blocker gives the error. Git removes the lock on SIGTERM, but not on SIGKILL, so a merge that
timed out can leave it. The supervisor scans `/proc` for the processes with comm `git` whose cwd
is the checkout or a path in it, other than the supervisor, after its own git reads. A path in a
nested repo or worktree does not count: the nearest directory with a `.git` entry from the cwd up
must be the checkout. A zombie process (state `Z` or `X` in `/proc/<pid>/stat`) does not count.
With none, the lock is stale: no git process of this container runs in the checkout. The scan
does not see a git on the host, for example `git commit` in an IDE, through the bind mount of the
checkout. So the blocker tells a person to check git on the host too, an IDE or a terminal, then
`rm "$(git rev-parse --git-path index.lock)"` in the checkout. With one, or with a live `git`
process whose cwd cannot be read, the lock is held, and the blocker names the pids and tells a
person to wait and not to remove the lock. When `/proc` cannot be read, the blocker gives the
error, a check with `pgrep -a git` and a check of git on the host, then the same `rm`.
The supervisor removes only the lock that its own merge step left. Four conditions must be true:
the merge step timed out, the git of the merge step still ran at the SIGKILL of the timeout, the
lock did not exist before the merge step, and the scan finds no git process in the checkout. The
timeout sends SIGTERM first, and a git that exits on SIGTERM removes its own lock. So a lock after
that git is of another git, for example a git on the host that the scan does not see. While the
only git in the checkout is the git of the merge step, the supervisor scans again, for up to
`KILL_GRACE_MS`. The supervisor reads the lock after the pause of the watchers, just before the
merge step, and again after a merge step that timed out. The removal is the first step of the
cleanup after the merge, before `git merge --abort` and the cleanup of
[ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md), whether
HEAD moved or not: git cannot abort or restore while the lock exists. `op_execute` gives the
result in `lockCleanup`. Each other lock stays: a lock that existed before the merge step, a lock
when the supervisor cannot read the lock before the merge step, a lock after a git that exited on
the SIGTERM of the timeout, a held lock, and a lock whose state is unknown. The summary then gives
the blocker line of the lock. When the removal fails, the summary gives the stale line and the
error. A lock before a run stays a blocker that a person
removes: `op_check` and `op_execute` do not remove it. The supervisor does not remove the ref
locks of a killed `git fetch` or `git push`, or a lock of a git that failed with no timeout.
`runner` and `up` do not read the lock. A lock age is no rule: `git commit` with an open editor
holds the lock for as long as the editor is open.

`op_execute` does not refuse `runner` and `up` while other runs are running: it drains the runner
of the team before the restart. In an op that started before WT-997, the answer `stop` to the go-on
question makes it refuse.

An ops run does not start another action. A pull names the follow-up action from the files that it
changed, and the user presses its button. A change to the runner settings of the team is not a
pull: the runner reads the settings from the api, and a change applies to the next decision with
no `runner` action ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Load
row). `runner` and `up` name no follow-up. The restart of the supervisor is
not an action: the supervisor does it after the run.

Rejected:

- A pty or a free-text command in the web app: it can run any command.
- An agent with Bash: a prompt or a chat message can make it run any command.
- A new op store: a run already has a watch, a timeline, questions and wakeups.
- Docker access for the api: a route bug or a wrong project name can then stop any stack,
  also the stack that serves the api.

## Consequences

- The web app can start the stack of the checkout that runs the runner and restart the runner.
  The start of the stack changes ADR 0010, and the restart of the runner changes ADR 0013, for
  these actions only.
- The supervisor also calls Docker: `op_check` reads the compose stack, `op_health` reads the
  health of the compose services, and `make up` recreates the stack and removes the unused
  `watchtower-*` networks. This changes ADR 0010: the runner is not the only part that calls
  Docker.
- `make up` can recreate the api and the web app. The api runs `tsx watch` on a bind mount, so a
  pull that changes the code of the api restarts it. When the api does not answer, the supervisor
  tries its api calls again until the api answers. A post of a chat message or of an activity
  record that gets no answer in 5 s is the exception: it gets at most 3 tries, as in the runner,
  and then the supervisor drops it.
- `make runner` and `make up` stop the runs in a turn. With a drain, the runs stop at a safe point
  and resume on the same session with their note. The restart cuts only the runs that are still in
  a turn at the end of the drain. A cut run counts toward `INTERRUPT_LIMIT`, so a run at the limit
  of interrupts in a row fails and does not resume. Ctrl-C during the drain of `make runner` or
  `make up` stops `make`, and the runner does not restart. The runs resume as WT-32 says. When
  `op_check` finds running runs, the agent does not ask the user: `op_execute` drains. The user
  ends the drain with Force or Stop on the drain line of the Ops page.
- When the supervisor does not run, the web app disables the buttons. The user runs
  `make supervisor` or `make up` in a console.
- A pull that changes the code of the api or of the web app takes effect at once: `tsx watch` and
  the dev server reload it. A change to the runner takes effect after the `runner` action. A
  change to a `package.json`, the lockfile, `pnpm-workspace.yaml`, `drizzle/`,
  `packages/api/migrations/`, `compose.yaml` or a Dockerfile takes effect after the `up` action.
  The pull installs the dependencies of the runner, and they take effect after the `runner` or the
  `up` action. A change to the runner settings of the team takes effect at the next decision of
  the runner, with no action
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)). A change to
  the supervisor (`packages/runner/src`, `packages/contract`, `packages/runner/package.json`,
  `packages/runner/tsconfig.json`, `tsconfig.base.json`, `pnpm-lock.yaml`, `scripts/supervisor-loop`) takes effect after
  the run of the pull, when its `make install` exited 0: the supervisor exits with 75, and the loop
  runs the new `scripts/supervisor-loop` and starts the supervisor again. Each `make` command reads
  the `Makefile` again. A pull or a release needs no command in a shell.
- A new action, or a change to the tools of the ops agent, needs a new ADR.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md).
- Issues: WT-466 (epic), WT-527 (ADR), WT-528 (api), WT-529 (supervisor), WT-530 (web), WT-32,
  WT-800 (the restart of the supervisor).
