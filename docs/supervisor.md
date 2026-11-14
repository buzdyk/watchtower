# Supervisor

The supervisor runs the ops runs: the fixed actions of the web app ([ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md), and `release` of [ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)). It runs `cli.ts supervise` in the checkout of the stack, outside the runner and outside compose.

## Start and stop

`make up` starts the supervisor when no supervisor of the checkout runs. The devcontainer start runs `make up` (`.devcontainer/post-start.sh`). The conditions are the same as for the runner: no start with `WATCHTOWER_RUN`, and in a worktree only with `WORKTREE_RUNNER=1`. `make supervisor` restarts it. With `WATCHTOWER_RUN`, `make supervisor` and `cli.ts supervise` fail: see [worktrees.md](worktrees.md#a-run-of-the-runner). `make up`, `make down` and `make runner` do not stop it, because the supervisor runs `make up` and `make runner` itself. A handover (see below) stops a supervisor that is not in the loop.

The supervisor runs in a loop, `scripts/supervisor-loop`, detached in a session of its own. The loop runs `tsx src/cli.ts supervise` in `packages/runner` and reads its exit code. `pnpm --filter` can change an exit code to 1, so the loop does not use it. The pid of the loop is in `.data/supervisor.pid`, and the log of the loop and of each supervisor is `.data/supervisor.log`. `make status` shows the loop and the supervisor. The loop also counts as the running supervisor while it starts the supervisor again, so `make up` then starts no second loop.

`make supervisor` during a command (`op_execute`) waits for the command, up to `SUPERVISOR_STOP_TIMEOUT` (600 s). The heartbeat of the run goes on. When the command ends, the supervisor stops the query of the agent, the run is interrupted, and the next supervisor resumes it. After `SUPERVISOR_STOP_TIMEOUT`, `SIGKILL` kills the supervisor and its command. A `make up` that is killed between the stop and the start of the runner can leave no runner. Then run the action again, or run `make up`.

`make supervisor` shows the time that it waits. A second `SIGINT` or `SIGTERM` during the wait does not kill the supervisor: the supervisor logs a line and continues to wait.

The supervisor reports `PUT /supervisor` with its pid and its team each minute. The api keeps one report for each team ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). The web app disables the ops buttons of a team when it has no current report of that team. `POST /ops` gives 400 for a team other than `WT` with no current supervisor report of that team. A report is current for 2 minutes (`SUPERVISOR_STALE_MS`), in the api and in the web app. Only a supervisor claims an ops run: with no supervisor, the run stays queued.

## The team on the Ops page

The Ops page has one runner row for each team (see [runner.md](runner.md#the-runner-rows-of-the-web-app)). With two teams or more, a Team picker selects the team of the ops, and the URL keeps it (`/ops?team=NS`). No team, or a team that is not in the list of `GET /runners`, opens `WT`. When the URL names a team other than `WT` and `GET /runners` does not load, the page shows that the ops of that team do not show, and no buttons.

The supervisor line, the buttons, the active-op check and the Stacks tab read the picked team only.

- `WT`: the tabs Releases, Commands and Stacks. Commands has the actions `runner`, `pull` and `up` (Restart the runner, Pull main, Docker up). With no current report, the line says "Supervisor not running: run make supervisor."
- Another team: the tabs Commands and Stacks, and only the action `runner` (Restart the runner). With no current report, the line says "Supervisor of NS not running: start its devcontainer again.", because the supervisor of a project devcontainer starts with the devcontainer.

A report can be old because the api does not answer. So when a refresh of the ops fails and the last report is not current, the line of each team says "The buttons stay off until the supervisor report refreshes." and does not blame the supervisor. After a failed first load, the page shows the error and no supervisor line.

## The team

Each supervisor works for one team ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Ops). It reads the team from `WATCHTOWER_TEAM` through `teamFromEnv` of `packages/runner/src/team.ts`, as the runner does, and sends it on each call to a route of one team (`teamClient`). The supervisor itself has no default: when `WATCHTOWER_TEAM` is not set or is empty, or is not the key of a Linear team, `cli.ts supervise` stops with exit 1 and a log line. `make supervisor` and `make up` give it `WT` when the shell and the command line have no `WATCHTOWER_TEAM`. The start line of the log has the team.

The supervisor sends the team on each api call that has a team:

- `PUT /supervisor?team`: the report of its team only.
- `POST /runs/claim` and `GET /wakeups`: only the ops runs of its team and their wakeups.
- `GET /runs?status=running&team`: the stale check interrupts only a stale ops run of its team. For `pull` and `runner`, `op_check` and the `go-on` check of `op_execute` list only the running runs of its team. For `up` and `release`, they send no team and list the running runs of each team: these actions restart the api that the runner of each team uses. They then list the running runs of the team too, and set `drainWaits` on each run from that list.
- `GET /runner?team`: `op_execute` and `op_health` read the runner lease of its team. In a project, `op_health` also reads the contract version in the report of the runner of its team.

Only the supervisor of `WT` runs `pull`, `up` and `release`. `POST /ops` makes such a run only for `WT`. When a supervisor of another team claims or resumes one, the run fails with "Only the supervisor of WT runs pull, up and release." (`NOT_WT_ACTION`), and no turn starts.

## The runner action of a project

In a project devcontainer (a team other than `WT`), `runner` installs the runner package again at the contract version of the api, and starts the runner again on it ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Ops and Runner package). The steps are fixed commands of the bin of the runner package:

