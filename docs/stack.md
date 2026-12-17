# Stack

`make up` starts the database, the api, the web app and the browser in compose, then the runner. A worktree and a run of the runner are exceptions for the runner: see [worktrees.md](worktrees.md).

## make up

`make up` does these steps in order:

1. It drains the runner, then stops it, so that an old runner does not claim a run from a new api that it cannot read. A run of the runner skips this step: see [worktrees.md](worktrees.md). For the drain and `DRAIN=0`, see [The drain](runner.md#the-drain).
2. It removes each `watchtower-*` network that no container uses, running or stopped. Each network holds a subnet of the Docker address pools. Networks that stay use up the pools, and then compose up fails. A stopped container needs its network to start again, so its network stays. A network younger than `NET_GRACE` seconds (default 300) also stays: it can belong to the compose up of another worktree that has not made its containers yet.
3. It makes `.data/pg`. Else Docker makes it as root for the bind mount, and `watchtower-db` cannot write to it.
4. It runs `docker compose up` with `--renew-anon-volumes`, so each container gets the `node_modules` of the new image, with the owner of the image. Without it, a new container keeps the old anonymous `node_modules` volumes and does not have a new package. Old volumes can belong to another user, and then the api and the web app cannot write to them.
5. It seeds the bundle of `WT` ([ADR 0034](adrs/0034-the-store-holds-the-instructions-of-the-runs.md)): `pnpm --filter @watchtower/api bundle:seed`. The command runs where `make` runs, in the devcontainer, and not in the api container: it needs the checkout. It waits for `GET /health` of the api, at most 120 s. The api answers only after it applied the migrations. When the export file of `make bundle-export` exists (`.bundles/wt.json` in the checkout), the command reads the files of that version and writes them as version 1 of bundle `wt` through the api with `WATCHTOWER_TOKEN`. With `BUNDLE_SEED_FILE` set, the command reads that file, and fails when it does not exist. With no export file, it writes the starter bundle of the checkout (`bundles/starter/`) as version 1, reads no git commit, and prints `bundle: wt version 1 from the starter bundle (bundles/starter/)`. So a new install has a bundle that its runs can load. The starter bundle holds only the skills of the runs: the handoff files, the skills `handoff-pr`, `answer-pr`, `grill-pr`, `grill-pr-review` and `proof-pr`, the binding `docs/agents/runner-tools.md` and `scripts/open-threads`. It has no skill of a person, such as `/commit` or `/adr`. After the seed, a person edits the bundle in `/bundles/wt`. The seed does not update a bundle that has a version: a change to `bundles/starter/` reaches a new store with the seed, and a bundle that has a version only with `make bundle-import`. When the checkout has no `bundles/starter/`, the command fails with the path and creates no bundle. When bundle `wt` has a version, it writes no version. Then, when no bundle has the team `WT`, it sets `wt` as the bundle of `WT`. When the seed fails, `make up` fails and starts no runner.
6. It starts the runner. When compose or the seed fails, no runner runs until the next `make up` or `make runner`.

## make skills, make bundle-export and make bundle-import

`make skills` reads the current version of the bundle of `WT` (`GET /teams/WT/bundle`) and writes each file of `docs/skills/`, `docs/agents/` and `scripts/` at its path in the checkout, with mode 0755 when it is executable. It does not write each other path of the version, for example `.env`, and prints `skills: skipped <path>, which is not in docs/skills/, docs/agents/, scripts/`. The runner loads the same directories. For each skill `docs/skills/<name>/SKILL.md`, it links `.claude/skills/<name>` to `../../docs/skills/<name>`. `.gitignore` ignores these paths, so `git status` shows no change. It does not write a path that git tracks, for example `scripts/prose-lint`, and prints `skills: skipped <path>, which git tracks`. `.bundles/skills.json` lists the files and links that it wrote. The next `make skills` removes each of them that the new version does not have, only in these directories and `.claude/skills/`, and touches no other file. It writes over a file at a path of the version. It prints a warning for a written path that git does not ignore. When a directory that is not of the last `make skills` is at a file path of the version, or a file is at a directory of a path of the version, it fails with the path and changes no file. When `.bundles/skills.json` is not JSON, it prints a warning, and the files of the last `make skills` stay. With no api or no bundle, it fails with the reason and changes no file.

`make bundle-export` writes the current version, as the JSON of `GET /teams/WT/bundle`, to `BUNDLE_SEED_FILE` (default `.bundles/wt.json`). The seed of `make up` on a new stack reads it, so the new stack starts with that version. `make worktree` writes this file in a new worktree from the primary api: see [worktrees.md](worktrees.md).

`make bundle-import` writes the files of a directory of the checkout as a new version of a bundle that has a name in the store. Run it when a change of `bundles/starter/` must reach a stack whose bundle has a version: the seed does not update that bundle. Only a person runs it. No run, no merge and no `make up` runs it. It has these inputs:

- `BUNDLE`: the name of the bundle (default `wt`).
- `BUNDLE_DIR`: the directory, from the top of the checkout (default `bundles/starter`).
- `FORCE`: only `FORCE=1` lets the import replace a version in use that has other files.
- `WATCHTOWER_API_URL` and `WATCHTOWER_TOKEN`: the api and its token. `make` gives the api of the checkout.

`make` runs `packages/api/src/bundle-import.ts` with `tsx`, and gives it the top of the checkout as `BUNDLE_ROOT`. `pnpm --filter @watchtower/api bundle:import` is the same command, with the same inputs in its env. Without `BUNDLE_ROOT`, the top is the top of the git checkout of the command.

The new version has exactly the files of the directory at their paths, with the executable bit of each file, plus `scripts/prose-lint` and `scripts/prose-lint.d/` of the checkout. A file of the directory wins over the file of the checkout at the same path. So a file that only the current version has, for example a skill that a person added in `/bundles/wt`, is not in the new version. The base of the new version is the current version. Its note names the directory and the commit of the checkout.

An import replaces the version in use: the next run loads the new version. The old version stays in the store, and the web app shows the diff of the new version. So the import does not replace a version by accident:

- A bundle with no version gets version 1. It needs no `FORCE`.
- When the files are equal to the files of the current version, the import writes no version and exits 0.
- When the files differ from the files of the current version, the import writes nothing without `FORCE=1`. It prints the number of the current version and the number of files that the new version adds, changes and removes. Then it exits with a non-zero code. A file with only another executable bit is a changed file.
- With `FORCE=1`, the import writes the new version.

The command prints one of these lines. Each line names the api. The files of the import can have a change that is not in the commit, or the directory can be outside the checkout. Then the note and the line of a new version add `, with changes that are not in the commit` after the hash.

- A new version: `bundle: wt version <n> from bundles/starter/ at commit <hash>, on the api at <url>`.
- Equal files: `bundle: wt version <n> on the api at <url> has the files of bundles/starter/, no new version`.
- No `FORCE=1`: `bundle: wt version <n> on the api at <url> is the version in use. The files of bundles/starter/ differ from it: <a> added, <c> changed, <r> removed. The import wrote no version. To write a new version in its place, run the import again with FORCE=1`.

The import fails with the reason and writes no version in these cases:

- No bundle has the name. The import creates no bundle.
- The directory does not exist or has no file.
- The checkout has no `scripts/prose-lint` or no `scripts/prose-lint.d/`.
- The command cannot read a file. The error names the file.
- The top is not a git checkout.
- The api does not answer.
- The api refuses the version, for example on the checks of the handoff files. The command prints each issue of the api.
- Another write came after the read of the import. Run it again.
- The token is a team token.

After the import, the store is still the source of the runs. A later change of the directory reaches the store only with a new `make bundle-import`.

## make prune

`make prune [PRUNE_AGE=<N>h|<N>m|<N>s]` frees the space of the docker-in-docker. It calls `packages/runner/bin/prune`, the prune script of the runner package, which a runner from the package also runs. It removes the containers that stopped more than `PRUNE_AGE` ago (default 72h), the build cache older than `PRUNE_AGE`, and the anonymous volumes that no container uses. It removes a container that never started when it was made more than `PRUNE_AGE` ago. It does not touch a running container, a named volume, an image, a network or a bind mount.

The container step prints the name of each container that it removes, and their number. The other steps print the space that Docker freed. When a step fails, it warns and the next step runs, and then `make prune` exits with a non-zero code. A person runs it, and the runner runs the script when `/var/lib/docker` falls below `WATCHTOWER_DISK_MIN_FREE_GIB` (see the disk hold in `docs/runner.md`). The process of the runner has no `WATCHTOWER_RUN`, and the runner removes it from the env of the prune. In a run of the runner (`WATCHTOWER_RUN` is set), it fails and does no step: an agent must not remove the data of other stacks.

## Browser

The browser service, `watchtower-browser`, is a Playwright browser server for screenshots and e2e specs. Its port on the host is random, so each stack gets its own. `make status` or `docker compose port watchtower-browser 3000` prints the port.

## Postgres

Each stack has a Postgres service, `watchtower-db` (`postgres:18.6-alpine`). It is the store of the api, and the api gets its `DATABASE_URL`. The api opens a pool of four connections. Each write of the api takes one global advisory lock, so the writes run one at a time, also from a second api process. `make up` starts the api only after the healthcheck of `watchtower-db` passes. After a restart by the restart policy, the api can start first. It then waits at most 60 s for the database. When the database does not accept connections in that time, the api exits with an error that names the database. In compose the api runs under `tsx watch`, and a failed start of the api also stops `tsx watch`. The command then exits non-zero, and the restart policy restarts the api container. The next start waits for the database again, and the container becomes `healthy` when the database is up. A failed start is a missing `DATABASE_URL` or a failed wait for the database. It is also a database that stops after the wait, for example on `docker compose restart watchtower-db`, and then does not accept a new connection of the start: the connection of the migrations or of the change feed. A database that stops while a transaction of the migrations is open does not stop `tsx watch`. Another crash of the api, for example after a failed migration or an edit with a syntax error, does not stop `tsx watch`: it waits for a change to a file.

The data is in `.data/pg` of the checkout, so each checkout and each worktree has its own database. The database of a new worktree starts empty. `make down` keeps the data. The service runs as the user of `make up`, so the files of `.data/pg` belong to that user. The service has no published port: only the services of the compose network reach it.

## The user of the containers

`watchtower-db`, `watchtower-api` and `watchtower-web` run as the user of `make up`: `WATCHTOWER_UID:WATCHTOWER_GID`, which make exports, else 1000:1000. No service that mounts the checkout runs as root, so each file that the api or the web app writes in the checkout belongs to the user of the checkout, and git can unlink it. On the virtiofs mount of a Mac host, a file that a root process touches can show as `root:root` for some minutes, and then a merge of git fails with "unable to unlink". A merge also fails with "unable to unlink ...: Permission denied" while a process has the file open, for example the dev server of the web app after it saw a change. So pull and release pause the api and the web app for the merge, for at most 25 s ([supervisor](supervisor.md)). The image of the api and the web app gets the same uid and gid as build args. Its `/app`, its `node_modules` and its `HOME` (`/home/watchtower`) belong to that user: pnpm, the vite cache and tsx write there.

## Compose only

To start the database, the api, the web app and the browser without make, make `.data/pg` first. Else Docker makes it as root and the database cannot start. Give compose your uid and gid: without them, the services run as 1000:1000 and cannot write to the files of a user with a different uid. Add `--renew-anon-volumes`, else a container keeps the `node_modules` volumes of an earlier image, which can belong to another user.

```sh
mkdir -p .data/pg
WATCHTOWER_UID=$(id -u) WATCHTOWER_GID=$(id -g) docker compose up -d --build
```

Compose does not seed the bundle of `WT`. Run `pnpm --filter @watchtower/api bundle:seed` in the checkout after the start, with the `WATCHTOWER_API_URL` and `WATCHTOWER_TOKEN` of the api in the env.

## Dev servers

In the devcontainer:

```sh
pnpm install
pnpm dev:api
pnpm dev:web      # proxies /_api to the API, and adds the token when one is set
```

Open http://localhost:4800. The web app uses the api of compose (`make up`) by default.

When the stack of the primary checkout runs, its web app holds port 4800, and `pnpm dev:web` fails. Stop that web app first: run `docker compose stop watchtower-web` in the primary checkout. A worktree publishes its web app on its own port ([worktrees.md](worktrees.md)).

`pnpm dev:api` needs a `DATABASE_URL` of its own, because the database of the stack has no host port. Give it a Postgres 18 that the devcontainer can reach, for example `DATABASE_URL=postgres://user:password@host:5432/watchtower pnpm dev:api`. Without `DATABASE_URL`, the api stops with an error. When the database does not accept connections, the api tries again for at most 60 s. After a failed start, `pnpm dev:api` exits non-zero: `tsx watch` does not wait for a change to a file. The api applies the migrations to an empty database when it starts: see [migrations.md](migrations.md).

## API token

The API token is optional. Without `WATCHTOWER_TOKEN`, the API accepts each request that has no team token, and access depends on who can reach port 4800 (the devcontainer and the tailnet). A team token that the store does not have, or that is revoked, gets 401 ([Team tokens](team-tokens.md)). To turn auth on, set `WATCHTOWER_TOKEN` in `.env`. The API, the web app proxy and the runner then use the same token.
