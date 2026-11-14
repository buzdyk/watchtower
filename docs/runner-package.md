# The runner package

A project devcontainer (a team other than `WT`) runs the runner and the supervisor of its team from the runner
package ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Runner package). The
watchtower devcontainer does not use the package: it runs `make runner` and `make supervisor` in its `/workspace`
checkout. [docs/project-devcontainer.md](project-devcontainer.md) tells how to make a project devcontainer.

## What the package holds

`scripts/runner-package` packs the package of the checkout into `.data/runner-package/<contract>.tgz`. `<contract>` is
the contract version of the checkout, the `contract` of `GET /health` of its api. The package holds:

- the runner (`packages/runner`: `src`, `bin/prune`, `bin/watchtower`) and the contract (`packages/contract`), with
  no tests;
- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `patches/` of the repo;
- `scripts/supervisor-loop` and `bin/watchtower`;
- the file `CONTRACT`, with the contract version.

The docker prune of the disk hold is `packages/runner/bin/prune` of the package.

## The publish, and the map from a contract version to a package

`make install` runs `scripts/install-deps`, then `scripts/runner-package`. `make up` of the primary checkout also runs
the pack. A failed pack of `make install` or `make up` only warns. So the `pull` and `release` ops actions of `WT`,
with their `make install`, publish the package of the new contract. `make runner-package` runs only the pack.

The file name is the map: `<contract>.tgz` is the package of `<contract>`. The pack writes a temp file, then renames
it, and removes the packages of the other contracts. A failed pack removes its temp file.

`GET /runner-package?contract=<contract>` of the api serves the file as `application/gzip`. The api serves only the
package of its own contract:

| Case | Answer |
| -- | -- |
| The contract of the api, and the file exists | 200, the package |
| Another contract | 404 |
| The contract of the api, and no file: `make install` did not pack it yet | 404 |
| No contract, or not 64 lowercase hex characters | 400 |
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
| `watchtower install <contract>` | Gets the package of the contract from the api into a new directory of `$WATCHTOWER_HOME/packages`, checks its `CONTRACT`, and runs `pnpm install --frozen-lockfile --prod --filter "@watchtower/runner..."` there. Then a rename makes it the `current` link. It removes the packages that are not current, not the one before it and not the package of a process that runs (the runner, the supervisor): their cwd is in it. |
| `watchtower runner` | Stops the runner of `.data/runner.pid` (SIGTERM to its process group, SIGKILL after `WATCHTOWER_STOP_WAIT` seconds, default 30). Starts `tsx src/cli.ts serve` of the current package in a session of its own, with no stdio of the caller: stdin is `/dev/null`, and stdout and stderr go to `.data/runner.log`. Writes `.data/runner.pid` and exits. With `WATCHTOWER_RUN`, it fails. |
| `watchtower supervisor` | Starts `scripts/supervisor-loop` of the current package in a session of its own, when it does not run. Its pid goes to `.data/supervisor.pid`, its log to `.data/supervisor.log`. |
| `watchtower start` | The `postStartCommand` of the feature. Waits up to `WATCHTOWER_API_WAIT` seconds (default 60) for `GET /health`. When the current package has another contract, it installs the package of the api. A failed install, or an api that does not answer, keeps the package as it is. When no package is installed then, it fails and starts nothing: run `watchtower start` again when the api serves the package. Else it starts the runner and the supervisor, as `watchtower runner` and `watchtower supervisor` do: a runner that runs stops first, and a loop that runs stays. So a second `start` leaves one runner and one loop. A pid file of an earlier start of the container has the pid of a process that is not the runner or the loop: the bin reads the command line of the pid, so it does not stop that process and does not count it as running. The supervisor starts also when the runner does not, and `start` then exits with the code of the runner. |
| `watchtower supervise` | The supervisor in the foreground. The loop runs it. |
| `watchtower prune` | The docker prune of the package. |

`.data/` and `watchtower.yaml` are in `WATCHTOWER_WORKSPACE` (default `/workspace`), not in the package. The runner and
the supervisor get `WATCHTOWER_WORKSPACE`, and use it as their checkout (`cliCheckout`).

### An install is atomic

The new package goes to a new directory. The `current` link changes only after each step exits 0, with `mv -T` of a
new link: a rename, which is atomic. A failed download, a package of another contract, a failed `pnpm install`, or an
install that the supervisor kills after its 10 minutes, keeps the old package current and runnable. A signal after the
rename does not remove the new directory, as it is current then. The next install removes the directory of a killed
install.

### The restart of the supervisor

The loop paths go through the `current` link. After a `runner` ops run of a project, the supervisor exits with 75
(`SUPERVISOR_RESTART_EXIT`, [docs/supervisor.md](supervisor.md)). `scripts/supervisor-loop` then starts the
supervisor again, on the new package when the install changed the link. Another exit code ends the loop.

## Tests

`packages/runner/test/watchtower.sh` checks the bin with stubs of curl, pnpm and tsx. `test/runner-package.sh` checks
the pack. `packages/api/test/runner-package.test.ts` checks the route.
