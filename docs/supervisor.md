# Supervisor

The supervisor runs the ops runs: the fixed actions of the web app ([ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md), and `release` of [ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)). It runs `cli.ts supervise` in the checkout of the stack, outside the runner and outside compose.

## Start and stop

`make up` starts the supervisor when no supervisor of the checkout runs. The conditions are the same as for the runner: no start with `WATCHTOWER_RUN`, and in a worktree only with `WORKTREE_RUNNER=1`. `make supervisor` restarts it. With `WATCHTOWER_RUN`, `make supervisor` and `cli.ts supervise` fail: see [worktrees.md](worktrees.md#a-run-of-the-runner). No other target stops it: `make up`, `make down` and `make runner` leave it alive, because the supervisor runs `make up` and `make runner` itself.

Its pid is in `.data/supervisor.pid`, and its log is `.data/supervisor.log`. `make status` shows it. A change to the code of the supervisor takes effect only after `make supervisor`.

`make supervisor` during a command (`op_execute`) waits for the command, up to `SUPERVISOR_STOP_TIMEOUT` (600 s). The heartbeat of the run goes on. When the command ends, the supervisor stops the query of the agent, the run is interrupted, and the next supervisor resumes it. After `SUPERVISOR_STOP_TIMEOUT`, `SIGKILL` kills the supervisor and its command. A `make up` that is killed between the stop and the start of the runner can leave no runner. Then run the action again, or run `make up`.

`make supervisor` shows the time that it waits. A second `SIGINT` or `SIGTERM` during the wait does not kill the supervisor: the supervisor logs a line and continues to wait.

The supervisor reports `PUT /supervisor` with its pid each minute. The web app disables the ops buttons when it has no current report.

## The team

Each supervisor works for one team ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Ops). It reads the team from `WATCHTOWER_TEAM`, and the team is `WT` when it is not set. A value that is not the key of a Linear team (`^[A-Z][A-Z0-9]*$`) stops `cli.ts supervise` with exit 1 and a log line. The start line of the log has the team.

The supervisor sends the team on each api call that has a team:

- `PUT /supervisor?team`: the report of its team only.
- `POST /runs/claim` and `GET /wakeups`: only the ops runs of its team and their wakeups.
- `GET /runs?status=running&team`: the stale check interrupts only a stale ops run of its team. `op_check` and the `go-on` check of `op_execute` list only the running runs of its team.
- `GET /runner?team`: `op_execute` and `op_health` read the runner lease of its team. In a project, `op_health` also reads the contract version in the report of the runner of its team.

Only the supervisor of `WT` runs `pull`, `up` and `release`. `POST /ops` makes such a run only for `WT`. When a supervisor of another team claims or resumes one, the run fails with "Only the supervisor of WT runs pull, up and release." (`NOT_WT_ACTION`), and no turn starts.

## The runner action of a project

In a project devcontainer (a team other than `WT`), `runner` installs the runner package again at the contract version of the api, and starts the runner again on it ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Ops and Runner package). The steps are fixed commands of the bin of the runner package:

| Step | What it does |
| -- | -- |
| `watchtower install <contract>` | Installs the runner package of the contract version of the api. `<contract>` is the `contract` of `GET /health`. |
| `watchtower runner` | Stops the runner and starts it on the installed package. It writes `.data/runner.pid` and `.data/runner.log` in the checkout of the supervisor. |

`watchtower runner` runs only when `watchtower install` exits 0. `watchtower install` runs at most 10 minutes, as `make install` of a pull. After that time it exits with 124. No input of the agent goes into a step.

- `op_check` reads the running runs of the team, the runner pid, the contract version of the api and the contract version of the supervisor. It reads no git and no compose services. The contract version of the api is null when the api gives none, and the error when the read fails.
- `op_execute` refuses when the api gives no contract version, or a value that is not 64 lowercase hex characters (`^[0-9a-f]{64}$`). It also refuses when the read of the contract version of the api fails. Then nothing runs. It refuses while runs of the team are running, unless the user answered `go-on`, as in `WT`.
- `op_health` is healthy when the api answers `GET /health`, a new runner holds the runner lease of the team, and the runner reports the contract version that `op_execute` installed in this turn. A runner that reports no contract version is not healthy. It reads no compose services. After `op_execute` it waits up to 1 minute. Before `op_execute`, the turn has no installed contract version to compare, and the read does not count for `op_finish`.
- When no stop of the supervisor came before the end of the turn, the summary of the run says that the supervisor starts again. It says "on the new package" only when `watchtower install` exited 0 in this process of the supervisor.

