# Watch Tower

Web app, API and agent runner for the decision loop in [ADR 0002](docs/adrs/0002-watch-tower-web-app-is-the-decision-surface.md).
The stack is TypeScript ([ADR 0005](docs/adrs/0005-watch-tower-is-full-typescript.md)). The store is Postgres ([ADR 0014](docs/adrs/0014-the-api-store-is-postgres.md)).

| Package | What | Port |
|---|---|---|
| `packages/contract` | zod schemas and the typed API client. The other packages use it. | |
| `packages/api` | HTTP API (Hono) and the Postgres store (drizzle, `pg`) | 8100 |
| `packages/web` | Web app (React, Vite): dashboard, inbox (routing, questions, events), issue page, watches (in progress and done) with their messages | 4800 |
| `packages/runner` | Claims runs and starts and resumes their agents with the `watchtower` tools and the read-only Linear tools | |

## Run

In the devcontainer:

```sh
make up       # start or restart: the database, api and web in compose, then the runner. A run of the runner never stops or starts the runner
make status   # the compose services with their health, and the runner pid or "runner: not running"
make logs     # follow .data/runner.log
make runner   # restart the runner only
make install  # locked pnpm install --frozen-lockfile in this checkout
make down     # stop the runner, then remove the containers, their anonymous volumes and the network of the stack. A run of the runner never stops the runner
make prune    # remove the containers stopped more than PRUNE_AGE ago (default 72h), the older build cache and the unused anonymous volumes
make host-check  # for each host model service (WHISPER_URL, LLM_URL): reachable, unreachable or not set
```

The models (Whisper, the local LLM) run on the host, not in compose. See `docs/agents/host-services.md`.

On the host:

```sh
make rebuild  # remove the devcontainer and build it again from .devcontainer/
make shell    # open a bash shell in the devcontainer, start it when it is down
```

`make worktree NAME=<name> [BRANCH=<branch>] [BASE=<ref>]` makes `.worktrees/<name>` on its branch, with a copy of the `.env` files, its own compose project and its own API and web ports. When the local branch is behind `origin/<branch>`, the command fast-forwards it. When the branch has diverged from `origin/<branch>`, or git refuses the fast-forward, the command warns and uses the local branch. When the branch is checked out in another worktree under `.worktrees/`, the command uses that worktree and changes nothing. When the branch is checked out in the primary checkout or outside `.worktrees/`, the command fails. When an entry of `node_modules/.bin` at the root of the worktree or in a `packages/*` is not an executable file, the command lists it and fails, also for an existing worktree. Else a command in the worktree runs the bin of another checkout on PATH. Run `pnpm install --frozen-lockfile` in the worktree again. `make up` in the worktree then runs beside the primary stack, with no runner: `make up WORKTREE_RUNNER=1` or `make runner` starts one, against the api of the worktree, also when the shell has another `WATCHTOWER_API_URL`. A run of the runner starts no runner through make: the runner sets `WATCHTOWER_RUN=1` in the env of each run, and with it, `make up` starts no runner, `make up` and `make down` do not stop the runner, and `make runner` fails, in a worktree and in the primary checkout of the runner, where a chat runs. A chat shares the pid file of the live runner: a stop of the runner ends the chat too, and nothing starts the runner again. In a worktree, a run also keeps a runner that a person started there, and that runner then talks to the new api of the `make up`.

Each stack has a Postgres service, `watchtower-db` (`postgres:18.6-alpine`). It is the store of the api, and the api gets its `DATABASE_URL`. The api opens a pool of one connection. Each write of the api takes one global advisory lock, so the writes run one at a time, also from a second api process. `make up` starts the api only after the healthcheck of `watchtower-db` passes. The data is in `.data/pg` of the checkout, so each checkout and each worktree has its own database, and the database of a new worktree starts empty. `make down` keeps the data. The service runs as the user of `make up`, so the files of `.data/pg` belong to that user. The service has no published port: only the services of the compose network reach it. An api from `pnpm dev:api` in the devcontainer cannot reach the database. To remove a worktree, run `make down` in it first, then `git worktree remove --force` or `rm -rf`. The database goes with `.data/`, and no Docker volume stays.

The runner runs detached from the terminal, so a closed terminal does not stop it. Its pid is in `.data/runner.pid`, and a re-run stops the old runner before it starts a new one. A restart stops the runs that are running. The command prints them. The runner gets its env from the shell, and `serve` needs `LINEAR_TOKEN`. The compose project name and the API port come from `.env`, also when the shell sets them, so a worktree stack does not take over the primary one. The token of the shell wins over the token of `.env`, as it does for compose.

