# 0032. Each team has its own devcontainer, runner and target repo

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
repo. The devcontainers run side by side on the host Docker. The api, the store, the web app and
the tailnet address stay in the watchtower devcontainer.

| Point | Decision |
| -- | -- |
| Layout | One devcontainer for each team, side by side on the host Docker. The watchtower devcontainer keeps the api, the web app, the db, its supervisor, the runner of `WT` and the DinD for the `WT` stacks. A project devcontainer has the runner and the supervisor of its team, and its own DinD. No container gets the host Docker socket. |
| Reach the api | Over a user-defined Docker bridge network that the devcontainers join by name, or over the tailnet. `initializeCommand` makes the network, and `runArgs` has `--network <name>`. See [containers.dev](https://containers.dev/implementors/json_reference/) and [Docker bridge](https://docs.docker.com/engine/network/drivers/bridge/). |
| Layout in a devcontainer | The same as the watchtower devcontainer: `/workspace` is the checkout of the user. The supervisor runs there and does the ops actions (deploys) of ADRs 0017 and 0023 on it. The runner works in a clone at `repos/<name>` (`WATCHTOWER_REPO`). |
| Map of team to repo | Each devcontainer sets `WATCHTOWER_TEAM` and `WATCHTOWER_REPO`. There is no central map. The runner reports its team and its GitHub repo to the api. The teams of the api are the teams that have a runner report, not a fixed enum. |
| Lease and report | One runner lease and one runner report for each team: claim stop, usage limit, checkout report, disk, contract version. A second runner of the same team waits, as now. |
| Scope of a runner | A runner claims, resumes, holds and stale-checks only the runs of the watches of its team. It syncs Linear, makes Jev hints and runs the PR flow (merged PRs, merge runs, merge verdict, auto-merge, publish check) only for its team and repo. Only the runner whose repo is Watch Tower records release checks and starts check runs (ADRs [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) and [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md), `recordsChecks`). |
| Team of a watch | The key of its issue sets the team when the watch starts. The team does not change, also when the issue moves to another team. A chat gets the team that the user picks at the start, `WT` by default, from the teams that have a runner report. `POST /watches/:id/issue` takes only an issue of the team of the watch. |
| Ops | An ops run has the team of its supervisor. A supervisor claims only the ops runs of its team. At most one ops run is active for each team. The actions stay as ADRs 0017 and 0023 say, on the `/workspace` of their devcontainer. |
| Runner package | A devcontainer feature installs the runner and the supervisor. When the contract of the api changes, the version check stops the claims of an older runner (`CONTRACT_STOP`) until its `runner` action. |
| Primary checkout | One for each runner, so ADRs 0011, 0013 and [0019](0019-chats-are-read-only.md) stay. In them, "the runner" is the runner of the team of the watch. In ADRs 0022 and [0031](0031-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md), `<repo>` is the repo of each runner. The sweep, the snapshot, the disk hold and `make prune` act only in their own dockerd. |
| Target repo | It has `make worktree` (with `NAME`, `BRANCH`, `BASE`). `make up`, `make down` and `make prune` are optional. A repo with no `up` has no stack and no stack report. WT-429 writes the full contract. |
| Process profile | The `profile` key, `full` or `light`, in `watchtower.yaml` at the root of the checkout that runs the runner (the `/workspace` of the devcontainer), as for the other settings (ADR 0013). WT-430 picks the steps of `light`. |
| Tokens | The `.env` of each devcontainer has a `GH_TOKEN` for its one repo and a `LINEAR_TOKEN` for its one team. A Linear API key can be limited to some teams ([Linear docs](https://linear.app/docs/api-and-webhooks)). All devcontainers share one `WATCHTOWER_TOKEN`. A token for each team is an extraction. |
| New team with no runner | Nothing syncs its issues, so it has no sightings and no watches. The chat picker does not list it. The team gets a devcontainer to join. |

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
2. WT-426, rewrite: contract and api. The team of a watch, of a runner and of an ops run. A
   lease and a report for each team. Claim, wakeups and stale check by team. A chat starts with
   a team.
3. WT-427, rewrite: the runner works only for its team (`WATCHTOWER_TEAM`): claim, sync, hints,
   PR flow and reports. The jobs only for `WT` run only in the `WT` runner. This replaces "runs in
   the repo of the watch".
4. WT-428: cancel. Each runner has one primary checkout. A chat goes to its runner through the
   claim filter.
5. New: the supervisor works only for its team.
6. New: a template for a project devcontainer: the runner feature, the shared network, the `.env`
   keys, the `repos/<name>` clone and the Claude login.
7. WT-429: stays (the contract of a target repo).
8. WT-430: stays, with the profile in the `watchtower.yaml` of the project.
9. WT-431, change: a team picker for chats, and one line on the Dashboard and the Ops page for each
   team runner: lease, claim, checkout, version, disk. The team and the repo on the sightings and
   the watches.
10. WT-432, change: make the Nest Scout devcontainer. Do not clone Nest Scout into `repos/` of the
    watchtower devcontainer.

Out: a watch, a run or a PR over two or more repos.

## Consequences

- A run of one team cannot read the `.env` of another project, prune its stacks or fill its disk.
- Each devcontainer needs the Claude login (a bind mount of `~/.claude`), its own `.env` and the
  runner feature.
- `make runner`, the supervisor, the release and the version check run in each devcontainer.
- The disk hold, `make prune` and the stack sweep run in each devcontainer.
- The GitHub and Linear tokens of a runner reach only its repo and its team.
  [ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) stays for each runner.
- A runner of an older contract claims nothing until its devcontainer runs the `runner` action.
- A watch stays with its team. An issue that moves to another team keeps its old watch on the
  runner of the old team.

## Related

- ADRs: [0010](0010-the-runner-reports-the-stacks-of-its-runs.md),
  [0011](0011-chats-run-in-the-primary-checkout.md),
  [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0022](0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md),
  [0031](0031-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md).
- Issues: WT-424 (epic), WT-425 (ADR), WT-426, WT-427, WT-428, WT-429, WT-430, WT-431, WT-432,
  WT-436.
