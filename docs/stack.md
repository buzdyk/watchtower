# Stack

`make up` starts the database, the api, the web app and the browser in compose, then the runner. A worktree and a run of the runner are exceptions for the runner: see [worktrees.md](worktrees.md).

## Browser

The browser service, `watchtower-browser`, is a Playwright browser server for screenshots and e2e specs. Its port on the host is random, so each stack gets its own. `make status` or `docker compose port watchtower-browser 3000` prints the port.

## Postgres

Each stack has a Postgres service, `watchtower-db` (`postgres:18.6-alpine`). It is the store of the api, and the api gets its `DATABASE_URL`. The api opens a pool of one connection. Each write of the api takes one global advisory lock, so the writes run one at a time, also from a second api process. `make up` starts the api only after the healthcheck of `watchtower-db` passes.

The data is in `.data/pg` of the checkout, so each checkout and each worktree has its own database. The database of a new worktree starts empty. `make down` keeps the data. The service runs as the user of `make up`, so the files of `.data/pg` belong to that user. The service has no published port: only the services of the compose network reach it.

## Compose only

To start the database, the api, the web app and the browser without make, make `.data/pg` first. Else Docker makes it as root and the database cannot start. Give compose your uid and gid: without them, the database runs as 1000:1000 and cannot write to the files of a user with a different uid.

```sh
mkdir -p .data/pg
WATCHTOWER_UID=$(id -u) WATCHTOWER_GID=$(id -g) docker compose up -d --build
```

## Dev servers

In the devcontainer:

```sh
pnpm install
pnpm dev:api
pnpm dev:web      # proxies /api to the API, and adds the token when one is set
```

Open http://localhost:4800. The web app uses the api of compose (`make up`) by default.

When the stack of the primary checkout runs, its web app holds port 4800, and `pnpm dev:web` fails. Stop that web app first: run `docker compose stop watchtower-web` in the primary checkout. A worktree publishes its web app on its own port ([worktrees.md](worktrees.md)).

`pnpm dev:api` needs a `DATABASE_URL` of its own, because the database of the stack has no host port. Give it a Postgres 18 that the devcontainer can reach, for example `DATABASE_URL=postgres://user:password@host:5432/watchtower pnpm dev:api`. Without `DATABASE_URL`, the api stops with an error. The api applies the migrations to an empty database when it starts: see [migrations.md](migrations.md).

## API token

The API token is optional. Without `WATCHTOWER_TOKEN`, the API accepts each request, and access depends on who can reach port 4800 (the devcontainer and the tailnet). To turn auth on, set `WATCHTOWER_TOKEN` in `.env`. The API, the web app proxy and the runner then use the same token.
