# 0033. Each team has its own devcontainer, runner and target repo

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves the runner settings to the store (Runner package row), and [ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md) makes the bundle of a team its process profile (Process profile row).

[ADR 0037](0037-a-chat-takes-no-issue.md) removes `POST /watches/:id/issue`, and with it the team check of the link.

[ADR 0038](0038-a-chat-is-its-own-entity-not-a-watch.md) makes a chat its own entity. A chat has its own `team`, set at the start. The runner of a team also claims, resumes, holds and stale-checks the chat runs of the chats of its team. In ADRs 0011, 0013, 0019 and this ADR, "the runner" of a chat is the runner of the team of the chat.

[ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md) makes the Dashboard the start page. The Dashboard shows the open count of each inbox page. The Dashboard and the Ops page show one runner row for each team.

The web app shows one team at a time (WT-874). The team is the first path segment. Only the open question counts and the runner health dots of the switcher cross teams. The Dashboard and the Ops page show the runner row of the current team only. This replaces "one runner row for each team" in this ADR. The team of the URL replaces the team pickers of the Ops page and of the start of a chat (WT-1000): a chat gets the team of the URL, and the Ops page acts on the team of the URL.

Status: accepted
Date: 2026-11-10

## Context

Watch Tower has one runner over one target repo (`WATCHTOWER_REPO`). ADRs
[0011](0011-chats-run-in-the-primary-checkout.md),
[0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
[0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) and
[0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md) use this
model. The api holds one runner lease for the whole store (`routes/runner.ts`, WT-436).

WT-424 adds other projects, each with its own Linear team and GitHub repo. The agent of a run
works in the toolchain, `make up` and `.env` of its project. The GitHub and Linear tokens cover one
repo and one team. Each dockerd has its own address pool.

## Decision

Each team has its own devcontainer, with its own runner, its own supervisor and its own target
repo. The devcontainers run side by side on the host Docker. The api, the store and the web app
stay in the watchtower devcontainer. Tailscale serve runs on the host, and the host port that it
exposes to the tailnet points to the web app of the watchtower devcontainer.

| Point | Decision |
| -- | -- |
| Layout | One devcontainer for each team, side by side on the host Docker. The watchtower devcontainer keeps the api, the web app, the db, its supervisor, the runner of `WT` and the DinD for the `WT` stacks. A project devcontainer has the runner and the supervisor of its team, and its own DinD. No container gets the host Docker socket. |
| Reach the api | Over a user-defined Docker bridge network that the devcontainers join by name, or over the tailnet, through `/_api` of the web app: a runner sets `WATCHTOWER_API_URL` to `<host>/_api`. The team key is the first path segment of the web app, so the proxy has a prefix that no lowercase team key can have. `initializeCommand` makes the network, and `runArgs` has `--network <name>`. See [containers.dev](https://containers.dev/implementors/json_reference/) and [Docker bridge](https://docs.docker.com/engine/network/drivers/bridge/). |
| Layout in a devcontainer | The same as the watchtower devcontainer: `/workspace` is the checkout of the user. The supervisor runs there (see Ops). The runner works in a clone of the repo of its team: `WATCHTOWER_REPO` when it is set, else `$WATCHTOWER_HOME/repos/<name>` of the repo of its team token. With a team token and no `WATCHTOWER_REPO`, the runner clones the repo there at its start. |
| Map of team to repo | The team token of a devcontainer gives its team and its repo ([docs/team-tokens.md](../team-tokens.md)). `WATCHTOWER_TEAM` and `WATCHTOWER_REPO` are optional overrides, and `WATCHTOWER_TEAM` must be the team of the token. A devcontainer with the global token sets both keys. There is no central map. The team key is not the Linear team key: the `linear_team` setting ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) names the Linear team of the team, and two teams can have the same Linear team. The runner reports its team and its GitHub repo to the api. The teams of the api are the teams that have a runner report, not a fixed enum. |
| Lease and report | One runner lease and one runner report for each team: claim stop, usage limit, checkout report, disk, contract version. A second runner of the same team waits, as now. |
| Scope of a runner | A runner claims, resumes, holds and stale-checks only the runs of the watches of its team. It syncs Linear, makes Jev hints and runs the PR flow (merged PRs, merge runs, merge verdict, auto-merge) only for its team and repo. The runner of the team of an extraction files it and makes its Jev hint, not the runner of the team of the watch: the api gives the file-extraction wakeup to the runner of `extraction.team`. `record_extraction` offers only the teams that have a runner report. Only the runner of the `WT` team records release checks, starts check runs (ADRs [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) and [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)) and runs the publish check ([ADR 0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md)). The rule reads the team of the runner (`WATCHTOWER_TEAM` or the team token), not `recordsChecks`: with an install by the devcontainer feature, the checkout of the runner code is not the Watch Tower repo. |
| Team of a watch | The team of the row of its issue sets the team when the watch starts. The sync of a team writes the team of each row, and the api reads the team of a key only from its row, not from the prefix of the key. With no row, the team of the request sets it: the team of the body, the `team` query, or the team token, in that order. With none, the start gets 400. When the sync of a team writes a key whose row or open watch is of another team, the key moves to the new team (a takeover): its open watch ends as for a moved issue. The remove of a team deletes only the rows of that team. These two rules let two teams share one Linear team, each with its own `linear_project`. A sighting keeps its own team, so a decided sighting keeps its team after its row goes. Each write of the row by the sync of a team gives the sightings of the key the team of the row, so the remove and the write of a move give the same rows in either order. When the issue moves to another team, or Linear deletes it, its open watch ends: it gets no new runs, and its active run stops. The runner of the new team syncs the issue as a new issue, and the user starts a new watch there. With `linear_project`, an issue that leaves the project, or that a change of the project leaves out, is gone in the same way: its open watch ends. A chat gets the team that the user picks at the start, `WT` by default, from the teams that have a runner report. |
| Ops | `POST /ops` takes a team, and the Ops page picks it. The api keeps one supervisor report and heartbeat for each team. A supervisor claims only the ops runs of its team. At most one ops run is active for each team. The supervisor of a project devcontainer has one ops action, `runner`: it installs the runner package again at the contract version of the api and starts the runner again. After its ops run ends, the supervisor starts again on the new package. `pull` (with its `make install`), `up` and `release` (ADRs [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) and [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md)) exist only for `WT`, on the `/workspace` of the watchtower devcontainer. The publish check, the release checks and the check runs also exist only for `WT`. |
| Runner package | In a project devcontainer, a devcontainer feature installs the runner and the supervisor, and the `postStartCommand` of the feature starts them. The watchtower devcontainer runs the runner and the supervisor from its `/workspace` checkout, as [ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) says: `runner` is `make runner`, and `pull` and `release` update the code. The runner reads the settings of its team (`WATCHTOWER_TEAM` or the team token) from the api ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)), not from a file at `/workspace` or at the install path of the package. The runner package carries the docker prune, and the disk hold of each devcontainer runs it. When the contract of the api changes, the version check stops the claims of an older runner (`CONTRACT_STOP`). In `WT`, the stop lasts until the supervisor runs the `runner` action. In a project devcontainer, a supervisor in the loop, from a package, installs the package of the api itself, with no ops run, when the api gives another contract or another digest and no run of the team runs. It starts the runner again on it only when no run of the team runs. The `runner` action installs and starts the runner in one ops run, also while runs of the team run: it drains the runner of the team with no question before the restart. After either install, the supervisor starts again on the new package. |
| Primary checkout | One for each runner, so ADRs 0011, 0013 and [0019](0019-chats-are-read-only.md) stay. In them, "the runner" is the runner of the team of the watch. In ADRs [0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md) and [0032](0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md) (worktree stacks), `<repo>` is the repo of each runner. The sweep, the snapshot, the disk hold and its prune act only in their own dockerd. |
| Target repo | It has `make worktree` (with `NAME`, `BRANCH`, `BASE`), and `make up` and `make down` both or neither. A repo with no `up` and no `down` has no stack and no stack report. A partial set of targets fails each run in a worktree before `make worktree`. [docs/target-repo.md](../target-repo.md) gives the full contract. |
| Process profile | The process profile of a team is its bundle in the store ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md), Process profile row). A `light` team gets a bundle with fewer steps. The shape of a handoff run is a pick of the runner for each run ([ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md), handoff shapes). WT-430 picks the steps of the `light` bundle. |
| Tokens | The `.env` of each devcontainer has a `GH_TOKEN` for its one repo and a `LINEAR_TOKEN` for its one team. A team can watch one Linear project of its Linear team: the `linear_project` setting ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) limits the sync, the claims and the new issues of the runner to the project, and the `linear_team` setting names the Linear team when its key is not the team key. A Linear API key can be limited to some teams ([Linear docs](https://linear.app/docs/api-and-webhooks)). The api issues a team token for each team: the token carries the team, and acts only for its team on the routes that take a team, on the routes by ID and on a row ID in the body. The team of an issue key is the team of its row. The runner reads the GitHub repo from the `origin` of the checkout of the project ([docs/team-tokens.md](../team-tokens.md)). The api stores only the sha256 of a team token. The web proxy and the `WT` runner use the global `WATCHTOWER_TOKEN` of the api. Only the global token makes and revokes team tokens. A run cannot make or revoke a team token: the make and the revoke are in `createTokenWriter`, and only the web app uses it. The api gives 403 to a make or a revoke with the headers of the overseer. |
| Delete of a team | `DELETE /teams/:team` deletes a team. It revokes the tokens of the team, which stay in the token list, and removes the issue rows of the team (by `issues.team`) with their blockers, status spans and sightings, the sightings of the team (by `sightings.team`) also when their issue has no row, the issue sync rows, the bundle link, the settings versions ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)), the runner report, the lease log and the checkout, disk, stacks and supervisor reports, in one write. With no runner report, the team leaves the teams of the api. The done watches, the runs, the closed chats and their rows stay as history. While the team has no runner report, the reopen of its done watch and the open of its closed chat give 400, as the start of a watch or a chat. The api gives 409 while the team has live work: a runner lease that has not expired, a watch that is not done, a chat that is not closed, a queued or running run of a watch or a chat of the team, or an extraction into the team that waits to file. The checks run in the write of the delete. `WT` cannot be deleted (400). Only the global token with no headers of the overseer deletes a team ([ADR 0040](0040-the-overseer-marks-its-writes.md)). The delete is in `createTeamWriter`, and `createClient` has no delete, so a run cannot delete a team. After the delete, the same key can start again: a new token and a new runner report make it a team of the api again. |
| New team with no runner | Nothing syncs its issues, so it has no sightings and no watches. The start of a watch of the team gives 400, also for a watch with an issue, while the team has no runner report. The chat picker does not list it. To add the team, make a devcontainer for it. |

