# The devcontainer of a project

Each team has its own devcontainer, with its own runner, supervisor and target repo
([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). The api, the store and the web
app stay in the watchtower devcontainer. The template of a project devcontainer is
`devcontainer/project/.devcontainer`.

## Make it

1. Start the watchtower devcontainer: its api serves the runner package.
2. Make the team in the New team section of `/wt/settings` ([team-tokens.md](team-tokens.md#the-teams)). Then make its
   token at `/<team>/settings/tokens`: the Team field lists only the teams that you made. A runner of a team with no
   row gets 400 `no team <T>`.
3. Optional: set `linear_team` or `linear_project` at `/<team>/settings` ([runner.md](runner.md#the-settings-of-the-team)).
4. Run `scripts/project-devcontainer <project checkout>`. It copies the template into `.devcontainer/` of the project,
   and keeps a file that is there already. It always copies the feature `watchtower-runner` again. It adds
   `.devcontainer/.env` and `.devcontainer/.claude.json.seed` to the `.gitignore` of the project. To update an old
   template, first remove all files of `.devcontainer/` except `.env`.
5. Copy `.devcontainer/.env.example` to `.devcontainer/.env`, and set its keys (below).
6. When the api port is not 8100, set it in `WATCHTOWER_API_URL` of `containerEnv` (below).
7. Open the project in its devcontainer.
8. Give the team a bundle at `/<team>/settings/bundles`. `make up` seeds one only for `WT`, and a run with no bundle
   fails. The switcher goes to the page also before the first report of the runner of the team.

## The parts of the template

| Part | What it does |
| -- | -- |
| The shared network | `initializeCommand` makes the Docker network `watchtower-shared` when it does not exist, and `runArgs` has `--network watchtower-shared`. The watchtower devcontainer joins it with the alias `watchtower`, so the api is at `http://watchtower:8100` (`WATCHTOWER_API_URL` of `containerEnv`). |
| The feature `watchtower-runner` | Installs the bin `watchtower`. Its `postStartCommand`, `watchtower start`, installs the runner package of the api and starts the runner and the supervisor. See [docs/runner-package.md](runner-package.md). |
| `.env` | `.devcontainer/.env`, passed with `--env-file`. |
| The clone | `post-create.sh` runs `repos.sh`. When `WATCHTOWER_REPO` is set, `repos.sh` clones the `origin` of `/workspace` into it, `/workspace/repos/<name>`. With a team token and an empty `WATCHTOWER_REPO`, `repos.sh` makes no clone: the runner clones the repo into `$WATCHTOWER_HOME/repos/<name>` at its start. `repos/` is a Docker volume. |
| The home of the runner | `~/.watchtower`, the default `WATCHTOWER_HOME` of the runner, is a Docker volume. So the clone of the runner and the worktrees of open watches survive a rebuild. `repos.sh` gives `repos/` and `~/.watchtower` to the user when root owns them. |
| The Claude login | `~/.claude` of the host is bind-mounted, and `post-create.sh` seeds `~/.claude.json` from the snapshot of `initializeCommand`. It also installs Claude Code. |
| Docker | Its own docker-in-docker, with the address pool `10.201.0.0/16`. |
| The lock | `devcontainer-lock.json` locks the features from the registry to the versions of the watchtower devcontainer. The address pool needs version 2.17.0 or later of docker-in-docker. |

## The keys of `.env`

| Key | Value |
| -- | -- |
| `GH_TOKEN` | A GitHub token for the repo of the project only. |
| `LINEAR_TOKEN` | A Linear API key for the Linear team of the team only: the Linear team of the `linear_team` setting of the team, else the Linear team whose key is the team key ([runner.md](runner.md#the-settings-of-the-team)). At its start and before each sync, the runner checks that the key reads that Linear team, and syncs no issues while it does not ([runner.md](runner.md#the-check-of-the-linear-team)). When the team watches one Linear project (the `linear_project` setting), the key reads that Linear team, and the sync keeps only the issues of the project. |
| `WATCHTOWER_TOKEN` | A team token of the team of the project ([team-tokens.md](team-tokens.md)), or the `WATCHTOWER_TOKEN` of the `.env` of the watchtower devcontainer. Empty when the api has no token. |
| `WATCHTOWER_TEAM` | The key of the Watch Tower team, for example `NS`. The store, the claims and the watches use it. It is not always the key of the Linear team: a team `NS` whose issues are in the Linear team `DEV` sets `linear_team` to `DEV`, and the runner reads its issues from `DEV`. With a team token, it can stay empty. When it is set, it must be the team of the token. |
| `WATCHTOWER_REPO` | `/workspace/repos/<name>`. `repos.sh` of `post-create.sh` clones into it, and exits 1 when it is not a path in `/workspace/repos/`. With a team token, it can stay empty: the runner clones the repo into `$WATCHTOWER_HOME/repos/<name>`. With the global token or no token, it is required: `repos.sh` exits 1 when it is empty. |

The runner and the supervisor read the team from a team token, and the repo from the `origin` of the checkout that
`watchtower start` runs in, with no `WATCHTOWER_TEAM` and no `WATCHTOWER_REPO`
([runner.md](runner.md#the-team-and-the-repo-with-a-team-token)). So with a team token, the template needs only
`WATCHTOWER_API_URL` and the token: `WATCHTOWER_TEAM` and `WATCHTOWER_REPO` can stay empty. With the global token, both
are required. `containerEnv` gives `WATCHTOWER_API_URL`. The template sets `WATCHTOWER_WORKSPACE` to `/workspace`, so
`.data/` stays there.

Rebuild the container after a change of `.env`.

## The bin `watchtower` from the api

A project can get the bin `watchtower` of the current runner package with one `curl`, with no checkout of Watch Tower:

```sh
curl -fsS -H "Authorization: Bearer $WATCHTOWER_TOKEN" -o /usr/local/bin/watchtower "$WATCHTOWER_API_URL/runner-bin"
chmod 755 /usr/local/bin/watchtower
```

The `ETag` of `GET /runner-bin` is the digest of the package, the `digest` of `GET /health`. So a project can tell a bin
of an older package. See [docs/runner-package.md](runner-package.md). The feature `watchtower-runner` of the template
still copies the bin.

## The watchtower devcontainer

Its `initializeCommand` makes the network `watchtower-shared` too, and its `runArgs` join it with
`--network-alias watchtower`. The api of its compose stack publishes its port on the devcontainer, so the other
devcontainers on the network reach it at `http://watchtower:8100`.

The port is the `WATCHTOWER_API_PORT` of the `.env` of its primary checkout, 8100 by default. When it is not 8100, set
`WATCHTOWER_API_URL` of `containerEnv` in the `devcontainer.json` of each project, for example
`http://watchtower:8200`. A key of `.devcontainer/.env` does not win over `containerEnv`. `scripts/project-devcontainer`
keeps the `devcontainer.json` of a project, so the change stays.