| Step | What it does |
| -- | -- |
| `watchtower install <contract>` | Installs the runner package of the contract version of the api. `<contract>` is the `contract` of `GET /health`. |
| `watchtower runner` | Stops the runner and starts it on the installed package, detached from the stdio of the supervisor. It writes `.data/runner.pid` and `.data/runner.log` in the checkout of the supervisor, `WATCHTOWER_WORKSPACE`. |

`watchtower runner` runs only when `watchtower install` exits 0. `watchtower install` runs at most 10 minutes, as `make install` of a pull. After that time it exits with 124. No input of the agent goes into a step.

- `op_check` reads the running runs of the team, the runner pid, the contract version of the api and the contract version of the supervisor. It reads no git and no compose services. The contract version of the api is null when the api gives none, and the error when the read fails.
- `op_execute` refuses when the api gives no contract version, or a value that is not 64 lowercase hex characters (`^[0-9a-f]{64}$`). It also refuses when the read of the contract version of the api fails. Then nothing runs. It refuses while runs of the team are running, unless the user answered `go-on` or `drain`, as in `WT`.
- `op_health` is healthy when the api answers `GET /health`, a new runner holds the runner lease of the team, and the runner reports the contract version that `op_execute` installed in this turn. A runner that reports no contract version is not healthy. It reads no compose services. After `op_execute` it waits up to 1 minute. Before `op_execute`, the turn has no installed contract version to compare, and the read does not count for `op_finish`.
- When no stop of the supervisor came before the end of the turn, the summary of the run says that the supervisor starts again. It says "on the new package" only when `watchtower install` exited 0 in this process of the supervisor.

After the run ends, `done` or `failed`, the supervisor posts the end of the run, stops cleanly and exits with code 75 (`SUPERVISOR_RESTART_EXIT`). The start script of the runner package (`scripts/supervisor-loop`, [docs/runner-package.md](runner-package.md)) then starts the supervisor again, on the new package when `watchtower install` exited 0. The log line before the exit says the same. A run that waits for an answer gives no exit with 75. A stop of the supervisor interrupts the run, as in `WT`, and the supervisor exits with 0. It also exits with 0 when the run ends after the stop.

In `WT`, `runner` is `make runner`, and the supervisor does not exit after the run.

### The install of the package of the api with no ops run

A supervisor of a project in the loop also runs the two steps itself, with no ops run and no agent turn. The supervisor must run from a runner package: the file `DIGEST` at the root of its package. The checkout of `WT` has no `DIGEST`, so the supervisor of `WT` never does it. Before each claim, the supervisor reads `contract` and `digest` of `GET /health` (see [docs/runner-package.md](runner-package.md)):

- When the api gives the `DIGEST` of the package of the supervisor, nothing happens, also when the `contract` of the api is not the `CONTRACT_VERSION` of the supervisor: an install would give the same package again. The contract line of the log then says to run the runner action of the Ops page. When the api gives the same contract and no digest, nothing happens either.
- Else the api has another package. When runs of the team are running, readable or not, of each kind, the supervisor does not install. It claims as usual, and `.data/supervisor.log` says once for each package that the install waits for the runs. This is the same rule as `op_execute` of the runner action with no answer `go-on`.
- When the supervisor cannot read the running runs, for example because the api answers with an error, it does not install. It claims as usual, and the log says it once until a read succeeds.
- When no run of the team is running, the supervisor runs `watchtower install <contract>` with the `contract` of the api, and claims no run in that tick.
- When `watchtower install` fails, the old package stays current, and the log says why. The supervisor tries the same contract and digest again only after 30 minutes (`PACKAGE_RETRY_MS`), and another package of the api at once.
- When `watchtower install` exits 0, the supervisor runs `watchtower runner` only when no run of the team is running: the runner can claim a run during the install, which takes up to 10 minutes. `watchtower runner` stops the runner and starts it on the new package. So no run was running at the last read before `watchtower runner`.
- When runs of the team are running after the install, the start of the runner is pending. The supervisor claims ops runs and their wakeups as usual, so the user can run the `runner` action and answer `go-on`. Before each claim, it reads the running runs, and the log says once that `watchtower runner` waits for the runs. When no run of the team is running, it runs `watchtower runner` and claims no run in that tick. It does not run `watchtower install` again for the pending start.
- An ops run and the pending start do not run at the same time: the supervisor runs one of them at a time. A `runner` run whose `watchtower install` exits 0 starts the runner itself, so the pending start ends. The end of that run stops the supervisor, as after each `runner` run of a project. A `runner` run that waits for the answer `go-on` does not stop the pending start: when the runs of the team end first, the pending start restarts the runner, and the `runner` run after `go-on` installs and restarts it one more time.
- After `watchtower runner`, the supervisor stops and exits with 75, also when `watchtower runner` failed. The log says the same. The loop then starts it again on the new package.
- A stop of the user during the install or while the start is pending wins: the supervisor exits with 0 and runs no `watchtower runner`. The stop does not wait for the next poll. The log says that the runner keeps its old package. The next supervisor runs on the new package, as the install changed the `current` link.