Rejected:

- Docker in Docker two levels deep: overlay on overlay falls back to vfs, each level keeps its
  own image and build cache, and privileged containers in privileged containers add cgroup and
  permission edge cases.
- A central runner that uses `docker exec`: it needs the host socket, and it must proxy the stdio
  and the tools of the agent.
- A map in the store or in one central config file: a runner needs the repo, the tokens and the
  toolchain of its devcontainer, so the devcontainer is the source.

### Sub-issues of WT-424

1. WT-425: this ADR.
2. WT-426, rewrite: contract and api. The team of a watch, of a runner and of an ops run.
   `POST /ops` takes a team. A lease, a runner report and a supervisor report for each team.
   Claim, wakeups and stale check by team. At most one active ops run for each team. A chat
   starts with a team. The file-extraction wakeup goes to the runner of `extraction.team`, and
   `record_extraction` offers only the teams that have a runner report. When an issue moves to
   another team, or Linear deletes it, its open watch ends and its active run stops. The watch and
   its runs keep the previous key. The user cannot reopen the watch of an issue that moved: the
   store has no row of its key, and the issue has the key in its previous keys.
3. WT-427, rewrite: the runner works only for its team (`WATCHTOWER_TEAM`): claim, sync, hints,
   PR flow, reports and the filing of the extractions of its team. The release checks, the check
   runs and the publish check run only in the runner of the `WT` team, by `WATCHTOWER_TEAM`. This
   replaces `recordsChecks` and "runs in the repo of the watch". The docker prune moves into the
   runner package. Today it is `make prune` of the Makefile at the root of the repo, and
   `cliCheckout()` of `disk.ts` runs it. The disk hold of each devcontainer runs the prune from
   the runner package.