The runner fast-forwards its primary checkout to `origin/main` once each minute, and before a run that starts there ([ADR 0013](docs/adrs/0013-merge-runs-and-the-update-of-the-primary-checkout.md)). It skips the update when the checkout is on another branch, has changes to tracked files, has commits that `origin/main` does not have, has a compose stack up, or has a run in a turn. `.data/runner.log` says why, once for each reason. The runner also reports each update to the api. The Dashboard, Scoping and Chats pages show the commit of the checkout, or how far it is behind `origin/main` and why the runner did not update it. With no report for 5 minutes, they say so. The update moves only files: it restarts neither the runner nor a stack. A restart stays manual: `make runner`.

Before each claim, and before it resumes a run on a wakeup, the runner reads the free space of the disks of `/var/lib/docker` and `/`. When one disk has less than `WATCHTOWER_DISK_MIN_FREE_GIB` GiB free (default 5, 0 holds no run), the runner claims no run and resumes no run. The wakeups stay pending, and the runs that run go on. A publish and the filing of an extraction go on, because they write only to Linear. A disk that the runner cannot read holds no run. When the statfs of a disk does not answer in 10 s, the runner stops the read and shows a disk error. `.data/runner.log` says when a hold starts and ends. The Dashboard shows the free space of each disk, why no run starts, and an error of a disk. With no report for 5 minutes, it says so. The runner does not prune the disk.

When a claimed run has no readable ID, the runner stops claiming runs and tries again after 1 minute. Each stop in a row doubles the wait, up to 1 hour. The Dashboard shows the stop, its cause and the next try.

When a turn stops at a Claude usage limit, the run is interrupted with a usage-limit wakeup. The wakeup is due at the reset: the `resetsAt` of the Agent SDK, or 15 minutes from now when the SDK gives none or one less than 1 minute ahead. Until then, the runner claims no run and resumes no run. A publish and the filing of an extraction go on. A restart of the runner keeps the pause, because the runner reads it from the pending wakeups. The Dashboard shows the reset time.

Once each minute, the runner also queues a merge run for each watch whose open PR has the base `main` and is behind `origin/main`. It queues at most one run for each commit of `origin/main`, and at most 2 at a time. `merge_main` in `watchtower.yaml` sets when the runner queues these runs: `never`, `conflicts` (only when the merge has conflicts, the default) or `always`. The file is at the root of the checkout that runs the runner, not of `WATCHTOWER_REPO`. The runner reads the file when it starts. A key or a value that the runner does not know stops its start. With no file, `merge_main` is `conflicts`. The start log names the value and its source.

The API token is optional. Without `WATCHTOWER_TOKEN`, the API accepts every request, and access depends on who can reach port 4800 (the devcontainer and the tailnet). To turn auth on, set `WATCHTOWER_TOKEN` in `.env`. The API, the web app proxy and the runner then use the same token.

The api sends the changes of the store at `GET /events`, a stream of server-sent events. It needs the token, as each route. The first event of each connection is `ready`. After the commit of each transaction that inserts, updates or deletes rows, the stream gets one `change` event for each table of the transaction, with the table as its topic, for example `{"topic":"questions"}`. The event does not hold the rows: the client loads them through the routes it uses. A rolled-back transaction sends no event, and neither does a statement that changes no row, for example a claim with no queued run. A `: ping` comment comes every 15 s, so a proxy does not close the stream. The topics are `CHANGE_TOPICS` in `@watchtower/contract`. The triggers of each table call `pg_notify('watchtower_changes', <table>)`, and the api listens on one connection of its own, outside its pool. When that connection drops, the api connects again and sends `ready` on each open stream, so each client loads all its data again. When the api shuts down, it ends each open stream, and `GET /events` answers 503.

The web app opens one stream of `/events` for all its tabs, through the proxy of the web app, which adds the token: an `EventSource` cannot send a header. A `SharedWorker` holds the stream and sends its events to each tab, because a browser opens a maximum of 6 HTTP/1.1 connections to a host for all its tabs. A browser with no `SharedWorker`, for example Chrome on Android, opens one stream in each tab. A tab also opens its own stream when the worker fails. A view loads once when it shows, then again on `ready`, on an error of the stream, and on a change of a table that it reads. A view that had no load for 60 s loads again: this load is the fallback for a change that the stream loses. `READS` in `packages/web/src/topics.ts` gives the tables of each read of the api: a new read, or a route that reads a new table, changes it. The changes of a transaction come as one signal, so a view loads once for them. When the browser closes the stream, for example after a 502 while the api is down, the web app opens a new one after 5 s.

