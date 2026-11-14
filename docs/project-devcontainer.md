# The devcontainer of a project

Each team has its own devcontainer, with its own runner, supervisor and target repo
([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). The api, the store and the web
app stay in the watchtower devcontainer. The template of a project devcontainer is
`devcontainer/project/.devcontainer`.

## Make it

1. Start the watchtower devcontainer first: its api serves the runner package.
2. In the Watch Tower checkout, run `scripts/project-devcontainer <project checkout>`. It copies the template into the
   `.devcontainer/` of the project. A file that the project has already stays. The feature `watchtower-runner` is
   copied again each time, with the bin of the runner package.
3. Add `.devcontainer/.env` and `.devcontainer/.claude.json.seed` to the `.gitignore` of the project.
4. Copy `.devcontainer/.env.example` to `.devcontainer/.env`, and set its keys (below).
5. Open the project in its devcontainer.

## The parts of the template

| Part | What it does |
| -- | -- |
| The shared network | `initializeCommand` makes the Docker network `watchtower-shared` when it does not exist, and `runArgs` has `--network watchtower-shared`. The watchtower devcontainer joins it with the alias `watchtower`, so the api is at `http://watchtower:8100` (`WATCHTOWER_API_URL` of `containerEnv`). |
| The feature `watchtower-runner` | Installs the bin `watchtower`. Its `postStartCommand`, `watchtower start`, installs the runner package of the api and starts the runner and the supervisor. See [docs/runner-package.md](runner-package.md). |
| `.env` | `.devcontainer/.env`, passed with `--env-file`. |
| The clone | `post-create.sh` runs `repos.sh`: it clones the `origin` of `/workspace` into `WATCHTOWER_REPO`, `/workspace/repos/<name>`. `repos/` is a Docker volume. |
| The Claude login | `~/.claude` of the host is bind-mounted, and `post-create.sh` seeds `~/.claude.json` from the snapshot of `initializeCommand`. It also installs Claude Code. |
| Docker | Its own docker-in-docker, with the address pool `10.201.0.0/16`. |

## The keys of `.env`

| Key | Value |
| -- | -- |
| `GH_TOKEN` | A GitHub token for the repo of the project only. |
| `LINEAR_TOKEN` | A Linear API key for the team of the project only. |
| `WATCHTOWER_TOKEN` | The `WATCHTOWER_TOKEN` of the `.env` of the watchtower devcontainer. Empty when the api has no token. |
| `WATCHTOWER_TEAM` | The key of the Linear team, for example `NS`. |
| `WATCHTOWER_REPO` | `/workspace/repos/<name>`. |

Rebuild the container after a change of `.env`.

## The watchtower devcontainer

Its `initializeCommand` makes the network `watchtower-shared` too, and its `runArgs` join it with
`--network-alias watchtower`. The api of its compose stack publishes port 8100 on the devcontainer, so the other
devcontainers on the network reach it at `http://watchtower:8100`.