4. WT-428: cancel. Each runner has one primary checkout. A chat goes to its runner through the
   claim filter.
5. New: the supervisor works only for its team. It reports with its team and claims only the ops
   runs of its team. In a project devcontainer, it has only the `runner` action: it installs the
   runner package again at the contract version of the api and starts the runner again. After its
   ops run ends, the supervisor starts again on the new package.
6. New: a template for a project devcontainer: the devcontainer feature that installs the runner
   package, with its `postStartCommand`, the shared network, the `.env` keys, the `repos/<name>`
   clone and the Claude login.
7. WT-429: stays (the contract of a target repo).
8. WT-430: stays, with the profile as the bundle of the team
   ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)).
9. WT-431, change: a team picker for chats and for the ops runs of the Ops page. One line on the
   Dashboard and the Ops page for each team runner: lease, claim, checkout, version, disk. The
   team and the repo on the sightings and the watches.
10. WT-432, change: make the Nest Scout devcontainer. Do not clone Nest Scout into `repos/` of the
    watchtower devcontainer.

Out: a watch, a run or a PR over two or more repos.

## Consequences

- A run of one team cannot read the `.env` of another project, prune its stacks or fill its disk.
- Each devcontainer needs the Claude login (a bind mount of `~/.claude`) and its own `.env`. Each
  project devcontainer also needs the runner package. The watchtower devcontainer runs the runner
  and the supervisor from its `/workspace` checkout.
