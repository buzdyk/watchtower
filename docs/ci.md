# CI

The check `CI / Watch Tower` (`.github/workflows/ci.yml`) runs on a GitHub-hosted runner, on a
RunsOn runner or on the self-hosted runner on the Mac mini. [RunsOn](https://runs-on.com) is a
CloudFormation stack in our own AWS account and a GitHub App. It starts one EC2 runner for each
job, so the job uses no GitHub-hosted minutes.

The check runs on each PR and on each push to `main`. It runs `pnpm install --frozen-lockfile`,
`pnpm typecheck` and `pnpm test`, with Node 22 and pnpm 12. A failed test makes the check red.
`make test` runs the same `pnpm test` in a checkout, without the state of make in its env.

The root `pnpm typecheck` and `pnpm test` skip the Quint specs (`@watchtower/specs`), so CI does
not run them. A person runs them by hand (`specs/quint/README.md`).

`pnpm test` has two parts, one after the other:

1. Vitest: 2 packages at a time, all packages but `@watchtower/specs`, each with at most
   `VITEST_MAX_WORKERS` vitest workers. With `VITEST_MAX_WORKERS` unset or empty, the cap is 2. A local
   run on a free host can set more, for example `make test VITEST_MAX_WORKERS=6`.
2. The shell tests: `scripts/test-shell` runs them in parallel, at most `SHELL_TEST_JOBS` at a
   time. With `SHELL_TEST_JOBS` unset or empty, the cap is 4. A positive integer sets the cap.
   Another value stops the script with exit code 2 before a test starts.

The cap of the shell tests is there because `test/make.sh` and `test/worktree.sh` flake under
load. The list of the shell tests is in `scripts/test-shell`, the longest tests first. Each test
runs with the env that it needs, for example `WATCHTOWER_RUN=1` for `test/make.sh`.

The shell tests start after vitest, also when vitest fails. Thus one run reports each failure,
and the load of vitest and the load of the shell tests do not add up. `pnpm test` exits 1 when
one of the two parts failed.

The output of a shell test prints as one block when the test ends, with its name, its exit code
and its time. At the end, a summary gives the time of the shell part and lists each failed test.
Each test runs in its own process group. HUP, INT, QUIT or TERM to `scripts/test-shell` sends
TERM to the process group of each running test. Then the script prints the block of each running
test, with its output so far. `test/test-shell.sh` checks the script and the test script of
`package.json`.

The shell test `test/source-size.sh` fails when a source file in `packages/*/src` is over 600
lines, or a top-level function in it is over 300 lines. Test files (`*.test.ts`, `*.test.tsx`)
have no limit. `test/source-size.allow` lists each file and function that is still over its limit,
with a ceiling. The list is a ratchet: an entry can shrink, but it cannot grow past its ceiling.
An entry at or under the limit fails until a PR removes it from the list. A raised ceiling needs a
reason in the PR body. `scripts/size-lint` holds the check, and its header tells how it finds a
function. Each line of a file or a function over its limit ends with the fix: move the new code to
its own module.

The same check runs in Claude Code as two hooks of `.claude/settings.json`. `scripts/size-lint
--hook`, before a Write, an Edit or a MultiEdit, refuses a write that takes a file or a function
past its limit or its ceiling. `scripts/size-lint --stop`, at the end of a turn, checks the files
of `git status`: the edits that are not committed, also the edits made through Bash. It checks the
repo of the working directory and the repo of the project of Claude Code. When the
allowlist is in `git status`, the Stop hook shows all the failures of the check. The Stop hook does
not check an edit that a commit of the same turn includes: CI finds it.

The CI job sets no `VITEST_MAX_WORKERS` and no `SHELL_TEST_JOBS`: it keeps 2 workers and a cap
of 4.

After `pnpm test`, the step "Test report" writes the cost of the tests to the job summary: the wall
time of each package, its 10 slowest test files and its 10 slowest tests. `pnpm test` runs with
`VITEST_REPORT_DIR` set, so vitest also writes a time report of each package to that dir
(`TimeReporter` in `vitest.shared.ts`). Vitest keeps its default reporters. The wall time of a
package is from the start of vitest to the end of the run. The time of a test file is the sum of its
environment setup, its `setupFiles`, its import and collection (top-level `await` included), and its
tests and hooks (`beforeAll` and `afterAll` included). The report also holds the 10 slowest tests of
the package. Each test has its file, its full name with the names of its `describe` blocks, its time
and its limit. The time of a test includes its `beforeEach` and `afterEach` hooks. The limit is the
limit of the test itself, or `testTimeout` of the config. A skipped test is not in the report.
`scripts/test-report` reads the reports. Below the table of files of a package, it prints a table of
the slowest tests: the file, the test, the time, the limit, and the time as a percent of the limit.
A test that passed its limit has a percent of 100 or more. Each web test takes at most 50% of its limit on `ubuntu-latest`: make a slow test faster first, and give it a limit of its own only with a reason in a comment at the test. The name of a test is plain text in the
table. The second argument of the script sets the number of files and the number of tests in the
tables. A report of an older format, with no tests, gets no test table. A package with a vitest
config and no report gets a "no report" row: `pnpm -r` stops after a failed package, and a vitest
that crashes writes no report. When the dir does not exist (a failed typecheck skips `pnpm test`, or
the first vitest crashes), each package gets a "no report" row. The step also runs after a failed
test, and it cannot fail the job. The report has no time budget: load on the runner makes a budget
flaky. See the "Test cost" section of `AGENTS.md`. `test/test-report.sh` checks the script, the time
reporter and the report config of each package.

The `vitest.config.ts` of each package sets `maxWorkers` from `vitest.shared.ts`. For web, the
config is `packages/web/vite.config.ts`. With `VITEST_MAX_WORKERS` unset or empty, the cap is 2. A
positive integer sets the cap. Another value stops vitest with an error. Vitest looks for its
config only in the directory where it starts, not in the parent directories. Thus the config
applies only to a vitest that starts in the package directory, also a targeted
`vitest run <file>`. A vitest that starts in a subdirectory of a package, or at the repo root, has
no config. When `VITEST_MAX_WORKERS` is not set, that vitest uses the default of vitest: about one
worker for each core. Vitest reads a non-empty `VITEST_MAX_WORKERS` itself, in each directory. The
runner gives `VITEST_MAX_WORKERS=2` to the env of each run. `test/vitest-cap.sh` checks the cap of
each package.

The repo variable `CI_RUNNER` selects the runner. A change of the variable needs no commit.
The case of the value does not matter.

| `vars.CI_RUNNER` | The job runs on |
| -- | -- |
| `runs-on` | A RunsOn runner: 2 vCPU, x64, image `ubuntu24-full-x64`. The image matches `ubuntu-latest` and has Docker for the Postgres service. |
| `self-hosted` | A self-hosted runner with the labels `self-hosted`, `linux` and `arm64`: the runner in the Colima profile `ci` on the Mac mini. |
| Not set, or a different value (for example `selfhosted`) | `ubuntu-latest` (GitHub-hosted) |

The RunsOn label is `runs-on=<run id>/runner=2cpu-linux-x64/image=ubuntu24-full-x64`. The run id
ties the runner to this workflow run. The AWS region is a property of the stack, not of the
workflow.

## Set up RunsOn

1. AWS: pick the account and the region. RunsOn recommends a dedicated AWS sub-account.
   Install the RunsOn CloudFormation stack (Flex) from the
   [RunsOn installation docs](https://runs-on.com/installation/flex/).
   In the stack parameters, put the GitHub account `buzdyk`, the license key and the email for
   alerts. Confirm the subscription email from AWS SNS.
2. GitHub: open the `RunsOnEntryPoint` URL from the stack outputs. On that page, register the
   RunsOn GitHub App on the account `buzdyk`. Install the App on `buzdyk/watchtower` only.
3. License: RunsOn is free for non-commercial use (open source, non-profit and personal
   non-commercial projects). The free license needs a public link back to runs-on.com.
   `buzdyk/watchtower` is private, so a link in the repo is not public: put the link on a
   public page, for example a public profile or site. Else, take a commercial license. A
   commercial license is a yearly fee, from EUR 300 a year. See
   [RunsOn pricing](https://runs-on.com/pricing/). Pick the license that applies.
4. Switch: set the repo variable `CI_RUNNER=runs-on` (Settings > Secrets and variables >
   Actions > Variables).
5. Check: open a PR, or re-run the check of a PR. The job log shows a runner name that starts
   with `runs-on`. The EC2 console shows the instance while the job runs.

## Fall back to GitHub-hosted runners

Delete the repo variable `CI_RUNNER`, or set it to `github`. The next run goes to
`ubuntu-latest`. Set `CI_RUNNER=runs-on` again to go back to RunsOn.

If the stack or the App is down, a job with `CI_RUNNER=runs-on` stays in the queue and the check
stays pending. After 24 hours in the queue, GitHub ends the job and the check fails. A change of
the variable does not move a job that is in the queue: do the fallback, then cancel the run and
re-run it.

If the job is slower on RunsOn than on `ubuntu-latest`, change `2cpu-linux-x64` to
`4cpu-linux-x64` in the workflow and in `test/ci.sh`.

## Set up the self-hosted runner

The self-hosted runner is a GitHub Actions runner in a Linux VM on the Mac mini (WT-523). The VM
is the Colima profile `ci`. It has 4 vCPU, 8 GB of memory and 100 GB of disk. The runner is a
systemd service in the VM, with the labels `self-hosted`, `linux`, `arm64`. The VM has no
mounts: a CI job cannot read or write the files of the Mac.

Two scripts do the setup. Run them on the Mac mini, not in the devcontainer. They need
`colima` 0.10.0 or later (`brew install colima`). An earlier Colima reads `--mount none` as a
directory with the name `none`. `scripts/ci-runner/setup` checks the version before a change.
When the version is earlier, it stops and tells you to run `brew upgrade colima`.

1. Get a registration token. Open Settings > Actions > Runners > New self-hosted runner, and
   select Linux and ARM64. The token is in the `config.sh` command. It is valid for one hour.
2. Run `scripts/ci-runner/setup <registration-token>`.
3. Boot: a LaunchDaemon starts the profile at boot, as the user that ran the script. No login
   is needed: the Mac mini runs headless. The script writes the LaunchDaemon with `sudo`, so it
   asks for the password of the user.
4. Switch: set the repo variable `CI_RUNNER=self-hosted` (Settings > Secrets and variables >
   Actions > Variables). Keep workflows of fork PRs off: in Settings > Actions > General, under
   "Fork pull request workflows in private repositories", do not select "Run workflows from fork
   pull requests". The job of a PR runs the code of the PR in the VM.
5. Check: the runner is Idle on Settings > Actions > Runners. Open a PR, or re-run the check of
   a PR. The job log shows the name of the runner in the VM.

The script does each step only when its result is not there. Each step prints a line that
starts with `ok` (no change) or `do` (a change). A second run changes nothing. A VM with a local
registration (the file `.runner`) needs no token: `scripts/ci-runner/setup` with no argument
starts the profile and makes sure that the service runs. A token always registers the runner
again. When the VM has `.runner` or `.runner_migrated`, the script stops the service when it
is installed, moves `.runner`, `.runner_migrated`, `.credentials`, `.credentials_migrated` and
`.credentials_rsaparams` to the dir `.registration-backup`, registers the runner, and starts the
service again. When the registration passes, the script deletes the backup.
When the VM is lost, run the script again with a new token. `config.sh --replace` replaces the
old registration with the same name.
The resources are variables at the start of the script.

To remove the runner, get a removal token: on Settings > Actions > Runners, open the runner and
select Remove. Run `scripts/ci-runner/remove <removal-token>`. It starts the profile when it
does not run, stops the service, removes the registration and the LaunchDaemon, and deletes the
profile `ci` with its container data. When no profile exists, the script cannot remove the
registration: a line that starts with `you` tells you to remove the runner on the page by hand.

### The runner registration was deleted

GitHub deletes a self-hosted runner that does not connect for 14 days. The runner then stays
offline, the jobs stay in the queue, and the log of the service in the VM shows the line below.
To see the log, run this command on the Mac mini:
`(cd / && colima ssh --profile ci -- sudo journalctl -u 'actions.runner.*')`. `colima ssh`
changes to the current dir of the Mac in the VM, and fails when that dir is not in the VM. The
VM has no mounts, so the command runs from `/`.

```
The runner registration has been deleted from the server, please re-configure.
```

To recover:

1. Get a new registration token (step 1 of the setup).
2. Run `scripts/ci-runner/setup <registration-token>`. The script prints
   `do  register the runner <name> again`, moves the old local registration to a backup,
   registers the runner with the same name and starts the service.
3. Check: the runner is Idle on Settings > Actions > Runners.

When `config.sh` fails, for example with an expired token, the script puts the old local
registration back, starts the service again, and exits with an error. Get a new token and run
the script again.

When a run stops before the end of `config.sh` (for example Ctrl-C, or a lost `colima ssh`),
the old registration stays in `/opt/actions-runner/.registration-backup`. The next run uses it
as the local registration. With a token, the script registers the runner again and deletes the
backup. With no token, the script puts the files back and starts the service when the backup has
`.runner` and the VM has no `.runner_migrated`. Otherwise it asks for a token.

### The manual steps

The script does these steps. Use them as a reference, or when the script fails.

1. Start the profile with no mounts:
   `colima start --profile ci --arch aarch64 --cpu 4 --memory 8 --disk 100 --mount none`.
2. Write `/Library/LaunchDaemons/com.buzdyk.watchtower.colima-ci.plist` (owner `root:wheel`,
   mode 644). At boot (`RunAtLoad`), it runs the `colima start` command of step 1, with the same
   flags, as the user (`UserName`, and `HOME` in `EnvironmentVariables`): when the VM is lost,
   the profile comes back with these resources and no mounts. Its `PATH` has the dir of
   `colima`. `AbandonProcessGroup` keeps the VM running after `colima start` exits.
   Load it: `sudo launchctl bootstrap system <plist>`.
3. Install the tools of the job in the VM (`colima ssh --profile ci`). The VM image is a minimal
   Ubuntu image without the apt package lists:
   `sudo apt-get update && sudo apt-get install -y make git python3 jq`. `pnpm test` runs
   `test/make.sh`, which calls `make` and `python3`, and `test/prose-lint.sh` and
   `test/open-threads.sh`, which call `jq`.
   The shell tests call `git`. The script installs only the tools that are not in the VM.
4. In the VM, make the dir of the runner:
   `sudo install -d -o $USER /opt/actions-runner`. When the VM has a local registration, first
   run `sudo ./svc.sh stop` in that dir. Download the runner for `linux-arm64` to it.
   Check its SHA-256 with the value on the release page. Run `sudo ./bin/installdependencies.sh`.
5. Register the runner: `./config.sh --unattended --replace --url
   https://github.com/buzdyk/watchtower --token <token> --labels self-hosted,linux,arm64
   --name <name>`. When the VM has a local registration, first move each of `.runner`,
   `.runner_migrated`, `.credentials`, `.credentials_migrated` and `.credentials_rsaparams` that
   exists to a backup dir. When `config.sh` fails, move them back and run `sudo ./svc.sh start`.
6. Add the VM user to the group `docker`: `sudo usermod -aG docker $USER`.
7. Install and start the service: `sudo ./svc.sh install $USER`, then `sudo ./svc.sh start`.
8. Install a weekly systemd timer that runs `docker system prune -af --filter until=168h`. The
   script writes `/etc/systemd/system/docker-prune.service` and `docker-prune.timer`. Then run
   `sudo systemctl daemon-reload && sudo systemctl enable --now docker-prune.timer`.

### How the runner gets a job

The runner opens an outbound HTTPS connection to GitHub and waits on it (a long poll). GitHub
needs no inbound connection to the Mac mini, so no port is open and no public address is
necessary.

GitHub sends the job to an idle runner that has all the labels of `runs-on`. GitHub ignores the
case of labels, so `linux` and `arm64` also match the default labels `Linux` and `ARM64` of a
runner that you registered by hand.

One runner does one job at a time. A second job stays in the queue until the first job ends.
The job ends after 30 minutes (`timeout-minutes`), so a job that hangs does not hold the runner.

The VM keeps its state between jobs: the work directory, the Docker images and the caches stay.
A job must not depend on files that a previous job left. The workflow does a new checkout for
each job, and the tests make a database of their own.

A job can also change the VM for the jobs after it. A job can use Docker in the VM, so it has
root access there: it can change the pnpm store, the tool cache, the Docker images or the
runner. The jobs of `main` then run on the changed VM. We accept this risk: the repo is private,
fork PRs do not run workflows (step 4), and only trusted authors and the agents open PRs. The
warm VM, with its Docker images and its pnpm store, is a goal of the runner, so the runner is not
ephemeral. If you think that a job changed the VM, reset it: run `colima delete --profile ci`,
remove the old runner in Settings > Actions > Runners, then run `scripts/ci-runner/setup` again with a new token.

### Fall back from the self-hosted runner

If the Mac mini, the VM or the runner is down, a job with `CI_RUNNER=self-hosted` stays in the
queue and the check stays pending. After 24 hours in the queue, GitHub ends the job and the
check fails. Settings > Actions > Runners shows the runner as offline.

Delete the repo variable `CI_RUNNER`, or set it to `github` or `runs-on`. A change of the
variable does not move a job that is in the queue: do the fallback, then cancel the run and
re-run it. When the runner is active again, set `CI_RUNNER=self-hosted` to go back to it.