The runner also reads `/events`, with the token. Its loop claims runs and resumes the pending wakeups at once on `ready`, and on a change of `runs` or `wakeups`. A change during a pass starts the next pass at once. With no change, it passes again after 30 s: the poll is the fallback for a change that the stream loses. When the stream ends or fails, the runner connects again after 1 s, doubled after each failure in a row, up to 30 s. A connection with no data for 45 s, which is three pings, is dead, and the runner connects again.

The runner records each tool call of a run, each end of a turn, and the start and end of each subagent. The Activity tab of the watch shows them. A record keeps the tool, a short summary of the input, the result and the duration. The summary of a command is its first line. A URL loses its credentials and its query. The runner masks the secrets in the summary. When the push gate denies a tool call, the record keeps the call with the result Denied. A record also keeps a hash of the input and a hash of the output. It never keeps the contents of a file or the output of a tool. The API shows a record for 30 days, and deletes it when the next record comes in after that. To change the limit, set `WATCHTOWER_ACTIVITY_RETENTION_DAYS` in `.env`, to a number of days up to 36500.

Or compose only (database, api and web). Make `.data/pg` first, else Docker makes it as root and the database cannot start. Give compose your uid and gid: without them, the database runs as 1000:1000 and cannot write to the files of a user with a different uid:

```sh
mkdir -p .data/pg
WATCHTOWER_UID=$(id -u) WATCHTOWER_GID=$(id -g) docker compose up -d --build
```

Or in the devcontainer:

```sh
pnpm install
pnpm dev:api
pnpm dev:web      # proxies /api to the API, and adds the token when one is set
```

Open http://localhost:4800. The api of compose (`make up`) is the default. `pnpm dev:api` needs a `DATABASE_URL` of its own, because the database of the stack has no host port: give it a Postgres 18 that the devcontainer can reach, for example `DATABASE_URL=postgres://user:password@host:5432/watchtower pnpm dev:api`. Without `DATABASE_URL`, the api stops with an error. The api applies the migrations to an empty database when it starts.

`.data/watchtower.db` is the SQLite store from before ADR 0014. The api does not read it. In a worktree, remove it. In the primary checkout, keep it until the cutover copies its data into Postgres, then remove it.

### Cutover from SQLite to Postgres

Do these steps once, in the primary checkout. A worktree starts with an empty database and needs no copy.

Do the cutover in one go. Stop the runner. Merge the store port and this copy together. Then do the steps below before the runner starts again. Do not use `make up` before the copy: in the primary checkout it starts the runner, and a write of the api before the copy makes the copy stop.

1. Stop the runner and the stack: `make down`.
2. Back up the SQLite store with its `-wal` and `-shm` files. The `-wal` file holds rows that are not in `watchtower.db` yet.

   ```sh
   mkdir -p .data/backups/cutover
   cp -p .data/watchtower.db* .data/backups/cutover/
   ```

3. Start the new stack without the runner. Do not use the web app yet. A write before the copy makes the copy stop. The `-p` option gives the project name of `.env`, as `make` does: a `COMPOSE_PROJECT_NAME` in the shell has precedence over `.env`.

   ```sh
   mkdir -p .data/pg
   PROJECT=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)
   WATCHTOWER_UID=$(id -u) WATCHTOWER_GID=$(id -g) docker compose ${PROJECT:+-p "$PROJECT"} up -d --build --renew-anon-volumes \
     watchtower-db watchtower-api watchtower-web watchtower-browser
   ```

4. Copy the SQLite store into Postgres. The script runs in the api container, because the database has no host port. The repo mount puts `.data/` at `/app/.data/`.

   ```sh
   PROJECT=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)
   docker compose ${PROJECT:+-p "$PROJECT"} exec watchtower-api pnpm --filter @watchtower/api copy-sqlite /app/.data/watchtower.db
   ```

   The script reads the file and its `-wal` file, and does not change them. It copies all the tables in one transaction, in foreign key order, and keeps the ids. The script locks the tables until the commit, so a write of the api waits.
   It stops with an error and writes nothing in these conditions:

   - The database has rows.
   - A table or a column is in SQLite and not in the Postgres schema, or the other way.
   - A text value holds a NUL byte, or a value is a blob.
   - A JSON value is not valid.
   - A foreign key does not hold.
   - An integer is above 2^53. JavaScript cannot read it.
   - Postgres refuses a value, for example a text in an integer column. The error names the row.

