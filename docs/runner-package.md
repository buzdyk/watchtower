# The runner package

A project devcontainer (a team other than `WT`) runs the runner and the supervisor of its team from the runner
package ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Runner package). The
watchtower devcontainer does not use the package: it runs `make runner` and `make supervisor` in its `/workspace`
checkout. [docs/project-devcontainer.md](project-devcontainer.md) tells how to make a project devcontainer.

## What the package holds

`scripts/runner-package` packs the package of the checkout into `.data/runner-package/<contract>.<digest>.tgz`.
`<contract>` is the contract version of the checkout, the `contract` of `GET /health` of its api. `<digest>` is the
digest of the package. The package holds:

- the runner (`packages/runner`: `src`, `bin/prune`, `bin/watchtower`) and the contract (`packages/contract`), with
  no tests;
- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `patches/` of the repo;
- `scripts/supervisor-loop` and `bin/watchtower`;
- the file `CONTRACT`, with the contract version;
- the file `DIGEST`, with the digest.

The docker prune of the disk hold is `packages/runner/bin/prune` of the package.

### The digest

The digest is the sha256 of the files of the package before `DIGEST`: the type, mode, path and link target of each
entry, then the sha256 of each file, in the order of the C locale. It has no mtime, so two packs of the same files give
the same digest. The contract version is a hash of the schemas of the contract only. A release of `WT` that changes the
runner and not a schema gives a package with the same contract and another digest. `watchtower start` and the
supervisor of the devcontainer install that package with no ops action.

## The publish, and the map from a contract version to a package

`make install` runs `scripts/install-deps`, then `scripts/runner-package`. `make up` of the primary checkout also runs
the pack. A failed pack of `make install` or `make up` only warns. So the `pull` and `release` ops actions of `WT`,
with their `make install`, publish the package of the new contract. `make runner-package` runs only the pack.

The file name is the map: `<contract>.<digest>.tgz` is the package of `<contract>`, with the digest `<digest>`. Next to
it, `<contract>.<digest>.watchtower` is a copy of `bin/watchtower` of the package, mode 0755. The pack writes each file
to a temp file, then renames it: first the bin, then the package, so a package never has no bin. Then it removes the
other packages and their bins. A failed pack removes its temp file. One pack runs
at a time: a pack takes the lock `.data/runner-package/.lock` before it reads the files, up to `RUNNER_PACKAGE_WAIT`
seconds (600). So a pack of older files that ends last does not remove the package of newer files.

`GET /runner-package?contract=<contract>` of the api serves the file as `application/gzip`, with the digest as its
`ETag`. `GET /health` gives the same digest as `digest`, with no token, when the api has a package of its contract. An
older runner or bin reads only `contract` of `GET /health`, so the new key changes nothing for it. `HEAD` gives the
same headers with no body. When the directory has two packages of the contract, between the rename and the removal of
a pack, the api serves the newer one. The api serves only the package of its own contract:

| Case | Answer |
| -- | -- |
| The contract of the api, and the file exists | 200, the package |
| Another contract | 404 |
| The contract of the api, and no file: `make install` did not pack it yet | 404 |
| No contract, or not 64 lowercase hex characters | 400 |
| No token, when the api has a token | 401 |

`GET /runner-bin` of the api serves the bin of the newest package of its contract in one call, as
`text/x-shellscript`, with `cache-control: no-store` and the digest of the package as its `ETag`. So a project can tell
a bin of an older package. It needs the token, as `GET /runner-package`. `HEAD` gives the same headers with no body:

| Case | Answer |
| -- | -- |
| The api has a package of its contract, and the bin of that package | 200, the bin |
| The api has no package of its contract | 404, `no package of contract <c>: run make install in the checkout of the api` |
| The api has a package of its contract with no bin next to it: a pack from before `GET /runner-bin` | 404, the same text |
| No token, when the api has a token | 401 |