After the run ends, `done` or `failed`, the supervisor posts the end of the run, stops cleanly and exits with code 75 (`SUPERVISOR_RESTART_EXIT`). The start script of the runner package then starts the supervisor again, on the new package when `watchtower install` exited 0. The log line before the exit says the same. A run that waits for an answer gives no exit with 75. A stop of the supervisor interrupts the run, as in `WT`, and the supervisor exits with 0. It also exits with 0 when the run ends after the stop.

In `WT`, `runner` is `make runner`, and the supervisor does not exit after the run.

## The actions

| Action | Command |
| -- | -- |
| `runner` | `make runner`. In a project: `watchtower install <contract> && watchtower runner` (see [the runner action of a project](#the-runner-action-of-a-project)) |
| `pull` | `git fetch origin main && git merge --ff-only origin/main && make install` |
| `up` | `make up` |
| `release` | `git fetch origin main && git merge --ff-only origin/main && make install`, then `make up` or `make runner` when the files since the previous release name it as the follow-up |

The command runs in the checkout of the supervisor. Its env has no `WATCHTOWER_RUN` and none of the pnpm script variables (`npm_*`, `pnpm_*`, `PNPM_*`, `INIT_CWD`) of the `pnpm start` that started the supervisor: with them, the `pnpm start` of `make runner` skips the runner package as a recursion, and no runner starts. In a worktree, the Makefile gives `WORKTREE_RUNNER=1` to the supervisor, and the command keeps it: `make up` there starts a runner again.

## The ops agent

The supervisor claims the ops runs and their wakeups, one run at a time. For each run it starts an Agent SDK session with only these tools:

- `op_check` reads the running runs, the branch, the changed tracked files, the commits ahead of and behind `origin/main`, the compose services and the runner pid. For a pull and a release, it first runs `git fetch origin main`. A running run that the contract cannot read is in the list with `unreadable: true`. When the fetch fails, the commits ahead count against an old `origin/main`, so they give no blocker.
- `op_execute` runs the command of the action once in a run. Before it runs, it posts "The supervisor runs `<command>`." in the messages of the watch. A later turn finds that message, so the command does not run again after a restart of the supervisor.
- `op_health` reads the compose services, `GET /health` of the api and the runner lease. After `up` it waits up to 3 minutes for each service to be healthy. After `runner` it waits up to 1 minute for a new runner lease. After `release` it waits up to 3 minutes for each service to be healthy, and after the follow-up `runner` also for a new runner lease.
- `ask_question` asks the user, as in the other runs.
- `op_finish` ends the run with a status and a summary.

The session has no built-in tools and no settings, and a hook denies each other tool.

`op_execute` refuses:

- `runner`, `up` and `release` while other runs are running, unless the user answered `go-on` to a question of this run.
- `pull` and `release` when `git fetch origin main` fails, or when the checkout is on another branch, has changes to tracked files, or has commits that `origin/main` does not have.
- `release` when the api has no release of the run, or when the supervisor cannot read it.
- a second call in a run.

`op_finish` refuses `done` when the command did not exit 0, and for `runner`, `up` and `release` when the last `op_health` after `op_execute` did not give a healthy result. For `release`, when each step exited 0, `op_finish` refuses `failed` until `op_health` ran in the turn, and after a healthy `op_health`. The supervisor adds the facts to the summary: the failed step, the end of the output, the end of `.data/runner.log`, and the follow-up. The run gets the summary in `summary`, the follow-up of a pull in `opsFollowUp`, and on a failure the summary in `error`. Only a pull names a follow-up: `runner`, `up` and `release` name none. The summary also goes in the messages of the watch.

The supervisor reports the release of a release run with `reportRelease` in `src/supervisor.ts` ([ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)) before it ends the run. The write that ends a release run fails its running release, and a PUT after that write gets 409. Each try of the report has a timeout of 5 s (`POST_TIMEOUT_MS`). When the api does not answer, the supervisor tries again, 3 tries in all (`retryPost`). A retry is safe: the api answers a retry of a PUT that it wrote with the stored release. [A release](#a-release) gives the rules of the report and of each 409.

## The follow-up of a pull

| The pull changed | Follow-up |
| -- | -- |
| A `package.json` outside `packages/runner`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `packages/api/migrations/`, a `drizzle/` directory, `compose.yaml` or a Dockerfile | `up` |
| `packages/runner` or `packages/contract`, and no file of the `up` row | `runner` |
| Other files: the api and the web app reload them | none |

The supervisor sets the follow-up of a pull from these rules, not from the agent. A pull that fails before the fast-forward names no follow-up.

When the fast-forward changes a file in `packages/runner/src` or in `packages/contract`, the summary says "The pull changed the supervisor. Run `make supervisor` to load the new supervisor." `make supervisor` is not an ops action, so it is not a follow-up.

The pull never resets, stashes or forces. When the fast-forward succeeds and `make install` fails, the run fails and says that the fast-forward happened. A new pull then runs the install again. The new pull changes no files and names no follow-up, so the failed run names it: in `opsFollowUp`, and in the summary as "After the install succeeds, run up."

A merge that times out can move HEAD before it stops ([ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). Then the failed run also says that the fast-forward happened, and names the follow-up of the files that the fast-forward changed. When git cannot read HEAD or the diff after the merge, the files are not known: the follow-up is `up`, and the summary says to run `make supervisor`. This is also true after a merge that exited 0. Then the git error is in the output, the steps go on, and the exit code stays 0. The merge changes the work tree before it moves HEAD, so a stopped merge can leave changes to tracked files, also when HEAD did not move. The summary then says that the next pull refuses until a person cleans them.

## A release

A release is a pull, then a follow-up, in one run ([ADR 0023](adrs/0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)). The follow-up comes from the files that changed between the previous SHA and HEAD after the pull. The previous SHA is the `prevSha` of the release of the run: the SHA of the newest `done` release.

| Step | Runs when |
| -- | -- |
| `git fetch origin main`, `git merge --ff-only origin/main`, `make install` | always |
| `make up` | the follow-up of the files of `git diff --name-only <prevSha> HEAD` is `up`, or `prevSha` is null (the first release) |
| `make runner` | the follow-up of these files is `runner` |

The supervisor picks the follow-up with the rules of [the follow-up of a pull](#the-follow-up-of-a-pull), not the agent. These files give the follow-up also when the fast-forward is a no-op. When the rules name no follow-up, the release runs no follow-up. When git cannot read the files, the follow-up is `up`. A step runs only when the step before it exits 0. After the steps, `op_health` reads the health. A release is `done` only when each step exits 0 and the health is healthy: each service is healthy, the api answers, and after `make runner` a new runner holds the runner lease.

`POST /ops` with `release` writes the run and its release. `op_execute` reads the release of the run before the steps. The supervisor makes the report at `op_finish`. After the turn, it sends the report with `PUT /runs/:id/release`, before the end of the run:

- `status`: the status of `op_finish`.
- `sha`: the sha of HEAD at `op_finish`, also for a failed release.
- `failedStep`: null for a done release. For a failed release:
  - the step that did not exit 0;
  - `op_health`: each step exited 0, and the health was not healthy;
  - `op_finish`: each step exited 0, the health was healthy or `op_health` did not read it, and the turn ended with no `op_finish`;
  - `op_execute`: a restart of the supervisor after `op_execute` lost the result of the steps;
  - null when `op_execute` did not run: a blocker, or the answer `stop`. Also null when the supervisor cannot read the messages of the watch, so it cannot tell whether `op_execute` ran. The summary then says why.
- `prs`: the commits `Merge pull request #N from …` of `git log --first-parent <prevSha>..HEAD`, with the number, the title (the first line of the commit body) and the URL on the GitHub repo of `origin`. Empty for the first release (`prevSha` is null). A squash commit does not count as a PR. The runner merges with `gh pr merge --merge`. When the supervisor cannot read the list, it is empty, and `prsError` has the reason.
- `prsError`: why the supervisor could not read the PR list: it cannot read the release of the run with `GET /releases`, or it cannot read the PRs from git (git fails, or `origin` is not a GitHub repo). It is the same line as the summary, masked as the summary. Then `prs` is empty. Null when the supervisor read the list, or when it read the release of the run and the release has no previous SHA (the first release).

The report goes out once: at `op_finish`, or when the turn ends with no `op_finish`. In the second case the run fails, and the report is `failed`, with the same rule for `failedStep`. When `op_execute` still runs at the end of the turn, the report waits for the result of the steps. When a release run ends with no report, the api sets the release `failed`, with no sha and no failed step. A restart of the supervisor in the middle of a release resumes the run as for each ops run. The steps do not run again, and the report goes out at the end of the new turn.

A report that fails does not hold the end of the run, and a report that gets no answer holds it for at most 3 tries. The summary then says "The supervisor could not record the release: <error>.", and `.data/supervisor.log` has the error. The api answers 409 for two causes. When the release has its report already ("the release is …", `RELEASE_IS` in the contract), for example from the supervisor before a restart, the supervisor does not count the 409 as a failure. When the status of that release is not the status of the report, the summary says "The release has its report already: it is <status>.", and the run ends `failed`. A `failed` report keeps the run `failed`, and a `done` report against a `failed` release ends the run `failed`. The 409 "the release is not running" (the race of the write in the api) adds no line. When the run ended already ("the run is …"), the 409 is a failure, and the summary has the line. A run that ends `done` has a `done` release. When the report of `op_finish done` fails, or gets the 409 of a `failed` release, the run ends `failed`. After the line of the report, the summary then says "The run ends failed, not done: the api did not record the done release." When the supervisor cannot read the sha of HEAD, it sends no report. The summary then says "The supervisor cannot record the release: it cannot read the sha of HEAD: <error>. The api ends the release failed, with no sha and no failed step." A done release needs a sha, so `op_finish done` then ends the run `failed`, and the summary also says "The run ends failed, not done: a done release needs the sha of HEAD." In a turn with no `op_finish`, an error while the supervisor reads the end of the release also gives the line "The supervisor could not record the release: <error>."

A failed release stays where it stopped. Nothing resets, stashes, forces or rolls back. The summary gives the sha of HEAD. A release names no follow-up: the summary says to start a new release after the fix. The next release takes its follow-up and its PRs from the newest `done` release. When the files since the previous SHA change a file in `packages/runner/src` or in `packages/contract`, the summary says to run `make supervisor`, as for a pull. When these files are not known, the summary also says to run `make supervisor`. A merge that stopped after it moved HEAD, or after which git cannot read HEAD, gives no files since the previous SHA. So the summary then also says to run `make supervisor`.

## The contract version

Before each claim of an ops run, the supervisor reads `GET /health`, as the runner does: see [runner.md](runner.md#the-claim-backoff). The api reloads the contract after a checkout update, and the supervisor does not. When the `contract` of the api is not the `CONTRACT_VERSION` of the supervisor, `.data/supervisor.log` says "supervisor: the contract of this supervisor is not the contract of the api. Restart the supervisor: make supervisor". The supervisor claims also then: the ops runs restart the stack, and a stop of the claims would block the Ops page. In `WT`, the `runner` action does not restart the supervisor, so run `make supervisor` in a shell. In a project, the line says "supervisor: the contract of this supervisor is not the contract of the api. Run the runner action of the Ops page: it installs the runner package of the api, and the supervisor starts again on it".

The log says this line once. It says the line again only after a read of the same version and then a read of another version. The read has no retries, and it waits up to 5 s. When the api does not answer, answers with an error, or sends no version, the supervisor claims with no check. The log says once that the supervisor cannot read the version, and says it again only after a read that succeeds.

## Restarts and the api

When the api does not answer, the supervisor tries each api call again every 2 s until the api answers. The reads of `op_health` and of the contract version have no retries. `make up` recreates the api, and `tsx watch` restarts it after a pull. When the start of the api fails, for example because the database is not up in 60 s, `tsx watch` stops too, and compose restarts the api container: see [stack.md](stack.md). A post of a message or of an activity record that gets no answer in 5 s is the exception: it gets at most 3 tries, as in the runner (see the activity log in [runner.md](runner.md)).

When the supervisor stops, it interrupts the run of its turn. A turn that asked a question sets the run waiting instead.

The claim, the change to running, the end of a turn and its interrupt carry the ID of the supervisor process. The api refuses an end or an interrupt of a turn of another process, and an end of an interrupted run: see [runner.md](runner.md#the-runner-lease).

The change to running also carries the first wakeup of the batch. After a lost response, `patientClient` sends the change again, and the api gives the run as it is for the same wakeup and runner. Thus one turn starts. When another process acked the wakeup, the change gets 409 `the wakeup is not pending`. Then no turn starts, and the supervisor acks nothing. `.data/supervisor.log` says `<reason> <refId>: the wakeup is not pending. Run <id> does not resume for it.` The runner does the same: see [runner.md](runner.md#the-runner-lease).

When the supervisor crashes, its run stays running with no heartbeat. The next supervisor interrupts an ops run after 3 missed heartbeats (90 seconds). The `runner-restarted` wakeup of the interrupt resumes the run, and the restart turn also gets the pending answers of the run. A run with an open question gets no restart turn: the supervisor sets it waiting, and the answer resumes it. The supervisor does not interrupt an ops run that its contract cannot read, and the wakeups of that run stay pending until the run reads: see [runner.md](runner.md#a-running-run-that-the-contract-cannot-read). A command that ran in the cut turn has no result in the new turn, so the run then fails with the state that `op_health` reads.

A run with no Agent SDK session has no turn to resume. Example: the supervisor tried a claim again after the api claimed the run, and no turn started. Then the supervisor starts a new turn with the prompt of the action. The note of `op_execute` in the messages of the watch keeps the command to one run.

A user message in an ops watch does not go to the agent. The agent reads only the answers to its questions.