5. Check the counts. The script prints the row count of each table in SQLite and in Postgres. When a count is not equal, it rolls back.
6. Start the runner: `make runner`.

When the copy stops because the Postgres database has rows, for example because the stack ran with the runner first:

1. Stop the stack: `make down`.
2. Move the Postgres data aside: `mv .data/pg .data/backups/cutover/pg`.
3. Do step 3 again, then run the copy again.

The rows that Postgres got before the copy are not in the new database. They stay in the moved directory. The SQLite store has each row from before the cutover.

After these steps, remove `.data/watchtower.db` and its `-wal` and `-shm` files. The backup stays in `.data/backups/cutover/`.

The runner runs in the devcontainer, because it needs the repo and the Claude login:

```sh
pnpm dev:runner serve                    # claim runs, and resume runs on answers
pnpm dev:runner run WT-12 --prompt "..."  # start a watch with a scoping run; the key is optional
```

Agents post questions through the `watchtower` tools, not the API ([ADR 0004](docs/adrs/0004-watch-tower-owns-the-agent-message-store-and-api.md)). Each question belongs to a run. The user answers it in the inbox or on the page of its watch.

CI (`.github/workflows/ci.yml`) runs on every PR and on every push to `main`. The check `CI / Watch Tower` runs `pnpm install --frozen-lockfile`, `pnpm -r typecheck` and `pnpm test` (Node 22, pnpm 12). A failed test makes the check red. The job runs on `ubuntu-latest`, on a RunsOn runner in our AWS account when the repo variable `CI_RUNNER` is `runs-on`, or on the self-hosted runner on the Mac mini when it is `self-hosted`. [docs/ci.md](docs/ci.md) has the setup steps and the fallback.

## Migrations

The schema is in `packages/api/src/db/schema.ts`. To change it, edit the schema, then run `pnpm --filter @watchtower/api db:generate`. drizzle-kit writes a Postgres migration with the time as its prefix, for example `20261025012231_watch_flags.sql`, and a snapshot. The first migration is the baseline of ADR 0014: it makes the schema in an empty database. A table that a route orders by has a `seq` identity column. The API leaves `seq` out of its responses.

The API applies each migration whose hash is not in the `drizzle.__drizzle_migrations` table of the store, in the order of the journal. A migration that merges after a migration with a later time also applies. All the pending migrations apply in one transaction. The migrator takes an advisory lock (`pg_advisory_xact_lock`) first, so a second api that starts at the same time waits, then applies nothing.

Each table has three triggers that notify `watchtower_changes` with the name of the table, for `GET /events`: one for each insert, update and delete statement that changes rows. Each trigger has a transition table, and Postgres allows a transition table only on a trigger with one event. When you add a table:

1. Add these lines to the end of its migration, before you pin the hash:

   ```sql
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_insert" AFTER INSERT ON "<table>" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_update" AFTER UPDATE ON "<table>" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   --> statement-breakpoint
   CREATE TRIGGER "<table>_notify_delete" AFTER DELETE ON "<table>" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
   ```

2. Add the table to `CHANGE_TOPICS` in `packages/contract/src/events.ts`.

A test fails when a table has no triggers or no topic.

A migration can log lines, for example the rows that it drops: it creates `__migration_log` with a `seq` identity column and a `line` text column, and inserts the lines. The API logs them in the order of `seq` after the commit, and drops the table.

The api tests run on PGlite, a Postgres 18 in the test process, with no container. Each test gets a fresh database.

Do not change a migration after it merges. A store that applied it applies the changed file again. `test/migration-hashes.json` pins the hash of each migration, and a test fails when a file changes. To fix a merged migration, add a new migration.

When `main` gets a new migration before your PR merges, the snapshots of the two branches come from the same snapshot. A test fails with "come from the same snapshot". To fix it:

1. Rebase on `origin/main`.
2. Remove your migration, its snapshot and its journal entry. Keep the files from `main`.
3. Run `pnpm --filter @watchtower/api db:generate` again.
4. Put the new hash in `test/migration-hashes.json`. The failed test gives the line.
5. Remove the database of your worktree. It applied the old migration, and the new migration can fail on it. Run `make down`, then `rm -rf .data/pg`, then `make up`.

## Decisions

The ADRs are in `docs/adrs/`.

## Check

```sh
pnpm typecheck
pnpm test
```