A project devcontainer reaches the api over the shared Docker network, at `http://watchtower:8100`, with the shared
`WATCHTOWER_TOKEN`. No GitHub token reads the package.

## The bin `watchtower`

The feature `watchtower-runner` puts `packages/runner/bin/watchtower` at `/usr/local/bin/watchtower`. Each command but
`install` runs the bin of the current package when there is one, so a new package also brings a new bin. The hand-off
sets `WATCHTOWER_BIN_PACKAGE` only for the bin of the package, which removes it from its env: the runner and the
supervisor do not get it. So a `watchtower runner` of the supervisor also hands off to the bin of the current package.

| Command | What it does |
| -- | -- |
| `watchtower install <contract>` | Gets the package of the contract from the api into a new directory of `$WATCHTOWER_HOME/packages`, checks its `CONTRACT`, checks that its `DIGEST` is the `ETag` of the download when the api gives one, and runs `pnpm install --frozen-lockfile --prod --filter "@watchtower/runner..."` there. Then a rename makes it the `current` link. It removes the packages that are not current, not the one before it and not the package of a process that runs (the runner, the supervisor): their cwd is in it. One install runs at a time: an install waits for the lock `$WATCHTOWER_HOME/install.lock` of another install, up to `WATCHTOWER_INSTALL_WAIT` seconds (600), so its prune does not remove the download of the other. |
| `watchtower runner` | Stops the runner of `.data/runner.pid` (SIGTERM to its process group, SIGKILL after `WATCHTOWER_STOP_WAIT` seconds, default 30). Starts `tsx src/cli.ts serve` of the current package in a session of its own, with no stdio of the caller: stdin is `/dev/null`, and stdout and stderr go to `.data/runner.log`. Writes `.data/runner.pid` and exits. With `WATCHTOWER_RUN`, it fails. |
| `watchtower supervisor` | Starts `scripts/supervisor-loop` of the current package in a session of its own, when it does not run. Its pid goes to `.data/supervisor.pid`, its log to `.data/supervisor.log`. |
| `watchtower start` | The `postStartCommand` of the feature. Waits up to `WATCHTOWER_API_WAIT` seconds (default 60) for `GET /health`. When the current package has another contract, it installs the package of the api. When the contract is the same, it reads the `ETag` of `HEAD /runner-package`, and installs the package of the api when the `ETag` is not the `DIGEST` of the current package. A current package with no `DIGEST` counts as another digest. When the api gives no `ETag`, only the contract counts. A failed install, or an api that does not answer, keeps the package as it is. When no package is installed then, it fails and starts nothing: run `watchtower start` again when the api serves the package. Else it starts the runner and the supervisor, as `watchtower runner` and `watchtower supervisor` do: a runner that runs stops first, and a loop that runs stays. So a second `start` leaves one runner and one loop. A pid file of an earlier start of the container has the pid of a process that is not the runner or the loop: the bin reads the command line of the pid, so it does not stop that process and does not count it as running. The supervisor starts also when the runner does not, and `start` then exits with the code of the runner. |
| `watchtower supervise` | The supervisor in the foreground. The loop runs it. |
| `watchtower prune` | The docker prune of the package. |

`.data/` is in `WATCHTOWER_WORKSPACE`, not in the package. When `WATCHTOWER_WORKSPACE` is not set, the bin uses
`$WATCHTOWER_HOME`. A project devcontainer of the template sets it to `/workspace`. The runner and the supervisor get
`WATCHTOWER_WORKSPACE`, and use it as their checkout (`cliCheckout`). The runner reads its settings from the api
([ADR 0036](adrs/0036-the-store-holds-the-runner-settings-of-each-team.md)).

### The env of the bin