The supervisor also compares the `DIGEST` of the package of the runner with the `DIGEST` of its own package, before each claim. It reads the package of the runner from the cwd of the pid of `.data/runner.pid`. When the two are not the same, for example after a stop while the start is pending, the supervisor runs `watchtower runner` when no run of the team is running, and claims no run in that tick. It does not exit. It runs `watchtower runner` once for each package of the runner: a runner that still runs another package after it, for example after a `watchtower install` by hand, does not start again at each poll. The package of the runner after `watchtower runner` also counts, so the runner does not start again for it. A runner with no `DIGEST` does not count. `watchtower start` at the start of the container also starts the runner on the current package.

## The restart after a change to the supervisor

The supervisor loads the code of `packages/runner/src`, `packages/contract`, `packages/runner/package.json`, `packages/runner/tsconfig.json`, `tsconfig.base.json` and `pnpm-lock.yaml` at its start, and the loop reads `scripts/supervisor-loop` again at a new start (`changesSupervisor` in `src/ops.ts`). Each `make` command reads the `Makefile` again, so a change to it needs no new start. A pull or a release can change them. When its `make install` exits 0, the summary of the run says "The supervisor starts again on the new code after this run." When the files of the pull or of the release are not known, the summary says it too. A release whose follow-up fails ran `make install` before the follow-up, so it counts.

When `make install` fails or does not run, the supervisor keeps its old code: a new start on the new code with the old dependencies can fail, and then the loop ends with no supervisor. The summary says that the supervisor starts again after a pull or a release whose `make install` succeeds. The supervisor keeps that restart pending. The next pull or release whose `make install` exits 0 then restarts it, also when it changes no file.

After that run ends, `done` or `failed`, and after the report of a release, the supervisor claims no other run. It stops as `make supervisor` stops it, and exits with 75 (`SUPERVISOR_RESTART_EXIT`). The loop then runs `scripts/supervisor-loop` again with `exec`: the same pid, the same session and the same pid file. The new script starts the supervisor again, on the new code. The new supervisor appends to `.data/supervisor.log`.

- A run that waits for an answer does not end, so the supervisor does not exit. The exit comes when the run ends after the answer. The summary of that end has the line about the supervisor, also when `make install` did not succeed.
- A run waits after a `make install` that did not succeed, and the `make install` of another run then exits 0: that install installed the change of the waiting run too. The end of that other run gives the exit. When the other run waits too, the end of the first of the two runs gives it. Out of the loop, the summary of the waiting run says to run `make supervisor`.
- A run waits after a `make install` that exited 0, and the `make install` of another run then fails: the restart is pending again. The end of the waiting run gives no exit, and its summary says that the `make install` of a later run did not succeed and the supervisor keeps its old code.
- A run with no `op_execute`, a `runner` or `up` run, or a pull or a release whose files do not change the supervisor gives no exit. When a restart is pending, a pull or a release whose `make install` exits 0 gives the exit.
- When the query of the agent stops while `op_execute` runs, the supervisor waits for the command before the end of the run. A change to the supervisor by that command then gives the exit too.
- A supervisor out of the loop (no `SUPERVISOR_LOOP=1`, for example `pnpm --filter @watchtower/runner start supervise`) does not exit. The summary says to run `make supervisor` to load the new supervisor.
- The supervisor exits with another code, or a signal stops it: the loop ends, and no supervisor runs, as after a crash. Run `make supervisor` or `make up`.
- `make supervisor` stops the loop and the supervisor. The loop does not start a supervisor again. Then one new loop starts.

## The handover

A supervisor that a Makefile without the loop started does not exit with 75. The release that brings the loop runs on such a supervisor. Its pull comes first, so its follow-up runs the new Makefile. The follow-up is `runner` or `up`, because the change touches `packages/runner/src`.

`make runner` and `make up` (not with `WATCHTOWER_RUN`) look for a supervisor of the checkout that is not in the loop. Each supervisor of the loop has `SUPERVISOR_LOOP=1` in its env, and the Makefile reads `/proc/<pid>/environ`. A supervisor whose environ cannot be read or is empty does not count. Usually the process exited, for example with 75 in the loop. A live supervisor of another user, for example of `sudo make supervisor`, also has an environ that cannot be read: it gets no handover, and the target does not log it. Stop it by hand, then run `make supervisor`. When a supervisor has no marker and no handover runs, the target starts a handover, detached in a session of its own, and goes on at once. The handover:

1. Runs `cli.ts wait-ops-idle`. It reads `GET /runs?status=running` each 5 s, and exits 0 when no ops run is running. An api that does not answer gets a new read. It has no time limit.
2. Runs `make supervisor`: it stops the old supervisor and starts the loop.

The old supervisor ends its run first: `op_health`, `op_finish` and the report of the release. The pid of the handover is in `.data/supervisor-handover.pid`, and its log is `.data/supervisor.log`. A second `make runner` or `make up` starts no second handover. A supervisor in the loop gets no handover. When no supervisor runs, no handover starts. When the old supervisor claims a new ops run between the wait and the stop, the stop interrupts it, as `make supervisor` does, and the new supervisor resumes it.

## The actions

