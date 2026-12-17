# Watch Tower

Web app, API and agent runner for the decision loop in [ADR 0002](docs/adrs/0002-watch-tower-web-app-is-the-decision-surface.md).
The stack is TypeScript ([ADR 0005](docs/adrs/0005-watch-tower-is-full-typescript.md)). The store is Postgres ([ADR 0014](docs/adrs/0014-the-api-store-is-postgres.md)).

## Packages

| Package | What | Port |
|---|---|---|
| `packages/contract` | zod schemas and the typed API client. The other packages use it. | |
| `packages/api` | HTTP API (Hono) and the Postgres store (drizzle, `pg`) | 8100 |
| `packages/web` | Web app (React, Vite): Dashboard, inbox (Routing, Questions, Extractions, Asks), Events, Process, watches (Scoping, Dev, Handoff, Chats, Done), issue page | 4800 |
| `packages/runner` | Claims runs and starts and resumes their agents with the `watchtower` tools and the read-only Linear tools | |
| `specs/quint` | Quint models of the process, checked by the simulator: [specs/quint/README.md](specs/quint/README.md) | |

## Run

On the host, copy `.devcontainer/.env.example` to `.devcontainer/.env` and set `GH_TOKEN` and `LINEAR_TOKEN`. Then:

```sh
make rebuild  # remove the devcontainer and build it again from .devcontainer/
make shell    # open a bash shell in the devcontainer, start it when it is down
```

In the devcontainer:

```sh
make up       # start or restart: the database, api, web and browser in compose, then the runner, and the supervisor when it does not run. Exceptions: docs/worktrees.md
make status   # the compose services with their health, the runner pid or "runner: not running", and the same for the supervisor
make logs     # follow .data/runner.log
make runner   # restart the runner only. It works for the team of WATCHTOWER_TEAM, WT by default: docs/runner.md
make supervisor  # restart the supervisor of the ops runs: docs/supervisor.md
make install  # locked pnpm install --frozen-lockfile in this checkout
make down     # stop the runner, then remove the containers, their anonymous volumes and the network of the stack. Exceptions: docs/worktrees.md
make prune    # run packages/runner/bin/prune: remove the containers stopped more than PRUNE_AGE ago (default 72h), the older build cache and the unused anonymous volumes
make host-check  # for each host model service (WHISPER_URL, LLM_URL): reachable, unreachable or not set
make worktree NAME=<name>  # a worktree with its own branch and stack
make skills   # write the skills and bindings of the WT bundle into this checkout: AGENTS.md
make bundle-export  # write the current WT bundle to .bundles/wt.json, for the seed of a new stack: docs/stack.md
make bundle-import  # write bundles/starter/ as a new version of the WT bundle. FORCE=1 replaces a version in use: docs/stack.md
```

Open http://localhost:4800. On a new install, `make up` writes the starter bundle (`bundles/starter/`) as version 1 of the `WT` bundle. It holds only the skills of the runs. A person edits the bundle in the web app at `/bundles/wt`. A change to `bundles/starter/` reaches a new store with the seed, and a bundle that has a version only with `make bundle-import` ([docs/stack.md](docs/stack.md)).

For the details, see:

- [docs/stack.md](docs/stack.md): the database, compose only, `pnpm dev:api` and `pnpm dev:web`, the API token.
- [docs/worktrees.md](docs/worktrees.md): worktrees, their stacks, and a run of the runner.
- [docs/runner.md](docs/runner.md): the runner, its team, its env and the settings of its team (the settings page of the web app).
- [docs/supervisor.md](docs/supervisor.md): the supervisor, the ops actions and the ops agent.
- [docs/events.md](docs/events.md): the stream of changes at `GET /events`.
- [docs/migrations.md](docs/migrations.md): a change to the schema.
- [docs/host-services.md](docs/host-services.md): the models (Whisper, the local LLM) on the host.

## Check

```sh
pnpm typecheck
make test
```

`make test` runs `pnpm test` without the state of make in its env: use it in place of `pnpm test`. `pnpm test` runs the vitest tests of the packages, then the shell tests (`scripts/test-shell`). [docs/ci.md](docs/ci.md) gives the caps of the two parts and their variables.

CI runs the same checks on each PR and each push to `main`. See [docs/ci.md](docs/ci.md).

## Docs

- [docs/stack.md](docs/stack.md), [docs/worktrees.md](docs/worktrees.md), [docs/runner.md](docs/runner.md), [docs/events.md](docs/events.md), [docs/migrations.md](docs/migrations.md), [docs/ci.md](docs/ci.md)
- [docs/adrs/](docs/adrs/): the decisions.
- [AGENTS.md](AGENTS.md): the conventions for agents.
- [GLOSSARY.md](GLOSSARY.md): the names of Watch Tower.