- The runner, the supervisor and the version check run in each devcontainer. A release, its
  publish and its checks run only for `WT`, in the watchtower devcontainer.
- The disk hold, the prune of the runner package and the stack sweep run in each devcontainer.
- The GitHub and Linear tokens of a runner reach only its repo and its team.
  [ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) stays for each runner.
- A runner of an older contract claims nothing until it starts again on the contract of the api: in `WT` through the
  `runner` action, in a project devcontainer through the `runner` action, or through the install of the supervisor
  when no run of the team runs.
- A request with a team token acts only for the team of its token: another team gets 403. The api checks the team on
  the routes that take a team, on the routes by ID, and on a row ID in the body ([team-tokens.md](../team-tokens.md)).
- A watch stays with its team. When its issue moves to another team or Linear deletes it, the
  watch ends, because the runner of the old team cannot read or write the issue in Linear. The user can start a new watch
  of the issue in its new team.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0011](0011-chats-run-in-the-primary-checkout.md),
  [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0019](0019-chats-are-read-only.md),
  [0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md),
  [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md),
  [0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md) (handoff shapes),
  [0032](0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md)
  (worktree stacks),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md) (process profile),
  [0036](0036-the-store-holds-the-runner-settings-of-each-team.md) (runner settings).
- Issues: WT-424 (epic), WT-425 (ADR), WT-426, WT-427, WT-428, WT-429, WT-430, WT-431, WT-432,
  WT-436, WT-990 (the team and the repo of a team token), WT-1017 (the team check on the routes by ID), WT-1081 (the delete of a team).