| Key | Value |
| -- | -- |
| `WATCHTOWER_API_URL` | The api. Default `http://watchtower:8100`. The runner and the supervisor get the same value. |
| `WATCHTOWER_TOKEN` | The token of the api. With a team token ([team-tokens.md](team-tokens.md)), the runner and the supervisor read the team from it, and the repo from the `origin` of `WATCHTOWER_CHECKOUT`. They need no `WATCHTOWER_TEAM` and no `WATCHTOWER_REPO` ([runner.md](runner.md#the-team-and-the-repo-with-a-team-token)). |
| `WATCHTOWER_HOME` | The packages, the `current` link and the clones of the repos of the team tokens (`repos/<name>`). Default `$HOME/.watchtower`. |
| `WATCHTOWER_CHECKOUT` | The checkout of the project. Default: the top of the git checkout of the cwd of the bin, when the cwd is in one. The bin exports it, so the runner, the supervisor and each later call of the bin get it. With a team token and no `WATCHTOWER_REPO`, the runner clones the GitHub repo of its `origin`. |
| `WATCHTOWER_WORKSPACE` | The checkout of the runner and the supervisor, with `.data/`. Default `$WATCHTOWER_HOME`. |
| `WATCHTOWER_STOP_WAIT`, `WATCHTOWER_API_WAIT`, `WATCHTOWER_INSTALL_WAIT` | The waits of the stop of the runner (30 s), of `start` for the api (60 s) and of an install for another install (600 s). |

So with a team token, the bin needs only `WATCHTOWER_API_URL` and `WATCHTOWER_TOKEN` of the Watch Tower keys, a start
in a git checkout of the project (`watchtower start` from the checkout, or `WATCHTOWER_CHECKOUT`), and `GH_TOKEN` for the
clone, with `gh` on the `PATH`. The clone has the credential helper of `gh` in its local config, so
the host needs no `gh auth setup-git`.

### An install is atomic

The new package goes to a new directory. The `current` link changes only after each step exits 0, with `mv -T` of a
new link: a rename, which is atomic. A failed download, a package of another contract, a failed `pnpm install`, or an
install that the supervisor kills after its 10 minutes, keeps the old package current and runnable. A signal after the
rename does not remove the new directory, as it is current then. The next install removes the directory of a killed
install.

### Who installs a new package

| Reader | What it compares | Why |
| -- | -- | -- |
| `watchtower start` | The contract, then the digest | It is the `postStartCommand`: each start of the container gets the package of the api, also after a release with no change of the contract. |
| The `runner` ops action of a project | Nothing: `watchtower install <contract>` always installs | The action asks for the package of the api, so it gets the newest one. |
| The supervisor of the devcontainer, before each claim | The `digest` of `GET /health` against the `DIGEST` of its package. With no digest, the `contract` against its `CONTRACT_VERSION` | A devcontainer that keeps running also gets each new package, with no ops action. It installs only when no run of the team runs. It tries a failed package again only after 30 minutes, or at once when the clock steps back past the failed install. It runs `watchtower runner` only when no run of the team runs, also when a run starts during the install. Until then it claims ops runs as usual. See [docs/supervisor.md](supervisor.md#the-install-of-the-package-of-the-api-with-no-ops-run). |

### The restart of the supervisor

The loop paths go through the `current` link. After a `runner` ops run of a project, and after its own install of the
package of the api and the `watchtower runner` after it, the supervisor exits with 75 (`SUPERVISOR_RESTART_EXIT`,
[docs/supervisor.md](supervisor.md)). `scripts/supervisor-loop` then starts the supervisor again, on the new package
when the install changed the link. Another exit code ends the loop.

## Tests

`packages/runner/test/watchtower.sh` checks the bin with stubs of curl, pnpm and tsx. `test/runner-package.sh` checks
the pack, its digest and the bin next to the package. `packages/api/test/runner-package.test.ts` checks the routes `GET /runner-package` and `GET /runner-bin`, their `ETag`
and the `digest` of `GET /health`. `packages/runner/test/supervisor.test.ts` checks the install of the supervisor.
