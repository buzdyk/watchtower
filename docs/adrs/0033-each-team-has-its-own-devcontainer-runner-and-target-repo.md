# 0033. Each team has its own devcontainer, runner and target repo

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

Status: accepted
Date: 2026-11-10

## Context

Watch Tower has more than one project. Each project has its own GitHub repo, toolchain, `make up`
and `.env`. A GitHub token covers one repo, and a Linear token covers one team. Each dockerd has
its own address pool.

## Decision

Each Watch Tower team has its own devcontainer, with its own runner, supervisor and target repo.
The devcontainers run side by side on the host Docker. The api, the store and the web app stay in
the watchtower devcontainer.

- **Layout.** The watchtower devcontainer holds the api, the web app, the db and the runner and
  supervisor of `WT`. A project devcontainer holds the runner and supervisor of its team and its
  own DinD. No container gets the host Docker socket.
- **Team and repo.** The team token of a devcontainer gives its team and its repo. There is no
  central map. A Watch Tower team has its own key. The settings `linear_team` and `linear_project`
  map it to a Linear team and an optional Linear project.
- **Teams of the api.** The teams of the api are the rows of the `teams` table. A person makes a
  row in the web app, and a runner does not. A team with no runner report gets no new watch and no
  new chat.
- **Scope.** Each team has one runner lease, one runner report and one supervisor report. A runner
  works only on the watches, chats and extractions of its team. Routes that keep one state for each
  team need the team.
- **Team of a watch.** The team of an issue is the team of its stored row, not the prefix of its
  key. When an issue leaves its team, its open watch ends and stays done.
- **Ops.** A supervisor claims only the ops runs of its team, one active at a time. Each team has
  releases, and its supervisor runs `release`. In a project devcontainer, the supervisor has the
  `runner` and `release` actions. `pull` and `up` exist only for `WT`.
- **Release of a project.** A release in a project devcontainer records the SHA of `origin/main`
  after `git fetch origin main`, plus the PRs and commits since the last `done` release of the
  team. It does not merge or install, has no follow-up or drain, and does not read `op_health`.
- **Numbers.** The previous SHA and the `number` of a release come from the releases of its team
  only. The tag `release-<n>` is unique in each team.
- **Checks and publish.** Each runner records the release checks and runs the check runs of its
  team. It publishes the releases of its team to its repo and to the Linear team of its team. A
  check run of a project gets no test tools: the test PR of
  [ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) exists only in the
  `WT` repo. In a project, the release SHA is the SHA of `main` in the repo, not a deploy: a check
  that needs the host ends `needs-user` with the steps. In a project repo, the GitHub release
  (tag, title, notes) does not name Watch Tower.
- **Runner package.** A project devcontainer gets the runner and the supervisor from the runner
  package, which the api serves at its contract version. An older runner claims nothing until it
  starts again on the package of the api.
- **Tokens.** A team token acts only for its team. Only a person, through the web app, makes a
  team, makes or revokes a team token, or deletes a team ([ADR 0040](0040-the-overseer-marks-its-writes.md)).
- **Delete of a team.** A person can delete a team other than `WT` at any time. The delete first
  ends the live work of the team as Watch Tower, so live work never blocks it. After the delete,
  the same key can start again.
- **Target repo.** Each target repo has `make worktree`, and `make up` and `make down` both or
  neither. See [docs/target-repo.md](../target-repo.md).

Rejected:

- Docker in Docker two levels deep: the storage falls back to vfs, and each level keeps its own
  cache.
- One central runner that uses `docker exec`: it needs the host socket.
- A map from each team to its repo in the store or in a central file: the devcontainer holds the
  repo, the tokens and the toolchain, so it is the source.
- The teams of the runner reports as the teams of the api: a new team has no page before its first
  report.
- Releases only for `WT`: a project has no record of what is on its `main` and no check after a
  merge.

Out: a watch, a run or a PR over two or more repos.

## Consequences

- A run of one team cannot read the `.env` of another project, prune its stacks or fill its disk.
- The GitHub and Linear tokens of a runner reach only its repo and its team.
- Each devcontainer needs its own `.env` and the Claude login.
- The disk hold, the prune and the stack sweep act only in the dockerd of their devcontainer.
- A release of a project does not change the checkout of its devcontainer.
- The releases, numbers and tags of two teams are separate. A release of one team does not list
  the PRs of another team.
- In the ADRs about the runner, "the runner" of a watch or a chat is the runner of its team, and
  `<repo>` is the repo of that runner.

## Related

- ADRs [0011](0011-chats-run-in-the-primary-checkout.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0019](0019-chats-are-read-only.md),
  [0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md) and
  [0032](0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md):
  the checkout and the stacks of each runner.
- ADRs [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md) and
  [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md): the ops and the releases
  of each team.
- [ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md): the bundle of a team.
- [ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md): the settings of a team.
- [ADR 0038](0038-a-chat-is-its-own-entity-not-a-watch.md): the team of a chat.