| Action | Command |
| -- | -- |
| `runner` | `make runner`. In a project: `watchtower install <contract> && watchtower runner` (see [the runner action of a project](#the-runner-action-of-a-project)) |
| `pull` | `git fetch origin main && git merge --ff-only origin/main && make install` |
| `up` | `make up` |
| `release` | `git fetch origin main && git merge --ff-only origin/main && make install`, then `make up` or `make runner` when the files since the previous release name it as the follow-up |

When `main` has commits that `origin/main` does not have, `pull` and `release` merge `origin/main` into them and push `main`: see [local commits on main](#local-commits-on-main).

The command runs in the checkout of the supervisor. Its env has no `WATCHTOWER_RUN`, no `SUPERVISOR_LOOP` and none of the pnpm script variables (`npm_*`, `pnpm_*`, `PNPM_*`, `INIT_CWD`) of the `pnpm start` that started the supervisor: with them, the `pnpm start` of `make runner` skips the runner package as a recursion, and no runner starts. In a worktree, the Makefile gives `WORKTREE_RUNNER=1` to the supervisor, and the command keeps it: `make up` there starts a runner again. The env of the command has `DRAIN=0`, also when the shell of the supervisor has another `DRAIN`: `make runner` and `make up` of an ops run do not drain the runner (see the drain in [runner.md](runner.md#the-drain)). The ops run asks its go-on question before the command, and a drain in make would come after that answer.

## The ops agent

The supervisor claims the ops runs and their wakeups, one run at a time. For each run it starts an Agent SDK session with only these tools:

- `op_check` reads the running runs, the branch, the changed tracked files, the commits ahead of and behind `origin/main`, the compose services and the runner pid. For a pull and a release, it first runs `git fetch origin main`. A running run that the contract cannot read is in the list with `unreadable: true`. For `up` and `release`, each running run has `drainWaits`: `true` for a run of the team of the supervisor, `false` for a run of another team, and `null` for a run without an ID, as the supervisor cannot find it in the list of the team. `command` is the command that `op_execute` runs for this checkout: with commits ahead, the merge and the push. When the fetch fails, the commits ahead count against an old `origin/main`, so `command` gives both commands.
- `op_execute` runs the command of the action once in a run. Before it runs, it posts "The supervisor runs `<command>`." in the messages of the watch, with the command for the commits ahead after its fetch. A later turn finds that message, with either command, so the command does not run again after a restart of the supervisor.
- `op_health` reads the compose services, `GET /health` of the api and the runner lease. After `up` it waits up to 3 minutes for each service to be healthy. After `runner` it waits up to 1 minute for a new runner lease. After `release` it waits up to 3 minutes for each service to be healthy, and after the follow-up `runner` also for a new runner lease.
- `ask_question` asks the user, as in the other runs.
- `op_finish` ends the run with a status and a summary.

The session has no built-in tools and no settings, and a hook denies each other tool.

`op_execute` refuses:

- `runner`, `up` and `release` while other runs are running, unless the newest answer to a question of this run is `go-on` or `drain`. A newer `stop` overrides an older `go-on` or `drain`. For `up` and `release`, the refusal says for each run whether the drain waits for it.
- `pull` and `release` when `git fetch origin main` fails, or when the checkout is on another branch, has changes to tracked files or has a merge in progress (`MERGE_HEAD`). Commits that `origin/main` does not have are no blocker: see [local commits on main](#local-commits-on-main).
- `release` when the api has no release of the run, or when the supervisor cannot read it.
- a second call in a run, and a call after the start of `op_finish`, also while `op_finish` of a release reads the end of the release.

`op_finish` refuses while `op_execute` runs: the summary needs the result of the steps. The agent then calls `op_finish` again with the result. `op_finish` refuses a second call, also while the first call runs. It refuses `done` when the command did not exit 0, and for `runner`, `up` and `release` when the last `op_health` after `op_execute` did not give a healthy result. For `release`, when each step exited 0, `op_finish` refuses `failed` until `op_health` ran in the turn, and after a healthy `op_health`. The supervisor adds the facts to the summary: the failed step, the end of the output, the end of `.data/runner.log`, and the follow-up. The run gets the summary in `summary`, the follow-up of a pull in `opsFollowUp`, and on a failure the summary in `error`. Only a pull names a follow-up: `runner`, `up` and `release` name none. The summary also goes in the messages of the watch.

The supervisor reports the release of a release run with `reportRelease` in `src/supervisor.ts` ([ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)) before it ends the run. The write that ends a release run fails its running release, and a PUT after that write gets 409. Each try of the report has a timeout of 5 s (`POST_TIMEOUT_MS`). When the api does not answer, the supervisor tries again, 3 tries in all (`retryPost`). A retry is safe: the api answers a retry of a PUT that it wrote with the stored release. [A release](#a-release) gives the rules of the report and of each 409.

### The drain of op_execute

The question before `runner`, `up` and `release` has the options `go-on`, `drain` and `stop` ([WT-818](https://linear.app/vibegarage/issue/WT-818)). On `drain`, `op_execute` drains the runner of the team just before the step that restarts it: `make runner`, `make up` or `watchtower runner`. A release drains only before its follow-up, after the pull and `make install`. A release with no follow-up, or with a step that fails before the restart, drains nothing. The drain is `drainRunner` of `packages/runner/src/drain.ts`, as for `make runner` (see [the drain](runner.md#the-drain)), and its messages go to the timeline of the run. `op_execute` reads the answer also when no run is running at its check: a run that starts before the restart then gets the drain.

The drain waits only for the runs of the team of the supervisor: the restart of the runner of the team interrupts only these runs. `up` and `release` restart the api that the runner of each team uses, so their question lists the running runs of each team, and the context of the question splits the list. First the runs that the drain waits for, the runs of the team (`drainWaits: true`). Then the runs of other teams (`drainWaits: false`): the drain does not wait for them. `make up` stops their turns. The question of a release comes before its follow-up is known, so its context says: "A follow-up `make up` stops their turns. A follow-up `make runner` does not." A run with `drainWaits: null` goes in a third list: its team is not known, so the drain can wait for it or not. The question of `runner` lists only the runs of the team, and the drain waits for each of them, so these runs have no `drainWaits`. `pull` restarts nothing and asks no question.

Only `make up` stops the runs of other teams: it restarts the api that the runner of each team uses. `make runner` restarts only the runner of the team, and the runner of another team is in its own devcontainer. So before `make up`, the timeline names the running runs of other teams at the start of the drain, and says that the drain does not wait for them. After the drain, before `make up`, the supervisor lists them again: a run can start or end during the drain. The timeline and the summary name the runs of that list as the runs that the restart stops. When that list fails, the timeline and the summary say that the restart can stop runs that they do not name. Before `make runner`, the timeline and the summary name no run of another team.

- The result of `op_execute` has the field `drain` on the answer `drain`: how the drain ended (`skipped`, `idle`, `until` with the runs that the restart interrupted, `removed` when a person removed the drain record or another drain replaced it, or `failed` with the error), or null when no step restarted the runner. A drain that fails does not stop the restart.
- `make runner`, `make up` and `watchtower runner` run with `DRAIN=0`, on each answer: the supervisor drains in `op_execute`, so the step does not drain a second time.
- The summary of `op_finish` has a line that says how the drain ended.

[ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) gives the ops actions and their tools.

## The follow-up of a pull

| The pull changed | Follow-up |
| -- | -- |
| A `package.json` outside `packages/runner`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `packages/api/migrations/`, a `drizzle/` directory, `compose.yaml` or a Dockerfile | `up` |
| `packages/runner` or `packages/contract`, and no file of the `up` row. The runner settings are in the store, not in a file: a change to them needs no follow-up ([runner.md](runner.md#the-settings-of-the-team)). | `runner` |
| Other files: the api and the web app reload them | none |

The supervisor sets the follow-up of a pull from these rules, not from the agent. A pull that fails before the merge names no follow-up.

When the merge changes a file of the supervisor, the summary says "The pull changed the supervisor. The supervisor starts again on the new code after this run." See [the restart](#the-restart-after-a-change-to-the-supervisor). The restart of the supervisor is not an ops action, so it is not a follow-up.

The supervisor reads each file list of git with `-z` and `core.quotePath=false`: the files of the merge (`git -c core.quotePath=false diff --name-only -z <before> <after>`), the files since the previous release, the changed tracked files of `op_check` (`git -c core.quotePath=false status --porcelain -z --untracked-files=no`), the paths that `origin/main` adds before the merge step (`git -c core.quotePath=false diff --name-only -z --no-renames --diff-filter=A HEAD origin/main`), the paths that the merge changes (`git -c core.quotePath=false diff --name-only -z --no-renames HEAD origin/main`), and the untracked files among them after a failed merge (`git --literal-pathspecs -c core.quotePath=false ls-files -z --others -- <paths>`). git then gives each path as it is, also a path with a character that is not ASCII. Without them, git puts such a path in quotes, and the path does not match a rule. For a rename or a copy, the list of changed tracked files has the new path.

The pull never resets, stashes or forces. When the merge succeeds and `make install` fails, the run fails and says that the merge happened. A new pull then runs the install again. The new pull changes no files and names no follow-up, so the failed run names it: in `opsFollowUp`, and in the summary as "After the install succeeds, run up."

A merge that times out can move HEAD before it stops ([ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). Then the failed run also says that the merge happened, and names the follow-up of the files that the merge changed. When git cannot read HEAD or the diff after the merge, the files are not known: the follow-up is `up`, and the supervisor starts again after the run. This is also true after a merge that exited 0. Then the git error is in the output, the steps go on, and the exit code stays 0. The merge changes the work tree before it moves HEAD, so a stopped merge can leave changes to tracked files, also when HEAD did not move. A merge that fails, for example on "unable to unlink", can also leave them. After each failed merge step that did not move HEAD, with no merge in progress, the supervisor restores these files to HEAD (see [the table](#local-commits-on-main)). When git cannot read the changed files, the summary says that the next pull refuses until a person cleans them.

The supervisor pauses `watchtower-api` and `watchtower-web` with `docker compose pause` before the merge step, and unpauses them after the merge and its cleanup. The api and the web app watch the files of the checkout: tsx watch and the dev server of Vite read a file when it changes. On the virtiofs mount of a Mac host, git cannot unlink a file while a process has it open, and the merge fails with "unable to unlink ...: Permission denied". The same unlink passes a moment later. The Ops page runs in the web app, and the runner calls the api, so both wait during the merge. The pause lasts at most 20 s (`PAUSE_MAX_MS`), less than the timeout of an api call (30 s) and the lease of the runner (60 s). After 20 s, the supervisor unpauses the services, also when the merge or its cleanup still runs, and the summary says so. Each `docker compose` command of the pause has a timeout of 5 s. A service that does not run gets no pause. A service that is paused already gets no pause, and gets the unpause after the merge: `docker compose up` cannot start a paused container. A failed pause goes in the output, and the merge runs all the same. A pause that failed or timed out can have paused the service, so that service gets the unpause too. An unpause that says "is not paused" passes: the service runs. An unpause that fails runs again after 1 s, up to 3 tries in all. `op_execute` gives a service that stays paused in `stillPaused`, and the command with the project of the checkout in `unpauseCommand`. The summary and the stderr of the supervisor give that command for a person. When a merge fails with "unable to unlink", the summary names the most likely cause, a process that had the file open, and says to change the file permissions only when root owns the file.

## Local commits on main

`pull` and `release` take their steps from the checkout after `git fetch origin main` ([ADR 0035](adrs/0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md)). `ahead` is the count of the commits of `main` that `origin/main` does not have.

| Checkout | Steps |
| -- | -- |
| `ahead` 0 | `git fetch origin main && git merge --ff-only origin/main && make install` |
| `ahead` more than 0 | `git fetch origin main && git merge --no-edit origin/main && git push origin main && make install` |

A release then runs its follow-up. The merge has a timeout of 60 s, and the push 120 s. The push runs with `GIT_TERMINAL_PROMPT=0` and the git credentials of the checkout. The merge commit takes the git identity of the checkout.

| The run | Result |
| -- | -- |
| `ahead` more than 0, `behind` 0 | The merge is a no-op, so there is no merge commit. The push sends the local commits, then the steps go on. |
| `ahead` more than 0, `behind` more than 0, no conflict | A merge commit, then the push, then the steps go on. |
| The merge has a conflict | The supervisor reads the files with a conflict (`git -c core.quotePath=false diff --name-only -z --diff-filter=U`), then runs `git merge --abort`. The run fails at the merge step. `op_execute` gives the files in `conflicts`, and the summary lists them and says that HEAD and the work tree did not move. Nothing is pushed. When git cannot read the files, `op_execute` gives no `conflicts`, and the summary says so. |
| The merge fails or times out with a merge in progress (`MERGE_HEAD`) | `git merge --abort`, then the run fails at the merge step with the output. When the abort fails, the summary says that the merge stays in progress, and a person ends it. The supervisor aborts only a merge that the run started: `MERGE_HEAD` did not exist before the merge step. |
| git cannot read `MERGE_HEAD` before the merge step: `git rev-parse -q --verify MERGE_HEAD` exits with a code other than 0 or 1 | The merge does not run, and no abort runs. The run fails at the merge step with the exit code of the read, and the output has the read. `op_execute` gives `mergeNotRun: true`. The summary says that the merge did not run and that nothing was pushed. |
| The merge step fails or times out, and HEAD did not move | After the pause of the watchers and before the merge step, the supervisor reads the paths that `origin/main` adds, with `--no-renames`, and the ones that exist in the work tree. After the failed merge, and after `git merge --abort` when one runs, it removes each of them that is untracked and did not exist before, then the new directories that this leaves empty. It does not remove a tracked file. `op_execute` gives the removed paths in `removedFiles`, and the paths that stay in `keptFiles`. When git cannot read which paths are untracked, nothing is removed, and `keptFiles` has each new path. The summary names the removed files and the files that stay, and says that the next pull or release fails on a file that stays until a person removes it. Then the supervisor restores each tracked file that the merge changes, that is changed now and that was not changed before the merge step: `git --literal-pathspecs restore --source=HEAD --staged --worktree -- <paths>`, again after 1 s, up to 3 tries in all. `op_execute` gives the restored files in `restoredFiles`, and the files that keep changes in `changesLeft`. The summary names them, and gives the command for a person. No restore runs with a merge in progress. When git cannot read the changed files after a restore, `op_execute` gives no `restoredFiles` and `changesLeft` null. When HEAD moved, or git cannot read HEAD, nothing is removed or restored. When git refuses the merge because a local change or an untracked file is in the way ("would be overwritten by merge"), git changed no file, so nothing is removed or restored. |
| The push is rejected | The run fails at the push step with the output. The merge commit stays, and nothing resets it. The summary says that the next pull or release merges and pushes again. A pull names the follow-up of the merged files, as after a failed `make install`. |
| The push times out | The run fails at the push step with the output. The summary says that `origin/main` can have the local commits, that nothing was reset, and that the next pull or release fetches `origin/main` and pushes what it does not have. A pull names the follow-up of the merged files. |

The ops agent resolves no conflict. A person merges `origin/main` into `main`, resolves the conflict and pushes `main`. A done run says in its summary how many local commits it pushed. The update of the primary checkout by the runner ([ADR 0013](adrs/0013-merge-runs-and-the-update-of-the-primary-checkout.md)) still skips a base with local commits.

## A release

A release is a pull, then a follow-up, in one run ([ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)). The follow-up comes from the files that changed between the previous SHA and HEAD after the pull. The previous SHA is the `prevSha` of the release of the run: the SHA of the newest `done` release.

| Step | Runs when |
| -- | -- |
| `git fetch origin main`, `git merge --ff-only origin/main`, `make install`, or with local commits `git fetch origin main`, `git merge --no-edit origin/main`, `git push origin main`, `make install` | always |
| `make up` | the follow-up of the files of `git -c core.quotePath=false diff --name-only -z <prevSha> HEAD` is `up`, or `prevSha` is null (the first release) |
| `make runner` | the follow-up of these files is `runner` |

The supervisor picks the follow-up with the rules of [the follow-up of a pull](#the-follow-up-of-a-pull), not the agent. These files give the follow-up also when the merge is a no-op. When the rules name no follow-up, the release runs no follow-up. When git cannot read the files, the follow-up is `up`. A step runs only when the step before it exits 0. After the steps, `op_health` reads the health. A release is `done` only when each step exits 0 and the health is healthy: each service is healthy, the api answers, and after `make runner` a new runner holds the runner lease.

`POST /ops` with `release` writes the run and its release. `op_execute` reads the release of the run before the steps. The supervisor makes the report at `op_finish`. After the turn, it sends the report with `PUT /runs/:id/release`, before the end of the run:

- `status`: the status of `op_finish`.
- `sha`: the sha of HEAD at `op_finish`, also for a failed release. After a failed fetch, merge or push with local commits, it can be a commit that `origin/main` does not have: the summary says that the checkout stays there. The next release takes its `prevSha` only from a `done` release.
- `failedStep`: null for a done release. For a failed release:
  - the step that did not exit 0;
  - `op_health`: each step exited 0, and the health was not healthy;
  - `op_finish`: each step exited 0, the health was healthy or `op_health` did not read it, and the turn ended with no `op_finish`;
  - `op_execute`: a restart of the supervisor after `op_execute` lost the result of the steps;
  - null when `op_execute` did not run: a blocker, or the answer `stop`. Also null when the supervisor cannot read the messages of the watch, so it cannot tell whether `op_execute` ran. The summary then says why.
- `prs`: the PR merges of the main line from `prevSha` to the end of the range, oldest first, with the number, the title (the first line of the commit body) and the URL on the GitHub repo of `origin`. The main line is the first-parent chain from the end of the range down to `prevSha`. A merge commit that is not a PR merge, for example the merge of `origin/main` into local commits, also brings the main line of its second parent. A PR merge is a commit `Merge pull request #N from …`, and the commits of its PR branch do not count. The supervisor reads the main line with `git log --date-order --reverse <prevSha>..<end>` (`mergedPrs` in `src/ops.ts`). The end of the range is `git merge-base HEAD origin/main`: the newest commit that both HEAD and `origin/main` have. When `origin/main` has HEAD, the end is HEAD. After the fetch, the merge or the push failed with local commits, HEAD has commits that `origin/main` does not have, and GitHub has no page for them. After a failed push that follows a merge, the end is `origin/main`. After a failed fetch, an aborted merge or a release with no `op_execute`, the end is the old base of the local commits, so the list has no commit of `origin/main` that the release did not merge into HEAD. Any exit code of git other than 0, for example 1 when the two have no common commit, is an error, and `prsError` has it. So a release whose `op_check` fetched a new `origin/main`, and that failed before `op_execute`, lists no commit of the fetch. Empty for the first release (`prevSha` is null). When the supervisor cannot read the list, it is empty, and `prsError` has the reason.
- `commits`: the commits of the main line that no PR brought, oldest first: a direct commit, or a squash commit. Each has its sha, its subject and the URL of the commit on the GitHub repo of `origin`. A merge commit that is not a PR merge is not in the list. The summary line of a done release names them: "…, and 3 commits with no PR: <12-char SHAs>." Empty for the first release, and when `prsError` is set. A supervisor before the field sends none, and the api stores none.
- `prsError`: why the supervisor could not read the PR list: it cannot read the release of the run with `GET /releases`, or it cannot read the PRs from git (git fails, or `origin` is not a GitHub repo). It is the same line as the summary, masked as the summary. Then `prs` and `commits` are empty. Null when the supervisor read the list, or when it read the release of the run and the release has no previous SHA (the first release).

The report goes out once: at `op_finish`, or when the turn ends with no `op_finish`. In the second case the run fails, and the report is `failed`, with the same rule for `failedStep`. When `op_execute` still runs at the end of the turn, the report waits for the result of the steps. When a release run ends with no report, the api sets the release `failed`, with no sha and no failed step. A restart of the supervisor in the middle of a release resumes the run as for each ops run. The steps do not run again, and the report goes out at the end of the new turn.

A report that fails does not hold the end of the run, and a report that gets no answer holds it for at most 3 tries. The summary then says "The supervisor could not record the release: <error>.", and `.data/supervisor.log` has the error. The api answers 409 for two causes. When the release has its report already ("the release is …", `RELEASE_IS` in the contract), for example from the supervisor before a restart, the supervisor does not count the 409 as a failure. When the status of that release is not the status of the report, the summary says "The release has its report already: it is <status>.", and the run ends `failed`. A `failed` report keeps the run `failed`, and a `done` report against a `failed` release ends the run `failed`. The 409 "the release is not running" (the race of the write in the api) adds no line. When the run ended already ("the run is …"), the 409 is a failure, and the summary has the line. A run that ends `done` has a `done` release. When the report of `op_finish done` fails, or gets the 409 of a `failed` release, the run ends `failed`. After the line of the report, the summary then says "The run ends failed, not done: the api did not record the done release." When the supervisor cannot read the sha of HEAD, it sends no report. The summary then says "The supervisor cannot record the release: it cannot read the sha of HEAD: <error>. The api ends the release failed, with no sha and no failed step." A done release needs a sha, so `op_finish done` then ends the run `failed`, and the summary also says "The run ends failed, not done: a done release needs the sha of HEAD." In a turn with no `op_finish`, an error while the supervisor reads the end of the release also gives the line "The supervisor could not record the release: <error>."

A failed release stays where it stopped. Nothing resets, stashes, forces or rolls back. The summary gives the sha of HEAD. A release names no follow-up: the summary says to start a new release after the fix. The next release takes its follow-up and its PRs from the newest `done` release. When the files since the previous SHA change a file of the supervisor, the supervisor starts again after the run, as for a pull. When these files are not known, the supervisor also starts again. A merge that stopped after it moved HEAD, or after which git cannot read HEAD, gives no files since the previous SHA. So the supervisor then also starts again.

## The contract version

Before each claim of an ops run, the supervisor reads `GET /health`, as the runner does: see [runner.md](runner.md#the-claim-backoff). The api reloads the contract after a checkout update, and the supervisor does not. When the `contract` of the api is not the `CONTRACT_VERSION` of the supervisor, `.data/supervisor.log` says "supervisor: the contract of this supervisor is not the contract of the api. Restart the supervisor: make supervisor". The supervisor claims also then: the ops runs restart the stack, and a stop of the claims would block the Ops page. A pull or a release that changes the contract starts the supervisor again after the run, only in the loop and only when its `make install` exits 0: see [The restart after a change to the supervisor](#the-restart-after-a-change-to-the-supervisor). In `WT`, the `runner` action does not restart the supervisor: when the log line stays, run `make supervisor` in a shell. In a project, the line says "supervisor: the contract of this supervisor is not the contract of the api. The supervisor installs the runner package of the api when no run of the team runs, and starts again on it": see [the install of the package of the api with no ops run](#the-install-of-the-package-of-the-api-with-no-ops-run). A supervisor of a project that does not run from a runner package, or that is not in the loop, does not install. A supervisor whose package has the `digest` of the api does not install either. Their line says "supervisor: the contract of this supervisor is not the contract of the api. Run the runner action of the Ops page: it installs the runner package of the api, and the supervisor starts again on it".

The log says this line once. It says the line again only after a read of the same version and then a read of another version. The read has no retries, and it waits up to 5 s. When the api does not answer, answers with an error, or sends no version, the supervisor claims with no check. The log says once that the supervisor cannot read the version, and says it again only after a read that succeeds.

## Restarts and the api

When the api does not answer, the supervisor tries each api call again every 2 s until the api answers. The reads of `op_health` and of the contract version have no retries. `make up` recreates the api, and `tsx watch` restarts it after a pull. When the start of the api fails, for example because the database is not up in 60 s, `tsx watch` stops too, and compose restarts the api container: see [stack.md](stack.md). A post of a message or of an activity record that gets no answer in 5 s is the exception: it gets at most 3 tries, as in the runner (see the activity log in [runner.md](runner.md)).

When the supervisor stops, it interrupts the run of its turn. A turn that asked a question sets the run waiting instead.

The claim, the change to running, the end of a turn and its interrupt carry the ID of the supervisor process. The api refuses an end or an interrupt of a turn of another process, and an end of an interrupted run: see [runner.md](runner.md#the-runner-lease).

The change to running also carries the first wakeup of the batch. After a lost response, `patientClient` sends the change again, and the api gives the run as it is for the same wakeup and runner. Thus one turn starts. When another process acked the wakeup, the change gets 409 `the wakeup is not pending`. Then no turn starts, and the supervisor acks nothing. `.data/supervisor.log` says `<reason> <refId>: the wakeup is not pending. Run <id> does not resume for it.` The runner does the same: see [runner.md](runner.md#the-runner-lease).

When the supervisor crashes, its run stays running with no heartbeat. The next supervisor interrupts an ops run after 3 missed heartbeats (90 seconds). The `runner-restarted` wakeup of the interrupt resumes the run, and the restart turn also gets the pending answers of the run. A run with an open question gets no restart turn: the supervisor sets it waiting, and the answer resumes it. The supervisor does not interrupt an ops run that its contract cannot read, and the wakeups of that run stay pending until the run reads: see [runner.md](runner.md#a-running-run-that-the-contract-cannot-read). A command that ran in the cut turn has no result in the new turn, so the run then fails with the state that `op_health` reads.

A run with no Agent SDK session has no turn to resume. Example: the supervisor tried a claim again after the api claimed the run, and no turn started. Then the supervisor starts a new turn with the prompt of the action. The note of `op_execute` in the messages of the watch keeps the command to one run.

A user message in an ops watch does not go to the agent. The agent reads only the answers to its questions.
