# 0017. The web app starts three fixed ops actions through a supervisor

[ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md) adds a fourth action, `release`.
[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own supervisor and ops runs.
[ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md) lets the pull merge into local commits.
[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves the runner settings to the store.
[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) adds the tool `op_resolve`.

Status: accepted
Date: 2026-10-28

## Context

The user keeps a console open on the devcontainer to restart the runner, to pull `main` into
the checkout that runs the runner, and to start the stack.

[ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md) says that nothing in Watch Tower
starts or stops a stack. [ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md)
keeps the restart of the runner manual until the runner can recover the runs that a restart
stops. The runner recovers these runs.

The runner cannot restart itself or the stack. The api runs in a container with no Docker
access.

## Decision

The web app has one button for each of three fixed actions: `runner`, `pull` and `up`. Each
action has one fixed command. The command runs in the checkout that runs the runner.

Each button press makes a run of the kind `ops` in a new watch with no issue. Only `POST /ops`
makes an ops run. At most one ops run is active at a time. An ops watch takes no other run, no
issue and no user message.

A supervisor process runs the ops runs. It runs in the checkout, outside the runner and outside
compose. It claims the ops runs and their wakeups, and it does the stale-heartbeat check for
them. The runner never claims an ops run. The supervisor reads the lease of the runner but does
not take it. The supervisor reports to the api each minute. With no current report, the web app
disables the buttons.

The agent of an ops run has only fixed tools: `op_check`, `op_execute`, `op_health`,
`ask_question` and `op_finish`. It has no Bash, file, `Agent`, `Skill`, Linear or GitHub tools.
It reads only the answers to its questions. So no route and no chat message can run a command
that is not on the list. `op_execute` runs the command of the action at most once, and it refuses
when a condition of the action fails.

The pull never resets, stashes or forces. Each pull step has a timeout. After a step stops, the
facts of the pull come from HEAD, not from the exit code. When the changed files are not known,
the follow-up is `up`. The supervisor removes only an index lock that its own timed-out merge
left.

`runner` and `up` drain the runner of the team before the restart, so the running runs stop at a
safe point.

An ops run does not start another action. A pull names the follow-up action from the files that it
changed, and the user presses its button. The restart of the supervisor after a run is not an
action.

Rejected:

- A pty or a free-text command in the web app: it can run any command.
- An agent with Bash: a prompt or a chat message can make it run any command.
- A new op store: a run already has a watch, a timeline, questions and wakeups.
- Docker access for the api: a route bug can then stop any stack, also the stack of the api.

## Consequences

- The web app can start the stack and restart the runner. This changes ADR 0010 and ADR 0013 for
  these actions only.
- The supervisor also calls Docker, so the runner is not the only part that calls Docker.
- `make up` can recreate the api. The supervisor tries its api calls again until the api answers.
- A restart cuts the runs that do not stop at a safe point before the drain ends.
- When the supervisor does not run, the user starts it in a console.
- A pull needs no shell command, but some changes take effect only after the `runner` or `up`
  action.
- A new action, or a change to the tools of the ops agent, needs a new ADR.

## Related

- [ADR 0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md).
