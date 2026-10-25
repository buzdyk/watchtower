# Watch Tower

Web app, API and agent runner for the decision loop in [ADR 0002](docs/adrs/0002-watch-tower-web-app-is-the-decision-surface.md).
The stack is TypeScript ([ADR 0005](docs/adrs/0005-watch-tower-is-full-typescript.md)). The store is SQLite.

| Package | What | Port |
|---|---|---|
| `packages/contract` | zod schemas and the typed API client. The other packages use it. | |
| `packages/api` | HTTP API (Hono) and the SQLite store (drizzle) | 8100 |
| `packages/web` | Web app (React, Vite): dashboard, inbox (routing, questions, events), issue page, watches (in progress and done) with their chat | 4800 |
| `packages/runner` | Starts and resumes Agent SDK sessions with the `watchtower` tools and the read-only Linear tools | |

## Run

In the devcontainer:

```sh
make up       # start or restart: api and web in compose, then the runner
make status   # the compose services, and the runner pid or "runner: not running"
make logs     # follow .data/runner.log
make runner   # restart the runner only
make down     # stop the runner, then the api and the web app
```

On the host:

```sh
make rebuild  # remove the devcontainer and build it again from .devcontainer/
make shell    # open a bash shell in the devcontainer, start it when it is down
```

`make worktree NAME=<name> [BRANCH=<branch>] [BASE=<ref>]` makes `.worktrees/<name>` on its branch, with a copy of the `.env` files, its own compose project and its own API and web ports. `make up` in the worktree then runs beside the primary stack.

The runner runs detached from the terminal, so a closed terminal does not stop it. Its pid is in `.data/runner.pid`, and a re-run stops the old runner before it starts a new one. A restart stops the sessions that are running. The command prints them. The runner gets its env from the shell, and `serve` needs `LINEAR_TOKEN`. The compose project name and the API port come from `.env`, also when the shell sets them, so a worktree stack does not take over the primary one. The token of the shell wins over the token of `.env`, as it does for compose.

The API token is optional. Without `WATCHTOWER_TOKEN`, the API accepts every request, and access depends on who can reach port 4800 (the devcontainer and the tailnet). To turn auth on, set `WATCHTOWER_TOKEN` in `.env`. The API, the web app proxy and the runner then use the same token.

Or compose only (api and web):

```sh
docker compose up -d --build
```

Or in the devcontainer:

```sh
pnpm install
pnpm dev:api
pnpm dev:web      # proxies /api to the API, and adds the token when one is set
```

Open http://localhost:4800. The SQLite file is `.data/watchtower.db`. Compose and `pnpm dev:api` use the same file, so run one or the other.

The runner runs in the devcontainer, because it needs the repo and the Claude login:

```sh
pnpm dev:runner serve                    # claim runs, and resume sessions on answers
pnpm dev:runner run WT-12 --prompt "..."  # start a watch with a scoping run; the key is optional
```

A person can post a question on an issue without a runner session. Send `POST /questions` with `"sessionId": null`. Answer it on `/issues/<key>`. The inbox links there. No session resumes on the answer. The next scoping session on the issue reads it. Agents use the `watchtower` tools, not the API ([ADR 0004](docs/adrs/0004-watch-tower-owns-the-agent-message-store-and-api.md)).

CI (`.github/workflows/ci.yml`) runs on every PR and on every push to `main`. The check `CI / Watch Tower` runs `pnpm install --frozen-lockfile`, `pnpm -r typecheck` and `pnpm test` (Node 22, pnpm 12). A failed test makes the check red.

## Migrations

The schema is in `packages/api/src/db/schema.ts`. To change it, edit the schema, then run `pnpm --filter @watchtower/api db:generate`. drizzle-kit writes a migration with the time as its prefix, for example `20261025012231_watch_flags.sql`, and a snapshot. The files from `0000` to `0014` keep their numbers.

The API applies each migration whose hash is not in the `__drizzle_migrations` table of the store, in the order of the journal. A migration that merges after a migration with a later time also applies. All the pending migrations apply in one transaction.

Do not change a migration after it merges. A store that applied it applies the changed file again. `test/migration-hashes.json` pins the hash of each migration, and a test fails when a file changes. To fix a merged migration, add a new migration.

When `main` gets a new migration before your PR merges, the snapshots of the two branches come from the same snapshot. A test fails with "come from the same snapshot". To fix it:

1. Rebase on `origin/main`.
2. Remove your migration, its snapshot and its journal entry. Keep the files from `main`.
3. Run `pnpm --filter @watchtower/api db:generate` again.
4. Put the new hash in `test/migration-hashes.json`. The failed test gives the line.
5. Remove `.data/watchtower.db` in your worktree. It applied the old migration, and the new migration can fail on it.

## Decisions

The ADRs are in `docs/adrs/`. They keep the numbers that they had in buzdyk/nestscout, so a number names one ADR in both repos. The numbers that are not here are ADRs of buzdyk/nestscout. [ADR 0001](https://github.com/buzdyk/nestscout/blob/main/docs/adrs/0001-linear-is-the-work-tracker.md) (Linear is the work tracker) is in buzdyk/nestscout and applies here too.

## Check

```sh
pnpm typecheck
pnpm test
```
